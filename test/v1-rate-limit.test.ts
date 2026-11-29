// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 rate limit with small budgets, in memory: a key past its budget is
// refused with Retry-After while another key carries on, everything without
// a valid key is counted per client address, the MCP at /v1/mcp and unknown
// paths are limited like any route, and the log tells this limit apart from
// the fee sponsor's daily cap. Then through the real node:http server, where
// the client address comes from X-Forwarded-For only when the proxy is
// trusted.

import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createV1App } from '../src/api/app.js';
import { errorEnvelopeSchema } from '../src/api/errors.js';
import { nodeHandler } from '../src/api/node.js';
import { defineRoute, type Route } from '../src/api/route.js';
import {
  createRateLimiter,
  type BucketResult,
  type BucketStore,
  type RateLimitSettings,
} from '../src/auth/rate-limit.js';
import { createTokenAuthenticator } from '../src/auth/token-auth.js';
import { issueToken } from '../src/auth/token.js';
import { DatabaseUnavailableError } from '../src/db/index.js';
import { createHttpServer } from '../src/mcp/http.js';
import { DEFAULT_MAX_AMOUNT, loadHttpSettings, type HttpSettings } from '../src/mcp/public.js';
import { v1McpRoutes } from '../src/mcp/v1.js';
import { FeeSponsorCapError } from '../src/payouts/errors.js';
import {
  codeOf,
  keysHarness,
  MemoryKeys,
  type Answer,
  type KeysHarness,
} from './api-key-helpers.js';
import type { Clock } from './sign-in-helpers.js';

// Each test signs people in with real signatures.
vi.setConfig({ testTimeout: 20_000 });

/** Token buckets as the database function keeps them: refilled by time, all or none, whole tokens out. */
class MemoryBuckets implements BucketStore {
  private readonly held = new Map<string, { tokens: number; at: number }>();
  readonly keys = new Set<string>();
  fails: Error | undefined;

  constructor(private readonly now: () => number) {}

  take(
    buckets: readonly { key: string; capacity: number; refillPerSecond: number }[],
  ): Promise<readonly BucketResult[]> {
    if (this.fails !== undefined) return Promise.reject(this.fails);
    const now = this.now();
    const refilled = buckets.map((b) => {
      this.keys.add(b.key);
      const held = this.held.get(b.key) ?? { tokens: b.capacity, at: now };
      const tokens = Math.min(
        b.capacity,
        held.tokens + ((now - held.at) / 1000) * b.refillPerSecond,
      );
      return { key: b.key, tokens };
    });
    const allowed = refilled.every((b) => b.tokens >= 1);
    return Promise.resolve(
      refilled.map((b) => {
        const tokens = allowed ? b.tokens - 1 : b.tokens;
        this.held.set(b.key, { tokens, at: now });
        return { key: b.key, allowed, tokens: Math.floor(tokens) };
      }),
    );
  }
}

const SMALL: RateLimitSettings = {
  apiKey: { capacity: 2, refillPerSecond: 1 },
  clientAddress: { capacity: 3, refillPerSecond: 1 },
};

/** A route that refuses the way a relay past the daily fee cap does. */
const feeCapped: Route = defineRoute({
  method: 'post',
  path: '/v1/test/relay',
  operationId: 'testRelay',
  summary: 'Refuses as the fee sponsor cap does',
  response: z.object({}).strict(),
  handler: () => {
    throw new FeeSponsorCapError(3_600);
  },
});

function limited(settings: RateLimitSettings = SMALL) {
  // The harness makes the clock, so the buckets read it through the harness,
  // and only once a request runs, long after it exists.
  const buckets = new MemoryBuckets(() => h.clock.now);
  const h: KeysHarness = keysHarness({
    rateLimit: { store: buckets, settings },
    routes: (authenticate) => [
      feeCapped,
      // The same MCP the server mounts; nothing under it runs once the limit refuses.
      ...v1McpRoutes({
        payouts: {
          create: () => Promise.reject(new Error('not reached')),
          quote: () => Promise.reject(new Error('not reached')),
        },
        reads: {
          payoutByTask: () => Promise.reject(new Error('not reached')),
          receipts: () => Promise.reject(new Error('not reached')),
        },
        authenticate,
      }),
    ],
  });
  return { ...h, buckets };
}

