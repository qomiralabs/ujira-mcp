// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Managing endpoints against a store held in memory: what a URL must be, that
// the secret is sealed for exactly one endpoint and shown once, and how each
// refusal reads.

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type {
  ProjectContext,
  SealedWebhookSecret,
  WebhookDispatch,
  WebhookEndpoint,
} from '../db/index.js';
import { createSealer } from '../keys/sealer.js';
import type { Resolver } from './address-guard.js';
import { openSigningSecret } from './secrets.js';
import {
  createWebhookService,
  WebhookServiceError,
  type WebhookCaller,
  type WebhookStore,
} from './service.js';

const sealer = createSealer(randomBytes(32).toString('base64'));
const CALLER: WebhookCaller = {
  principalId: randomUUID(),
  projectId: randomUUID(),
  actor: { kind: 'member', id: randomUUID() },
};
const publicHost: Resolver = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);

function endpointOf(id: string, url: string, eventTypes: readonly string[]): WebhookEndpoint {
  return {
    id,
    url,
    secretRef: 'r',
    eventTypes,
    status: 'enabled',
    previousSecretExpiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function dispatchOf(endpointId: string): WebhookDispatch {
  return {
    id: randomUUID(),
    endpointId,
    eventId: randomUUID(),
    eventType: 'payout.paid',
    status: 'pending',
    attempts: 1,
    lastResponseStatus: 503,
    lastErrorCode: 'HTTP_ERROR',
    lastAttemptAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function memoryStore() {
  const endpoints = new Map<string, { endpoint: WebhookEndpoint; secret: SealedWebhookSecret }>();
  let replayResult: 'replayed' | 'in_flight' | 'limit' | 'not_found' = 'replayed';
  const store: WebhookStore = {
    create: (_caller, input) => {
      if (endpoints.size >= input.maxEndpoints) return Promise.resolve({ kind: 'limit' });
      if ([...endpoints.values()].some((e) => e.endpoint.url === input.url)) {
        return Promise.resolve({ kind: 'url_taken' });
      }
      const endpoint = endpointOf(input.id, input.url, input.eventTypes);
      endpoints.set(input.id, { endpoint, secret: input.secret });
      return Promise.resolve({ kind: 'created', endpoint });
    },
    list: () =>
      Promise.resolve({ items: [...endpoints.values()].map((e) => e.endpoint), next: null }),
    get: (_context, id) => Promise.resolve(endpoints.get(id)?.endpoint),
    update: (_caller, id, change) => {
      const found = endpoints.get(id);
      if (found === undefined) return Promise.resolve(undefined);
      const endpoint = {
        ...found.endpoint,
        ...(change.status === undefined ? {} : { status: change.status }),
        ...(change.eventTypes === undefined ? {} : { eventTypes: change.eventTypes }),
      };
      endpoints.set(id, { ...found, endpoint });
      return Promise.resolve(endpoint);
    },
    rotate: (_caller, id, secret) => {
      const found = endpoints.get(id);
      if (found === undefined) return Promise.resolve(undefined);
      endpoints.set(id, { ...found, secret });
      return Promise.resolve(found.endpoint);
    },
    remove: (_caller, id) => Promise.resolve(endpoints.delete(id)),
    deliveries: (_context, endpointId) =>
      Promise.resolve(endpoints.has(endpointId) ? { items: [], next: null } : undefined),
    delivery: () => Promise.resolve(undefined),
    replay: (_context, endpointId) =>
      Promise.resolve({
        result: replayResult,
        delivery: replayResult === 'not_found' ? undefined : dispatchOf(endpointId),
      }),
    sendTest: (_context, endpointId) =>
      Promise.resolve(endpoints.has(endpointId) ? dispatchOf(endpointId) : undefined),
  };
  return {
    store,
    endpoints,
    setReplay: (result: typeof replayResult) => {
      replayResult = result;
    },
  };
}

async function refusal(work: Promise<unknown>): Promise<[string, string | undefined] | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    if (error instanceof WebhookServiceError) return [error.code, error.reason];
    throw error;
  }
}

function service(resolver: Resolver = publicHost, maxEndpoints?: number) {
  const memory = memoryStore();
  return {
    ...memory,
    service: createWebhookService({
      store: memory.store,
      sealer,
      resolver,
      ...(maxEndpoints === undefined ? {} : { maxEndpoints }),
    }),
  };
}

describe('the webhook service', () => {
  it('seals the secret for this endpoint and project, and shows it once', async () => {
    const s = service();
    const made = await s.service.create(CALLER, {
      url: 'https://hooks.example.com/ujira#x',
      eventTypes: ['payout.paid', 'payout.paid', 'payout.failed'],
    });
    expect(made.secret).toMatch(/^whsec_/);
    expect(made.endpoint.url).toBe('https://hooks.example.com/ujira');
    expect(made.endpoint.eventTypes).toEqual(['payout.paid', 'payout.failed']);
    const stored = s.endpoints.get(made.endpoint.id);
    if (stored === undefined) throw new Error('not stored');
    expect(stored.secret.ciphertext.toString('utf8')).not.toContain(made.secret);
    expect(openSigningSecret(sealer, CALLER, made.endpoint.id, stored.secret)).toBe(made.secret);
    // Bound to its endpoint: the same sealed value does not open for another.
    expect(() => openSigningSecret(sealer, CALLER, randomUUID(), stored.secret)).toThrow(
      'does not open',
    );
    const listed = await s.service.list(CALLER, { limit: 10 });
    expect(JSON.stringify(listed)).not.toContain(made.secret);
  });

  it.each([
    ['http://hooks.example.com/', 'NOT_HTTPS'],
    ['https://user:pw@hooks.example.com/', 'CREDENTIALS'],
    ['https://127.0.0.1/', 'PRIVATE_ADDRESS'],
    ['https://169.254.169.254/latest', 'PRIVATE_ADDRESS'],
    ['https://localhost/', 'HOST_INVALID'],
  ])('refuses %s with %s', async (url, reason) => {
    const s = service();
    expect(await refusal(s.service.create(CALLER, { url, eventTypes: ['payout.paid'] }))).toEqual([
      'URL_REFUSED',
      reason,
    ]);
    expect(s.endpoints.size).toBe(0);
  });

  it('refuses a name that resolves to a private address', async () => {
    const s = service(() => Promise.resolve([{ address: '10.0.0.8', family: 4 }]));
    expect(
      await refusal(
        s.service.create(CALLER, {
          url: 'https://hooks.example.com/',
          eventTypes: ['payout.paid'],
        }),
      ),
    ).toEqual(['URL_REFUSED', 'PRIVATE_ADDRESS']);
  });

  it('refuses a second endpoint on one URL, and one past the cap', async () => {
    const s = service(publicHost, 1);
    await s.service.create(CALLER, { url: 'https://a.example.com/', eventTypes: ['payout.paid'] });
    expect(
      await refusal(
        s.service.create(CALLER, { url: 'https://b.example.com/', eventTypes: ['payout.paid'] }),
      ),
    ).toEqual(['LIMIT_REACHED', undefined]);
    const roomy = service();
    await roomy.service.create(CALLER, {
      url: 'https://a.example.com/',
      eventTypes: ['payout.paid'],
    });
    expect(
      await refusal(
        roomy.service.create(CALLER, {
          url: 'https://a.example.com/',
          eventTypes: ['payout.paid'],
        }),
      ),
    ).toEqual(['URL_TAKEN', undefined]);
  });

  it('rotates to a new secret sealed under a new ref', async () => {
    const s = service();
    const made = await s.service.create(CALLER, {
      url: 'https://hooks.example.com/',
      eventTypes: ['payout.paid'],
    });
    const before = s.endpoints.get(made.endpoint.id)?.secret.secretRef;
    const rotated = await s.service.rotateSecret(CALLER, made.endpoint.id);
    const after = s.endpoints.get(made.endpoint.id)?.secret;
    if (after === undefined) throw new Error('gone');
    expect(rotated.secret).not.toBe(made.secret);
    expect(after.secretRef).not.toBe(before);
    expect(openSigningSecret(sealer, CALLER, made.endpoint.id, after)).toBe(rotated.secret);
  });

  it("reads another project's endpoint, or none, as not found", async () => {
    const s = service();
    const id = randomUUID();
    expect(await refusal(s.service.get(CALLER, id))).toEqual(['NOT_FOUND', undefined]);
    expect(await refusal(s.service.rotateSecret(CALLER, id))).toEqual(['NOT_FOUND', undefined]);
    expect(await refusal(s.service.remove(CALLER, id))).toEqual(['NOT_FOUND', undefined]);
    expect(await refusal(s.service.update(CALLER, id, { status: 'disabled' }))).toEqual([
      'NOT_FOUND',
      undefined,
    ]);
    expect(await refusal(s.service.deliveries(CALLER, id, {}, { limit: 5 }))).toEqual([
      'NOT_FOUND',
      undefined,
    ]);
    expect(await refusal(s.service.sendTest(CALLER, id))).toEqual(['NOT_FOUND', undefined]);
  });

  it('replays only to an enabled endpoint, and says why it will not', async () => {
    const s = service();
    const { endpoint } = await s.service.create(CALLER, {
      url: 'https://hooks.example.com/',
      eventTypes: ['payout.paid'],
    });
    const replayed = await s.service.replay(CALLER, endpoint.id, randomUUID());
    expect(replayed.endpointId).toBe(endpoint.id);
    s.setReplay('in_flight');
    expect(await refusal(s.service.replay(CALLER, endpoint.id, randomUUID()))).toEqual([
      'REPLAY_IN_FLIGHT',
      undefined,
    ]);
    s.setReplay('limit');
    expect(await refusal(s.service.replay(CALLER, endpoint.id, randomUUID()))).toEqual([
      'REPLAY_LIMIT',
      undefined,
    ]);
    s.setReplay('not_found');
    expect(await refusal(s.service.replay(CALLER, endpoint.id, randomUUID()))).toEqual([
      'NOT_FOUND',
      undefined,
    ]);
    await s.service.update(CALLER, endpoint.id, { status: 'disabled' });
    expect(await refusal(s.service.replay(CALLER, endpoint.id, randomUUID()))).toEqual([
      'ENDPOINT_DISABLED',
      undefined,
    ]);
    expect(await refusal(s.service.sendTest(CALLER, endpoint.id))).toEqual([
      'ENDPOINT_DISABLED',
      undefined,
    ]);
  });

  it('passes only the tenant on to the store, whatever else the caller carries', async () => {
    const seen: ProjectContext[] = [];
    const memory = memoryStore();
    const svc = createWebhookService({
      store: {
        ...memory.store,
        list: (context, page) => {
          seen.push(context);
          return memory.store.list(context, page);
        },
      },
      sealer,
      resolver: publicHost,
    });
    await svc.list(CALLER, { limit: 5 });
    expect(seen).toEqual([{ principalId: CALLER.principalId, projectId: CALLER.projectId }]);
  });
});
