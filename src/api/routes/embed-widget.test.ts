// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The widget's routes with the real embed token check over a store held in
// memory and onboarding and wallet proof service stubs: only an embed token
// gets in, only
// from a page its project allows, only for its own recipient, and a page on
// another origin can read the answer exactly when its token allows it, a
// refusal made before the route ran included, such as the rate limit's. An
// embed token is refused on every route that is not the widget's.

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createEmbedAuthenticator, type EmbedTokenLookup } from '../../auth/embed-auth.js';
import { issueEmbedToken } from '../../auth/embed-token.js';
import { createRateLimiter, type BucketStore } from '../../auth/rate-limit.js';
import { createTokenAuthenticator } from '../../auth/token-auth.js';
import { issueToken } from '../../auth/token.js';
import { DatabaseUnavailableError, type PayoutMethod } from '../../db/index.js';
import {
  EmbedError,
  type EmbedOnboardingService,
  type WalletDestinationInput,
} from '../../identity/embed.js';
import {
  WalletProofError,
  type WalletProofInput,
  type WalletProofService,
} from '../../identity/wallet-proof.js';
import { createV1App } from '../app.js';
import { createAuthenticate } from '../authenticate.js';
import { errorEnvelopeSchema } from '../errors.js';
import { embedSessionRoutes } from './embed-sessions.js';
import {
  EMBED_WIDGET_PATHS,
  REFUSAL_CHECKS_BURST,
  embedAuthenticate,
  embedRefusalOrigin,
  embedWidgetApiError,
  embedWidgetRoutes,
} from './embed-widget.js';

const APP = 'https://ujira.co';
const SHOP = 'https://shop.example.com';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const WALLET = 'GBT7ITQKEX3Z2YWIYLPRQ5W3JLA2TJ3JTABB765ZYNG7VLX5YYUPI3DT';
const CHALLENGE = '0b4e3c52-7f1a-4d2e-9c11-2a6f8d0e5b71';

interface Added {
  readonly recipientId: string;
  readonly destination: WalletDestinationInput;
}

interface Proved {
  readonly recipientId: string;
  readonly methodId: string;
  readonly proof: WalletProofInput;
  readonly correlationId: string;
}

/** Buckets that never refill, so a test spends a budget and sees the next request refused. */
function drainingBuckets(counted: { takes: number }): BucketStore {
  const left = new Map<string, number>();
  return {
    take: (buckets) => {
      counted.takes += 1;
      return Promise.resolve(
        buckets.map((b) => {
          const tokens = left.get(b.key) ?? b.capacity;
          const allowed = tokens >= 1;
          const after = allowed ? tokens - 1 : tokens;
          left.set(b.key, after);
          return { key: b.key, allowed, tokens: after };
        }),
      );
    },
  };
}

interface HarnessOptions {
  /** Requests one client address may make before it is refused; unlimited when left out. */
  readonly addressBudget?: number;
}