function expectRefused(answer: Answer, retryAfter = '1'): void {
  expect(answer.status).toBe(429);
  expect(codeOf(answer)).toBe('RATE_LIMITED');
  const body = errorEnvelopeSchema.parse(answer.json);
  expect(body.error.requestId).toBe(answer.headers.get('ujira-request-id'));
  expect(answer.headers.get('retry-after')).toBe(retryAfter);
  expect(answer.headers.get('ratelimit-remaining')).toBe('0');
}

function refusals(lines: readonly string[]): string[] {
  return lines.filter((l) => l.startsWith('event=v1_rate_limited'));
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '0' },
  },
};
const MCP_HEADERS = { accept: 'application/json, text/event-stream' };

describe('the budget per API key', () => {
  it('refuses a key past its budget with Retry-After, while another key carries on', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const keyA = await h.keyFor(owner, ['payouts:read']);
    const keyB = await h.keyFor(owner, ['payouts:read']);
    // The server using the keys, not the dashboard that made them, whose
    // address has spent most of its budget doing so.
    const client = '198.51.100.3';

    const first = await h.request('GET', '/v1/probe', { key: keyA, client });
    expect(first.status).toBe(200);
    expect(first.headers.get('ratelimit-limit')).toBe('2');
    expect(first.headers.get('ratelimit-remaining')).toBe('1');
    expect(first.headers.get('retry-after')).toBeNull();
    expect((await h.request('GET', '/v1/probe', { key: keyA, client })).status).toBe(200);
    expectRefused(await h.request('GET', '/v1/probe', { key: keyA, client }));
    // The budget is the key's: another address does not get a fresh one.
    expectRefused(await h.request('GET', '/v1/probe', { key: keyA, client: '198.51.100.4' }));

    const other = await h.request('GET', '/v1/probe', { key: keyB, client });
    expect(other.status).toBe(200);
    expect(other.headers.get('ratelimit-remaining')).toBe('1');

    h.clock.now += 1_000;
    expect((await h.request('GET', '/v1/probe', { key: keyA, client })).status).toBe(200);
  });

  it('logs the refusal with the budget that ran out and the tenant, never the key or the address', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read']);
    for (let i = 0; i < 3; i += 1) await h.request('GET', '/v1/probe', { key });
    const [line, ...more] = refusals(h.lines);
    expect(more).toEqual([]);
    expect(line).toMatch(
      /^event=v1_rate_limited requestId=\S+ route=\/v1\/probe limit=api_key retryAfterSeconds=1$/,
    );
    const prefix = key.split('_').slice(0, 3).join('_');
    const row = [...h.keys.rows.values()].find((r) => key.startsWith(r.prefix));
    for (const text of h.lines) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(prefix);
      expect(text).not.toContain(row?.id ?? 'no row');
      expect(text).not.toContain('203.0.113.9');
    }
  });

  it('counts a refused write as well as a read, from the same budget', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read', 'payouts:write']);
    const write = (n: number) =>
      h.request('POST', '/v1/probe', {
        key,
        body: { n },
        headers: { 'idempotency-key': `k-${String(n)}` },
      });
    expect((await write(1)).status).toBe(202);
    expect((await h.request('GET', '/v1/probe', { key })).status).toBe(200);
    expectRefused(await write(2));
  });

  it('limits the MCP at /v1/mcp by its key too', async () => {
    const h = limited({ ...SMALL, apiKey: { capacity: 1, refillPerSecond: 1 } });
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read']);
    const first = await h.request('POST', '/v1/mcp', {
      key,
      body: INITIALIZE,
      headers: MCP_HEADERS,
    });
    expect(first.status).toBe(200);
    expect(first.json?.['jsonrpc']).toBe('2.0');
    expectRefused(
      await h.request('POST', '/v1/mcp', { key, body: INITIALIZE, headers: MCP_HEADERS }),
    );
    expect(refusals(h.lines)[0]).toContain('route=/v1/mcp');
  });
});

