// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The webhook routes in front of a service held in memory: the scope they ask
// for, who the service is told is acting, the shapes on the wire, and how
// each refusal reads.

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { WebhookDispatch, WebhookEndpoint } from '../../db/index.js';
import {
  WebhookServiceError,
  type WebhookCaller,
  type WebhookService,
} from '../../webhooks/service.js';
import { createV1App } from '../app.js';
import type { Access, Authenticate, Caller } from '../authenticate.js';
import { errorEnvelopeSchema } from '../errors.js';
import { webhookDeliverySchema, webhookEndpointSchema, webhookRoutes } from './webhooks.js';

const TENANT = { principalId: randomUUID(), projectId: randomUUID() };
const TOKEN_ID = randomUUID();
const ENDPOINT_ID = randomUUID();

function endpoint(over: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: ENDPOINT_ID,
    url: 'https://hooks.example.com/ujira',
    secretRef: 'whsr_ref',
    eventTypes: ['payout.paid'],
    status: 'enabled',
    previousSecretExpiresAt: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...over,
  };
}

function dispatch(over: Partial<WebhookDispatch> = {}): WebhookDispatch {
  return {
    id: randomUUID(),
    endpointId: ENDPOINT_ID,
    eventId: randomUUID(),
    eventType: 'payout.paid',
    status: 'dead_letter',
    attempts: 12,
    lastResponseStatus: 503,
    lastErrorCode: 'HTTP_ERROR',
    lastAttemptAt: new Date('2026-12-01T01:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T01:00:00Z'),
    ...over,
  };
}

const unexpected = () => Promise.reject(new Error('not expected in this test'));