function harness(
  over: Partial<EmbedOnboardingService> = {},
  proofsOver: Partial<WalletProofService> = {},
  options: HarnessOptions = {},
) {
  const issued = issueEmbedToken('test');
  const lookup: EmbedTokenLookup = {
    sessionId: randomUUID(),
    principalId: randomUUID(),
    projectId: randomUUID(),
    recipientId: randomUUID(),
    expiresAt: new Date(Date.now() + 1_800_000),
    allowedOrigins: [SHOP],
  };
  const live = { value: true };
  const added: Added[] = [];
  const service: EmbedOnboardingService = {
    onboarding: (caller) =>
      Promise.resolve({
        recipientId: caller.recipientId,
        network: 'stellar:testnet',
        methods: ['stellar_wallet'],
        neverPayable: [ISSUER],
      }),
    addWallet: (caller, recipientId, destination) => {
      if (recipientId !== caller.recipientId) {
        return Promise.reject(new EmbedError('RECIPIENT_NOT_FOUND', 'x'));
      }
      added.push({ recipientId, destination });
      const method: PayoutMethod = {
        id: randomUUID(),
        projectId: caller.projectId,
        recipientId,
        method: 'stellar_wallet',
        destination: destination.address,
        verifiedAt: null,
        addedBy: 'recipient',
        destinationStatus: 'receivable',
        checkedAt: new Date(),
        createdAt: new Date(),
      };
      return Promise.resolve(method);
    },
    ...over,
  };
  const proved: Proved[] = [];
  const proofs: WalletProofService = {
    challenge: (caller, recipientId) => {
      if (recipientId !== caller.recipientId) {
        return Promise.reject(new EmbedError('RECIPIENT_NOT_FOUND', 'x'));
      }
      return Promise.resolve({
        challengeId: CHALLENGE,
        message: 'ujira.co wants you to prove this wallet',
        nonce: 'n'.repeat(32),
        expiresAt: new Date('2026-11-29T10:10:00.000Z'),
      });
    },
    prove: (_caller, recipientId, methodId, proof, correlationId) => {
      proved.push({ recipientId, methodId, proof, correlationId });
      return Promise.resolve({ verificationId: proof.challengeId });
    },
    ...proofsOver,
  };
  const store = { finds: 0, down: false };
  const buckets = { takes: 0 };
  const clock = { now: Date.now() };
  const authenticator = createEmbedAuthenticator({
    store: {
      find: (hash) => {
        store.finds += 1;
        if (store.down) return Promise.reject(new DatabaseUnavailableError('connect_failed'));
        return Promise.resolve(live.value && hash.equals(issued.secretSha256) ? lookup : undefined);
      },
    },
    environment: 'test',
    appOrigin: APP,
  });
  const embed = embedAuthenticate(authenticator);
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  // Keys and sessions as the server wires them, with no key known at all.
  const tokens = createTokenAuthenticator({
    store: {
      find: () => Promise.resolve(undefined),
      touchLastUsed: () => Promise.resolve(),
      recordSecurityEvent: () => Promise.resolve(),
    },
    environment: 'test',
    log: () => undefined,
  });
  const { app } = createV1App({
    routes: [
      ...embedWidgetRoutes({ service, proofs, authenticate: embed }),
      ...embedSessionRoutes({
        service: {
          create: () => Promise.reject(new Error('not reached')),
          list: () => Promise.reject(new Error('not reached')),
          revoke: () => Promise.reject(new Error('not reached')),
          allowedOrigins: () => Promise.reject(new Error('not reached')),
          setAllowedOrigins: () => Promise.reject(new Error('not reached')),
        },
        authenticate: createAuthenticate({ tokens }),
      }),
    ],
    crossOrigin: EMBED_WIDGET_PATHS,
    refusalOrigin: embedRefusalOrigin(authenticator, log, { now: () => clock.now }),
    log,
    ...(options.addressBudget === undefined
      ? {}
      : {
          rateLimit: {
            limiter: createRateLimiter(drainingBuckets(buckets), new Uint8Array(32), {
              apiKey: { capacity: 100, refillPerSecond: 1 },
              clientAddress: { capacity: options.addressBudget, refillPerSecond: 1 },
            }),
            tokens,
          },
        }),
  });
  const send = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => {
    const response = await app.request(path, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
    };
  };
  return { token: issued.token, lookup, live, store, buckets, clock, added, proved, lines, send };
}

function codeOf(body: unknown): string {
  return errorEnvelopeSchema.parse(body).error.code;
}

const wallet = {
  method: 'stellar_wallet',
  destination: { network: 'stellar:testnet', address: WALLET },
};