describe('the budget per client address', () => {
  it('counts every request without a key from one address, and no other address', async () => {
    const h = limited();
    const client = '198.51.100.7';
    for (let i = 0; i < 3; i += 1) {
      expect((await h.request('GET', '/v1/openapi.json', { client })).status).toBe(200);
    }
    // Unknown paths and the MCP are counted like any other route.
    expectRefused(await h.request('GET', '/v1/nowhere', { client }));
    expectRefused(
      await h.request('POST', '/v1/mcp', { client, body: INITIALIZE, headers: MCP_HEADERS }),
    );
    expect(refusals(h.lines).every((l) => l.includes('limit=client_address'))).toBe(true);

    const elsewhere = await h.request('GET', '/v1/openapi.json', { client: '198.51.100.8' });
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.headers.get('ratelimit-limit')).toBe('3');
  });

  it('counts a dashboard session by its address', async () => {
    const h = limited({ ...SMALL, clientAddress: { capacity: 2, refillPerSecond: 1 } });
    const owner = await h.member('owner');
    const client = '198.51.100.9';
    const read = () =>
      h.request('GET', '/v1/probe', { cookie: owner.cookie, project: owner.projectId, client });
    expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(200);
    expectRefused(await read());
  });

  it('counts a key that is not valid by its address, so junk keys earn no fresh bucket', async () => {
    const h = limited();
    const client = '198.51.100.10';
    const junk = () => h.request('GET', '/v1/probe', { key: issueToken('test').token, client });
    for (let i = 0; i < 3; i += 1) expect(codeOf(await junk())).toBe('TOKEN_INVALID');
    expectRefused(await junk());
    // Without a key the same address is out of budget as well.
    expectRefused(await h.request('GET', '/v1/openapi.json', { client }));
    // Each refused key within the budget is looked up and recorded once, not
    // again by the route, and the one past it not at all.
    expect(h.keys.events).toHaveLength(3);
    expect(h.keys.finds).toBe(3);
  });

  it('stops looking up and recording forged keys once their address is out of budget', async () => {
    const h = limited();
    const client = '198.51.100.15';
    const forged = () => h.request('GET', '/v1/probe', { key: issueToken('test').token, client });
    const live = () => h.request('GET', '/v1/probe', { key: issueToken('live').token, client });
    for (let i = 0; i < 3; i += 1) expect(codeOf(await forged())).toBe('TOKEN_INVALID');
    for (let i = 0; i < 50; i += 1) expectRefused(await (i % 2 === 0 ? forged() : live()));
    expect(h.keys.finds).toBe(3);
    expect(h.keys.events).toHaveLength(3);
    expect(h.buckets.keys.size).toBe(1);
    expect(refusals(h.lines)).toHaveLength(50);
    expect(refusals(h.lines).every((l) => l.includes('limit=client_address'))).toBe(true);
    expect(h.lines.filter((l) => l.startsWith('event=token_refused'))).toHaveLength(3);
    // Once the bucket refills, a key is checked again.
    h.clock.now += 1_000;
    expect(codeOf(await forged())).toBe('TOKEN_INVALID');
    expect([h.keys.finds, h.keys.events.length]).toEqual([4, 4]);
  });

  it('lets a good key it has cached past an address that is out of budget, on its own budget', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read']);
    const client = '198.51.100.16';
    const forged = () => h.request('GET', '/v1/probe', { key: issueToken('test').token, client });
    expect((await h.request('GET', '/v1/probe', { key, client })).status).toBe(200);
    for (let i = 0; i < 2; i += 1) expect(codeOf(await forged())).toBe('TOKEN_INVALID');
    expectRefused(await h.request('GET', '/v1/openapi.json', { client }));
    const answer = await h.request('GET', '/v1/probe', { key, client });
    expect(answer.status).toBe(200);
    expect(answer.headers.get('ratelimit-limit')).toBe('2');
    expect(answer.headers.get('ratelimit-remaining')).toBe('0');
  });

  it('refuses a good key it has not cached while its address is out of budget, with no lookup', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read']);
    const client = '198.51.100.17';
    for (let i = 0; i < 3; i += 1) await h.request('GET', '/v1/openapi.json', { client });
    const before = h.keys.finds;
    const answer = await h.request('GET', '/v1/probe', { key, client });
    expectRefused(answer);
    expect(answer.headers.get('ratelimit-limit')).toBe('3');
    expect(h.keys.finds).toBe(before);
    h.clock.now += 1_000;
    expect((await h.request('GET', '/v1/probe', { key, client })).status).toBe(200);
  });

  it('counts a bearer that is not an API key by address and leaves it to the route', async () => {
    const h = limited();
    const client = '198.51.100.14';
    // Shaped like the embed widget's token, which has its own authenticator.
    const headers = { authorization: 'Bearer ujw_test_notanapikey' };
    const open = await h.request('GET', '/v1/openapi.json', { client, headers, origin: null });
    expect(open.status).toBe(200);
    expect(open.headers.get('ratelimit-limit')).toBe('3');
    expect(h.lines.filter((l) => l.startsWith('event=token_refused'))).toEqual([]);
    const probe = await h.request('GET', '/v1/probe', { client, headers, origin: null });
    expect(codeOf(probe)).toBe('TOKEN_MALFORMED');
    // Refused once, by the route, not first by the limit as well.
    expect(h.lines.filter((l) => l.startsWith('event=token_refused'))).toHaveLength(1);
    expect(h.keys.finds).toBe(0);
  });

  it('looks a good key up once, for the limit and the route together', async () => {
    const h = limited();
    const owner = await h.member('owner');
    const key = await h.keyFor(owner, ['payouts:read']);
    const before = h.keys.finds;
    expect((await h.request('GET', '/v1/probe', { key })).status).toBe(200);
    expect(h.keys.finds).toBe(before + 1);
    expect(h.keys.touches).toBe(1);
  });
});