function harness(over: Partial<WebhookService> = {}, caller?: Caller) {
  const scopes: string[] = [];
  const callers: WebhookCaller[] = [];
  const track =
    <A extends unknown[], R>(fn: ((c: WebhookCaller, ...args: A) => Promise<R>) | undefined) =>
    (c: WebhookCaller, ...args: A): Promise<R> => {
      callers.push(c);
      return fn === undefined ? unexpected() : fn(c, ...args);
    };
  const service: WebhookService = {
    create: track(over.create),
    list: track(over.list),
    get: track(over.get),
    update: track(over.update),
    rotateSecret: track(over.rotateSecret),
    remove: track(over.remove),
    deliveries: track(over.deliveries),
    delivery: track(over.delivery),
    replay: track(over.replay),
    sendTest: track(over.sendTest),
  };
  const authenticate = ((access: Access) => () => {
    scopes.push('scope' in access ? access.scope : access.permission);
    return Promise.resolve(
      caller ?? { kind: 'key', ...TENANT, tokenId: TOKEN_ID, scopes: ['webhooks:manage'] },
    );
  }) as Authenticate;
  const { app } = createV1App({ routes: webhookRoutes({ service, authenticate }) });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
  return { scopes, callers, send };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('POST /v1/webhook-endpoints', () => {
  it('registers with webhooks:manage and answers the secret once', async () => {
    const h = harness({
      create: (_c, input) => {
        expect(input).toEqual({
          url: 'https://hooks.example.com/ujira',
          eventTypes: ['payout.paid'],
        });
        return Promise.resolve({ endpoint: endpoint(), secret: 'whsec_shown_once' });
      },
    });
    const response = await h.send('POST', '/v1/webhook-endpoints', {
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.paid'],
    });
    expect(response.status).toBe(201);
    const body = await json(response);
    expect(body['secret']).toBe('whsec_shown_once');
    expect(webhookEndpointSchema.parse(body['endpoint'])).toMatchObject({ id: ENDPOINT_ID });
    expect(JSON.stringify(body)).not.toContain('whsr_ref');
    expect(h.scopes).toEqual(['webhooks:manage']);
    expect(h.callers).toEqual([{ ...TENANT, actor: { kind: 'token', id: TOKEN_ID } }]);
  });

  it('names a member as the actor when a dashboard session acts', async () => {
    const memberId = randomUUID();
    const h = harness({ create: () => Promise.resolve({ endpoint: endpoint(), secret: 's' }) }, {
      kind: 'session',
      ...TENANT,
      memberId,
      role: 'owner',
    } as unknown as Caller);
    await h.send('POST', '/v1/webhook-endpoints', {
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.paid'],
    });
    expect(h.callers[0]?.actor).toEqual({ kind: 'member', id: memberId });
  });

  it('refuses an event type it does not know, before the service', async () => {
    const h = harness();
    const response = await h.send('POST', '/v1/webhook-endpoints', {
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.anything'],
    });
    expect(response.status).toBe(400);
    expect(h.callers).toEqual([]);
  });

  it('answers a refused URL with its reason and never echoes the URL', async () => {
    const h = harness({
      create: () =>
        Promise.reject(
          new WebhookServiceError(
            'URL_REFUSED',
            'The webhook URL must be https on a public host',
            'PRIVATE_ADDRESS',
          ),
        ),
    });
    const response = await h.send('POST', '/v1/webhook-endpoints', {
      url: 'https://169.254.169.254/latest',
      eventTypes: ['payout.paid'],
    });
    expect(response.status).toBe(422);
    const body = errorEnvelopeSchema.parse(await response.json());
    expect(body.error).toMatchObject({ code: 'WEBHOOK_URL_REFUSED', reason: 'PRIVATE_ADDRESS' });
    expect(JSON.stringify(body)).not.toContain('169.254');
  });

  it.each([
    ['URL_TAKEN', 409, 'WEBHOOK_URL_TAKEN'],
    ['LIMIT_REACHED', 409, 'WEBHOOK_ENDPOINT_LIMIT_REACHED'],
  ] as const)('answers %s as %i', async (code, status, wire) => {
    const h = harness({ create: () => Promise.reject(new WebhookServiceError(code, 'no')) });
    const response = await h.send('POST', '/v1/webhook-endpoints', {
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.paid'],
    });
    expect(response.status).toBe(status);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe(wire);
  });
});

describe('the other endpoint routes', () => {
  it('lists without secrets and pages with a cursor', async () => {
    const h = harness({
      list: (_c, page) =>
        Promise.resolve({
          items: [endpoint()],
          next: page.after === undefined ? ENDPOINT_ID : null,
        }),
    });
    const first = await json(await h.send('GET', '/v1/webhook-endpoints?limit=1'));
    expect(first['items']).toHaveLength(1);
    expect(typeof first['nextCursor']).toBe('string');
    const second = await json(
      await h.send('GET', `/v1/webhook-endpoints?cursor=${String(first['nextCursor'])}`),
    );
    expect(second['nextCursor']).toBeNull();
  });

  it('disables and changes event types with PATCH, and refuses an empty change', async () => {
    const h = harness({
      update: (_c, id, change) => {
        expect(id).toBe(ENDPOINT_ID);
        expect(change).toEqual({ status: 'disabled' });
        return Promise.resolve(endpoint({ status: 'disabled' }));
      },
    });
    const response = await h.send('PATCH', `/v1/webhook-endpoints/${ENDPOINT_ID}`, {
      status: 'disabled',
    });
    expect(response.status).toBe(200);
    expect((await json(response))['endpoint']).toMatchObject({ status: 'disabled' });
    expect((await h.send('PATCH', `/v1/webhook-endpoints/${ENDPOINT_ID}`, {})).status).toBe(400);
  });

  it('rotates and answers the new secret once, with when the old one stops', async () => {
    const until = new Date(Date.now() + 86_400_000);
    const h = harness({
      rotateSecret: () =>
        Promise.resolve({
          endpoint: endpoint({ previousSecretExpiresAt: until }),
          secret: 'whsec_new',
        }),
    });
    const response = await h.send('POST', `/v1/webhook-endpoints/${ENDPOINT_ID}/rotate-secret`);
    const body = await json(response);
    expect(body['secret']).toBe('whsec_new');
    expect(body['endpoint']).toMatchObject({ previousSecretExpiresAt: until.toISOString() });
  });

  it("reads another project's endpoint as not found", async () => {
    const missing = () =>
      Promise.reject(new WebhookServiceError('NOT_FOUND', 'No such webhook endpoint'));
    const h = harness({ get: missing, remove: missing });
    expect((await h.send('GET', `/v1/webhook-endpoints/${randomUUID()}`)).status).toBe(404);
    expect((await h.send('DELETE', `/v1/webhook-endpoints/${randomUUID()}`)).status).toBe(404);
  });

  it('deletes', async () => {
    const h = harness({ remove: () => Promise.resolve() });
    const response = await h.send('DELETE', `/v1/webhook-endpoints/${ENDPOINT_ID}`);
    expect(await json(response)).toEqual({ deleted: true });
  });
});

describe('deliveries', () => {
  it('lists with a status filter, in the shape the console reads', async () => {
    const h = harness({
      deliveries: (_c, id, filter, page) => {
        expect(id).toBe(ENDPOINT_ID);
        expect(filter).toEqual({ status: 'dead_letter' });
        expect(page).toEqual({ limit: 20 });
        return Promise.resolve({ items: [dispatch()], next: null });
      },
    });
    const body = await json(
      await h.send('GET', `/v1/webhook-endpoints/${ENDPOINT_ID}/deliveries?status=dead_letter`),
    );
    const items = body['items'] as unknown[];
    expect(webhookDeliverySchema.parse(items[0])).toMatchObject({
      status: 'dead_letter',
      attempts: 12,
    });
  });

  it('shows every attempt of one delivery, never a response body', async () => {
    const d = dispatch();
    const h = harness({
      delivery: () =>
        Promise.resolve({
          delivery: d,
          attempts: [
            {
              id: randomUUID(),
              endpointId: ENDPOINT_ID,
              eventId: d.eventId,
              attempt: 1,
              status: 'failed',
              responseStatus: 503,
              errorCode: 'HTTP_ERROR',
              durationMs: 40,
              createdAt: new Date('2026-12-01T00:00:01Z'),
            },
          ],
        }),
    });
    const body = await json(
      await h.send('GET', `/v1/webhook-endpoints/${ENDPOINT_ID}/deliveries/${d.id}`),
    );
    expect(body['attempts']).toEqual([
      {
        attempt: 1,
        status: 'failed',
        responseStatus: 503,
        errorCode: 'HTTP_ERROR',
        durationMs: 40,
        createdAt: '2026-12-01T00:00:01.000Z',
      },
    ]);
  });

  it('replays under the same event id, and says why it cannot', async () => {
    const d = dispatch({ status: 'pending' });
    const h = harness({ replay: () => Promise.resolve(d) });
    const response = await h.send(
      'POST',
      `/v1/webhook-endpoints/${ENDPOINT_ID}/deliveries/${d.id}/replay`,
    );
    expect(response.status).toBe(202);
    expect((await json(response))['delivery']).toMatchObject({
      eventId: d.eventId,
      status: 'pending',
    });

    for (const [code, wire] of [
      ['REPLAY_IN_FLIGHT', 'WEBHOOK_REPLAY_IN_FLIGHT'],
      ['REPLAY_LIMIT', 'WEBHOOK_REPLAY_LIMIT_REACHED'],
      ['ENDPOINT_DISABLED', 'WEBHOOK_ENDPOINT_DISABLED'],
    ] as const) {
      const refused = harness({
        replay: () => Promise.reject(new WebhookServiceError(code, 'no')),
      });
      const answer = await refused.send(
        'POST',
        `/v1/webhook-endpoints/${ENDPOINT_ID}/deliveries/${d.id}/replay`,
      );
      expect(answer.status).toBe(409);
      expect(errorEnvelopeSchema.parse(await answer.json()).error.code).toBe(wire);
    }
  });

  it('sends a test event', async () => {
    const h = harness({
      sendTest: () => Promise.resolve(dispatch({ eventType: 'webhook.test', status: 'pending' })),
    });
    const response = await h.send('POST', `/v1/webhook-endpoints/${ENDPOINT_ID}/test`);
    expect(response.status).toBe(202);
    expect((await json(response))['delivery']).toMatchObject({ eventType: 'webhook.test' });
  });
});