describe('GET /v1/embed/onboarding', () => {
  it("answers the token's own recipient to a page its project allows, and lets that page read it", async () => {
    const { token, lookup, send } = harness();
    const answer = await send('GET', '/v1/embed/onboarding', {
      authorization: `Bearer ${token}`,
      origin: SHOP,
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      recipientId: lookup.recipientId,
      network: 'stellar:testnet',
      methods: ['stellar_wallet'],
      neverPayable: [ISSUER],
    });
    expect(answer.headers.get('access-control-allow-origin')).toBe(SHOP);
    expect(answer.headers.get('vary')).toBe('Origin');
  });

  it('answers the hosted invite page, which reads its own origin without sending Origin', async () => {
    const { token, send } = harness();
    const answer = await send('GET', '/v1/embed/onboarding', {
      authorization: `Bearer ${token}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('refuses a page its project did not allow, and that page cannot read why', async () => {
    const { token, send } = harness();
    const answer = await send('GET', '/v1/embed/onboarding', {
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example.com',
    });
    expect([answer.status, codeOf(answer.body)]).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
    expect(answer.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('refuses a token from no page at all, as one copied out of a page would be', async () => {
    const { token, send } = harness();
    const answer = await send('GET', '/v1/embed/onboarding', { authorization: `Bearer ${token}` });
    expect([answer.status, codeOf(answer.body)]).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
  });

  it('refuses a revoked or lapsed token with a 401 the page can read, to say the link lapsed', async () => {
    const { token, live, send } = harness();
    live.value = false;
    const answer = await send('GET', '/v1/embed/onboarding', {
      authorization: `Bearer ${token}`,
      origin: SHOP,
    });
    expect([answer.status, codeOf(answer.body)]).toEqual([401, 'TOKEN_INVALID']);
    expect(answer.headers.get('access-control-allow-origin')).toBe(SHOP);
  });

  it('refuses an API key, a session cookie and no credential: only an embed token gets in', async () => {
    const { send } = harness();
    for (const headers of [
      { authorization: `Bearer ${issueToken('test').token}`, origin: SHOP },
      { cookie: 'ujira_session=abc', origin: APP },
      { origin: APP },
    ]) {
      const answer = await send('GET', '/v1/embed/onboarding', headers);
      expect([answer.status, codeOf(answer.body)]).toEqual([401, 'TOKEN_INVALID']);
    }
  });

  it('never reads a token from the query string', async () => {
    const { token, send } = harness();
    const answer = await send('GET', `/v1/embed/onboarding?token=${token}`, { origin: SHOP });
    expect(answer.status).toBe(401);
  });
});

describe('POST /v1/embed/recipients/{id}/methods', () => {
  it('saves a wallet for its own recipient', async () => {
    const { token, lookup, added, send } = harness();
    const answer = await send(
      'POST',
      `/v1/embed/recipients/${lookup.recipientId}/methods`,
      { authorization: `Bearer ${token}`, origin: SHOP },
      wallet,
    );
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({ method: 'stellar_wallet', status: 'active' });
    expect(added).toEqual([
      {
        recipientId: lookup.recipientId,
        destination: { network: 'stellar:testnet', address: WALLET, memo: undefined },
      },
    ]);
    expect(answer.headers.get('access-control-allow-origin')).toBe(SHOP);
  });

  it('reads any other recipient as not found', async () => {
    const { token, added, send } = harness();
    const answer = await send(
      'POST',
      `/v1/embed/recipients/${randomUUID()}/methods`,
      { authorization: `Bearer ${token}`, origin: SHOP },
      wallet,
    );
    expect([answer.status, codeOf(answer.body)]).toEqual([404, 'NOT_FOUND']);
    expect(added).toEqual([]);
  });

  it('refuses another method, and says why an address cannot be paid', async () => {
    const memo = harness({
      addWallet: () =>
        Promise.reject(new EmbedError('DESTINATION_INVALID', 'x', { reason: 'MEMO_UNSUPPORTED' })),
    });
    const headers = { authorization: `Bearer ${memo.token}`, origin: SHOP };
    const path = `/v1/embed/recipients/${memo.lookup.recipientId}/methods`;
    const other = await memo.send('POST', path, headers, { ...wallet, method: 'bank' });
    expect([other.status, codeOf(other.body)]).toEqual([422, 'DESTINATION_INVALID']);
    const needsMemo = await memo.send('POST', path, headers, {
      method: 'stellar_wallet',
      destination: { network: 'stellar:testnet', address: WALLET, memoType: 'id', memo: '42' },
    });
    expect(needsMemo.status).toBe(422);
    expect(errorEnvelopeSchema.parse(needsMemo.body).error).toMatchObject({
      code: 'DESTINATION_INVALID',
      reason: 'MEMO_UNSUPPORTED',
    });
  });

  it('refuses a body outside the contract before the service sees it', async () => {
    const { token, lookup, added, send } = harness();
    const path = `/v1/embed/recipients/${lookup.recipientId}/methods`;
    const headers = { authorization: `Bearer ${token}`, origin: SHOP };
    for (const body of [
      {},
      { method: 'stellar_wallet' },
      { ...wallet, extra: true },
      {
        method: 'stellar_wallet',
        destination: { ...wallet.destination, memoType: 'text', memo: 'x' },
      },
    ]) {
      expect((await send('POST', path, headers, body)).status).toBe(400);
    }
    expect(added).toEqual([]);
  });

  it('answers a chain outage, a recipient on hold and a full wallet list with their codes', async () => {
    for (const [code, status, wire] of [
      ['CHAIN_UNAVAILABLE', 503, 'CHAIN_UNAVAILABLE'],
      ['RECIPIENT_SUSPENDED', 403, 'FORBIDDEN'],
      ['METHOD_LIMIT_REACHED', 409, 'PAYOUT_METHOD_LIMIT_REACHED'],
    ] as const) {
      const h = harness({ addWallet: () => Promise.reject(new EmbedError(code, 'x')) });
      const answer = await h.send(
        'POST',
        `/v1/embed/recipients/${h.lookup.recipientId}/methods`,
        { authorization: `Bearer ${h.token}`, origin: SHOP },
        wallet,
      );
      expect([answer.status, codeOf(answer.body)]).toEqual([status, wire]);
    }
  });
});

const proofBody = {
  challengeId: CHALLENGE,
  message: 'ujira.co wants you to prove this wallet',
  nonce: 'n'.repeat(32),
  signature: 'c2ln'.repeat(22),
};

const challengePath = (recipientId: string, methodId: string = randomUUID()) =>
  `/v1/embed/recipients/${recipientId}/methods/${methodId}/wallet-challenges`;
const proofPath = (recipientId: string, methodId: string = randomUUID()) =>
  `/v1/embed/recipients/${recipientId}/methods/${methodId}/wallet-proofs`;

describe('POST /v1/embed/recipients/{id}/methods/{methodId}/wallet-challenges', () => {
  it('issues a message for its own recipient, readable by the page', async () => {
    const { token, lookup, send } = harness();
    const answer = await send('POST', challengePath(lookup.recipientId), {
      authorization: `Bearer ${token}`,
      origin: SHOP,
    });
    expect(answer.status).toBe(201);
    expect(answer.body).toEqual({
      challengeId: CHALLENGE,
      message: 'ujira.co wants you to prove this wallet',
      nonce: 'n'.repeat(32),
      expiresAt: '2026-11-29T10:10:00.000Z',
    });
    expect(answer.headers.get('access-control-allow-origin')).toBe(SHOP);
  });

  it('refuses another recipient, a page not allowed, and anything but an embed token', async () => {
    const { token, lookup, send } = harness();
    const other = await send('POST', challengePath(randomUUID()), {
      authorization: `Bearer ${token}`,
      origin: SHOP,
    });
    expect([other.status, codeOf(other.body)]).toEqual([404, 'NOT_FOUND']);
    const evil = await send('POST', challengePath(lookup.recipientId), {
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example.com',
    });
    expect([evil.status, codeOf(evil.body)]).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
    const key = await send('POST', challengePath(lookup.recipientId), {
      authorization: `Bearer ${issueToken('test').token}`,
      origin: SHOP,
    });
    expect([key.status, codeOf(key.body)]).toEqual([401, 'TOKEN_INVALID']);
    const bad = await send('POST', challengePath(lookup.recipientId, 'x'), {
      authorization: `Bearer ${token}`,
      origin: SHOP,
    });
    expect(bad.status).toBe(400);
  });

  it('answers an unknown method, a recipient on hold and the rate limit with their codes', async () => {
    for (const [code, status, wire] of [
      ['METHOD_NOT_FOUND', 404, 'NOT_FOUND'],
      ['RECIPIENT_SUSPENDED', 403, 'FORBIDDEN'],
      ['RATE_LIMITED', 429, 'RATE_LIMITED'],
    ] as const) {
      const h = harness({}, { challenge: () => Promise.reject(new EmbedError(code, 'x')) });
      const answer = await h.send('POST', challengePath(h.lookup.recipientId), {
        authorization: `Bearer ${h.token}`,
        origin: SHOP,
      });
      expect([answer.status, codeOf(answer.body)]).toEqual([status, wire]);
      if (code === 'RATE_LIMITED') expect(answer.headers.get('retry-after')).toBe('1');
    }
  });
});

describe('POST /v1/embed/recipients/{id}/methods/{methodId}/wallet-proofs', () => {
  it('hands the proof to the service with the request id, and says the wallet is verified', async () => {
    const { token, lookup, proved, send } = harness();
    const methodId = randomUUID();
    const answer = await send(
      'POST',
      proofPath(lookup.recipientId, methodId),
      { authorization: `Bearer ${token}`, origin: SHOP },
      { ...proofBody, signer: WALLET },
    );
    expect(answer.status).toBe(201);
    expect(answer.body).toEqual({ verificationId: CHALLENGE, level: 'wallet_signature' });
    expect(proved).toHaveLength(1);
    expect(proved[0]).toMatchObject({
      recipientId: lookup.recipientId,
      methodId,
      proof: { ...proofBody, signer: WALLET },
    });
    expect(proved[0]?.correlationId).toMatch(/.+/);
  });

  it('refuses a body outside the contract before the service sees it', async () => {
    const { token, lookup, proved, send } = harness();
    const path = proofPath(lookup.recipientId);
    const headers = { authorization: `Bearer ${token}`, origin: SHOP };
    for (const body of [
      {},
      { ...proofBody, challengeId: 'x' },
      { ...proofBody, signature: '' },
      { ...proofBody, signature: 's'.repeat(257) },
      { ...proofBody, message: 'm'.repeat(1025) },
      { ...proofBody, extra: true },
    ]) {
      expect((await send('POST', path, headers, body)).status).toBe(400);
    }
    expect(proved).toEqual([]);
  });

  it('answers a refusal with its code and reason, and the page can read both', async () => {
    for (const [code, reason] of [
      ['WALLET_PROOF_INVALID', 'SIGNATURE_INVALID'],
      ['WALLET_PROOF_EXPIRED', 'CHALLENGE_USED'],
      ['DESTINATION_NOT_RECEIVABLE', 'NO_TRUSTLINE'],
    ] as const) {
      const h = harness({}, { prove: () => Promise.reject(new WalletProofError(code, reason)) });
      const answer = await h.send(
        'POST',
        proofPath(h.lookup.recipientId),
        { authorization: `Bearer ${h.token}`, origin: SHOP },
        proofBody,
      );
      expect(answer.status).toBe(422);
      expect(errorEnvelopeSchema.parse(answer.body).error).toMatchObject({ code, reason });
      expect(answer.headers.get('access-control-allow-origin')).toBe(SHOP);
    }
  });

  it('answers a chain outage as unavailable', async () => {
    const h = harness(
      {},
      { prove: () => Promise.reject(new EmbedError('CHAIN_UNAVAILABLE', 'x')) },
    );
    const answer = await h.send(
      'POST',
      proofPath(h.lookup.recipientId),
      { authorization: `Bearer ${h.token}`, origin: SHOP },
      proofBody,
    );
    expect([answer.status, codeOf(answer.body)]).toEqual([503, 'CHAIN_UNAVAILABLE']);
  });
});

describe('cross origin', () => {
  it('answers the preflight of the widget routes, and of no other route', async () => {
    const { send } = harness();
    const method = `/v1/embed/recipients/${randomUUID()}/methods/${randomUUID()}`;
    for (const path of [
      '/v1/embed/onboarding',
      `/v1/embed/recipients/${randomUUID()}/methods`,
      `${method}/wallet-challenges`,
      `${method}/wallet-proofs`,
    ]) {
      const answer = await send('OPTIONS', path, {
        origin: SHOP,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      });
      expect(answer.status).toBe(204);
      expect(answer.headers.get('access-control-allow-headers')).toContain('authorization');
      expect(answer.headers.get('access-control-allow-methods')).toBe('GET, POST');
    }
    const other = await send('OPTIONS', '/v1/embed/sessions', { origin: SHOP });
    expect(other.status).toBe(404);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('a refusal made before the route ran', () => {
  const allowed = (token: string) => ({ authorization: `Bearer ${token}`, origin: SHOP });

  function expectReadable(headers: Headers, origin: string): void {
    expect(headers.get('access-control-allow-origin')).toBe(origin);
    expect(headers.get('vary')).toBe('Origin');
    const exposed = (headers.get('access-control-expose-headers') ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase());
    expect(exposed).toEqual(expect.arrayContaining(['retry-after', 'ujira-request-id']));
  }

  it('lets a page its project allows read the 429 once its address spent its budget', async () => {
    const { token, lookup, send } = harness({}, {}, { addressBudget: 2 });
    const path = `/v1/embed/recipients/${lookup.recipientId}/methods`;
    expect((await send('GET', '/v1/embed/onboarding', allowed(token))).status).toBe(200);
    expect((await send('POST', path, allowed(token), wallet)).status).toBe(201);
    for (const [method, at, body] of [
      ['GET', '/v1/embed/onboarding', undefined],
      ['POST', path, wallet],
    ] as const) {
      const answer = await send(method, at, allowed(token), body);
      expect([answer.status, codeOf(answer.body)]).toEqual([429, 'RATE_LIMITED']);
      expect(answer.headers.get('retry-after')).toBe('1');
      expectReadable(answer.headers, SHOP);
    }
  });

  it('exposes Retry-After on every answer the page may read, not only refusals', async () => {
    const { token, send } = harness({}, {}, { addressBudget: 5 });
    const answer = await send('GET', '/v1/embed/onboarding', allowed(token));
    expect(answer.status).toBe(200);
    expectReadable(answer.headers, SHOP);
  });

  it('lets no page its project did not allow read the 429', async () => {
    const { token, send } = harness({}, {}, { addressBudget: 1 });
    const evil = { authorization: `Bearer ${token}`, origin: 'https://evil.example.com' };
    expect((await send('GET', '/v1/embed/onboarding', evil)).status).toBe(403);
    const answer = await send('GET', '/v1/embed/onboarding', evil);
    expect([answer.status, codeOf(answer.body)]).toEqual([429, 'RATE_LIMITED']);
    expect(answer.headers.get('access-control-allow-origin')).toBeNull();
    expect(answer.headers.get('access-control-expose-headers')).toBeNull();
  });

  it('lets no page read a 429 sent with a token that is not live, or with none', async () => {
    const { token, live, send } = harness({}, {}, { addressBudget: 0 });
    live.value = false;
    for (const headers of [allowed(token), { origin: SHOP }]) {
      const answer = await send('GET', '/v1/embed/onboarding', headers);
      expect(answer.status).toBe(429);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('lets an allowed page read a body refused before the route looked at the token', async () => {
    const { token, lookup, send } = harness();
    const path = `/v1/embed/recipients/${lookup.recipientId}/methods`;
    const tooLarge = await send('POST', path, allowed(token), { pad: 'x'.repeat(70_000) });
    expect([tooLarge.status, codeOf(tooLarge.body)]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expectReadable(tooLarge.headers, SHOP);
    const outside = await send('POST', path, allowed(token), {});
    expect([outside.status, codeOf(outside.body)]).toEqual([400, 'INVALID_REQUEST']);
    expectReadable(outside.headers, SHOP);
  });

  it("never checks a token twice when the route's own check refused it", async () => {
    const { token, store, send } = harness();
    const evil = { authorization: `Bearer ${token}`, origin: 'https://evil.example.com' };
    expect((await send('GET', '/v1/embed/onboarding', evil)).status).toBe(403);
    expect(store.finds).toBe(1);
    store.down = true;
    const outage = await send('GET', '/v1/embed/onboarding', allowed(token));
    expect([outage.status, codeOf(outage.body)]).toEqual([503, 'DB_UNAVAILABLE']);
    expect(store.finds).toBe(2);
  });

  it('leaves a refusal unreadable when the token cannot be checked, and says so', async () => {
    const { token, store, lines, send } = harness({}, {}, { addressBudget: 0 });
    store.down = true;
    const answer = await send('GET', '/v1/embed/onboarding', allowed(token));
    expect([answer.status, codeOf(answer.body)]).toEqual([429, 'RATE_LIMITED']);
    expect(answer.headers.get('access-control-allow-origin')).toBeNull();
    const failed = lines.filter((l) => l.startsWith('event=v1_refusal_cors_failed'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('reason=connect_failed');
    expect(failed[0]).not.toContain(token);
  });

  it('stops looking up forged tokens for a 429 once its address has spent a few checks', async () => {
    const { token, store, clock, send } = harness({}, {}, { addressBudget: 0 });
    const forged = () => allowed(issueEmbedToken('test').token);
    for (let i = 0; i < 50; i += 1) {
      const answer = await send('GET', '/v1/embed/onboarding', forged());
      expect(answer.status).toBe(429);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(store.finds).toBe(REFUSAL_CHECKS_BURST);
    // The page its token allows hears nothing readable either, until a check is free again.
    const spent = await send('GET', '/v1/embed/onboarding', allowed(token));
    expect(spent.headers.get('access-control-allow-origin')).toBeNull();
    expect(store.finds).toBe(REFUSAL_CHECKS_BURST);
    clock.now += 1_000;
    expectReadable((await send('GET', '/v1/embed/onboarding', allowed(token))).headers, SHOP);
    expect(store.finds).toBe(REFUSAL_CHECKS_BURST + 1);
  });

  it('checks a token for a refusal the address budget let through, one check per request', async () => {
    const { token, lookup, store, send } = harness({}, {}, { addressBudget: 20 });
    const path = `/v1/embed/recipients/${lookup.recipientId}/methods`;
    for (let i = 0; i < 12; i += 1) {
      const answer = await send('POST', path, allowed(token), {});
      expect(answer.status).toBe(400);
      expectReadable(answer.headers, SHOP);
    }
    expect(store.finds).toBe(12);
  });

  it('answers a preflight the same, whoever asks', async () => {
    const { send } = harness({}, {}, { addressBudget: 5 });
    const answer = await send('OPTIONS', '/v1/embed/onboarding', { origin: SHOP });
    expect(answer.status).toBe(204);
    expect(answer.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('a preflight and the rate limit', () => {
  const preflight = {
    origin: SHOP,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization, content-type',
  };

  // A browser drops the request behind any preflight that is not a 2xx, so
  // no readable refusal could reach the widget; the request itself is still limited.
  it('answers the preflight of an address out of budget as usual, and still refuses the request after it', async () => {
    const { token, lookup, store, buckets, lines, send } = harness({}, {}, { addressBudget: 1 });
    const path = `/v1/embed/recipients/${lookup.recipientId}/methods`;
    const headers = { authorization: `Bearer ${token}`, origin: SHOP };
    expect((await send('GET', '/v1/embed/onboarding', headers)).status).toBe(200);
    expect((await send('POST', path, headers, wallet)).status).toBe(429);
    const takes = buckets.takes;
    const finds = store.finds;

    for (const at of ['/v1/embed/onboarding', path, `${path}/${randomUUID()}/wallet-proofs`]) {
      const answer = await send('OPTIONS', at, preflight);
      expect(answer.status).toBe(204);
      expect(answer.body).toBeUndefined();
      expect(answer.headers.get('access-control-allow-origin')).toBe('*');
      expect(answer.headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(answer.headers.get('access-control-allow-headers')).toBe(
        'authorization, content-type, accept',
      );
      expect(answer.headers.get('access-control-max-age')).toBe('600');
      expect(answer.headers.get('ujira-request-id')).not.toBeNull();
      expect(answer.headers.get('retry-after')).toBeNull();
    }
    // No bucket, no token lookup: a flood of preflights costs the database nothing.
    expect(buckets.takes).toBe(takes);
    expect(store.finds).toBe(finds);
    expect(lines.filter((l) => l.startsWith('event=v1_rate_limited'))).toHaveLength(1);

    const after = await send('POST', path, headers, wallet);
    expect([after.status, codeOf(after.body)]).toEqual([429, 'RATE_LIMITED']);
    expect(after.headers.get('retry-after')).toBe('1');
    expect(buckets.takes).toBe(takes + 1);
  });

  it('still limits OPTIONS on a route that is not the widget', async () => {
    const { buckets, send } = harness({}, {}, { addressBudget: 0 });
    const answer = await send('OPTIONS', '/v1/embed/sessions', preflight);
    expect([answer.status, codeOf(answer.body)]).toEqual([429, 'RATE_LIMITED']);
    expect(buckets.takes).toBe(1);
  });

  it('limits every other method on a widget route as before', async () => {
    const { token, buckets, send } = harness({}, {}, { addressBudget: 0 });
    const headers = { authorization: `Bearer ${token}`, origin: SHOP };
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      const answer = await send(method, '/v1/embed/onboarding', headers);
      expect(answer.status).toBe(429);
    }
    expect(buckets.takes).toBe(6);
  });
});

describe('an embed token on any other route', () => {
  it('is not an API key, so it is refused before any lookup', async () => {
    const { token, send } = harness();
    const answer = await send(
      'POST',
      '/v1/embed/sessions',
      { authorization: `Bearer ${token}` },
      { recipientId: randomUUID() },
    );
    expect([answer.status, codeOf(answer.body)]).toEqual([401, 'TOKEN_MALFORMED']);
    expect(answer.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('embedWidgetApiError', () => {
  it('passes anything that is not the service refusing through as it is', () => {
    const other = new Error('boom');
    expect(embedWidgetApiError(other)).toBe(other);
  });
});