describe('telling the limits apart', () => {
  it('answers the fee sponsor cap as RATE_LIMITED without logging it as this limit', async () => {
    const h = limited();
    const answer = await h.request('POST', '/v1/test/relay', { client: '198.51.100.11' });
    expect(answer.status).toBe(429);
    expect(codeOf(answer)).toBe('RATE_LIMITED');
    expect(answer.headers.get('retry-after')).toBe('3600');
    // The request itself was within the address budget.
    expect(answer.headers.get('ratelimit-remaining')).toBe('2');
    expect(refusals(h.lines)).toEqual([]);
  });
});

describe('when the database cannot be reached', () => {
  it('logs it and lets the route answer, since the route shares that database', async () => {
    const h = limited();
    const owner = await h.member('owner');
    h.buckets.fails = new DatabaseUnavailableError('connect_failed');
    const open = await h.request('GET', '/v1/openapi.json', { client: '198.51.100.12' });
    expect(open.status).toBe(200);
    expect(open.headers.get('ratelimit-limit')).toBeNull();
    // A route that refuses before any query still says why.
    const noSession = await h.request('GET', '/v1/probe', { client: '198.51.100.12' });
    expect(codeOf(noSession)).toBe('SESSION_INVALID');
    expect(h.lines).toContainEqual(
      expect.stringMatching(
        /^event=v1_rate_limit_failed requestId=\S+ route=\/v1\/openapi\.json reason=connect_failed$/,
      ),
    );
    expect(refusals(h.lines)).toEqual([]);
    // A key it cannot look up is answered by the route, which asks again.
    h.buckets.fails = undefined;
    const key = await h.keyFor(owner, ['payouts:read']);
    h.keys.findFails = new DatabaseUnavailableError('connect_failed');
    const keyed = await h.request('GET', '/v1/probe', { key });
    expect(keyed.status).toBe(503);
    expect(codeOf(keyed)).toBe('DB_UNAVAILABLE');
    expect(h.keys.finds).toBe(2);
  });

  it('answers any other failure of the buckets as the bug it is', async () => {
    const h = limited();
    h.buckets.fails = new TypeError('broken');
    const answer = await h.request('GET', '/v1/openapi.json', { client: '198.51.100.13' });
    expect(answer.status).toBe(500);
    expect(codeOf(answer)).toBe('INTERNAL');
  });
});

describe('the OpenAPI document of a limited app', () => {
  it('lists RATE_LIMITED, with Retry-After, on every operation', () => {
    const h = limited();
    for (const item of Object.values(h.v1.document.paths)) {
      for (const op of Object.values(item)) {
        const responses = op['responses'] as Record<
          string,
          { description: string; headers: object }
        >;
        expect(responses['429']?.description).toContain('RATE_LIMITED');
        expect(Object.keys(responses['429']?.headers ?? {})).toContain('Retry-After');
      }
    }
  });
});

describe('the client address behind a proxy', () => {
  const open: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      open.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeAllConnections();
            s.close(() => {
              resolve();
            });
          }),
      ),
    );
  });

  function settings(clientIp: HttpSettings['clientIp']): HttpSettings {
    return {
      port: 0,
      host: '127.0.0.1',
      maxBodyBytes: 16 * 1024,
      requestTimeoutMs: 10_000,
      allowedOrigins: [],
      clientIp,
      limits: { maxAmount: DEFAULT_MAX_AMOUNT, payoutsPerHour: 5, toolCallsPerMinute: 120 },
    };
  }

  async function serve(clientIp: HttpSettings['clientIp']) {
    const clock: Clock = { now: Date.now() };
    const buckets = new MemoryBuckets(() => clock.now);
    const hmac = randomBytes(32);
    const { app } = createV1App({
      rateLimit: {
        limiter: createRateLimiter(buckets, hmac, {
          ...SMALL,
          clientAddress: { capacity: 1, refillPerSecond: 1 },
        }),
        tokens: createTokenAuthenticator({ store: new MemoryKeys(clock), environment: 'test' }),
      },
    });
    const server = createHttpServer({ settings: settings(clientIp), v1: nodeHandler(app) });
    open.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const ping = (forwardedFor: string) =>
      fetch(`http://127.0.0.1:${String(port)}/v1/ping`, {
        headers: { 'x-forwarded-for': forwardedFor },
      }).then((r) => r.status);
    return { ping, buckets };
  }

  it('ignores X-Forwarded-For unless UJIRA_TRUST_PROXY is set, so a caller cannot pick a fresh bucket', async () => {
    const { ping } = await serve(loadHttpSettings({}).clientIp);
    expect(await ping('192.0.2.1')).toBe(200);
    // A new claimed address is still the same socket.
    expect(await ping('192.0.2.2')).toBe(429);
  });

  it('reads the address the proxy wrote when UJIRA_TRUST_PROXY=1', async () => {
    const { ping, buckets } = await serve(loadHttpSettings({ UJIRA_TRUST_PROXY: '1' }).clientIp);
    expect(await ping('203.0.113.20')).toBe(200);
    expect(await ping('203.0.113.21')).toBe(200);
    expect(await ping('203.0.113.20')).toBe(429);
    // Only the last entry counts; what the caller put before it does not.
    expect(await ping('192.0.2.50, 203.0.113.21')).toBe(429);
    expect(buckets.keys.size).toBe(2);
    // The table holds keyed digests, never an address.
    for (const key of buckets.keys) expect(key).toMatch(/^client_address:[0-9a-f]{64}$/);
  });
});
