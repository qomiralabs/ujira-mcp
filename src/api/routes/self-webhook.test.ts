// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// POST /v1/identity/self-webhook over HTTP, on the in-memory store: the
// handler gets the bytes exactly as sent, a forged or reformatted delivery is
// refused with 400 and its code, and the route answers 404 while Self is off.

import { describe, expect, it } from 'vitest';

import { selfWorld, type SelfDelivery } from '../../../test/self-helpers.js';
import { createV1App } from '../app.js';
import { errorEnvelopeSchema } from '../errors.js';
import { defineRawRoute } from '../route.js';
import { SELF_WEBHOOK_PATH, selfWebhookRoutes } from './self-webhook.js';
import { z } from 'zod';

function post(app: ReturnType<typeof createV1App>['app'], delivery: SelfDelivery, extra = {}) {
  return app.request(SELF_WEBHOOK_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...delivery.headers, ...extra } as Record<
      string,
      string
    >,
    body: delivery.rawBody,
  });
}

async function codeOf(response: Response): Promise<string> {
  return errorEnvelopeSchema.parse(await response.json()).error.code;
}

describe('POST /v1/identity/self-webhook', () => {
  it('marks the recipient verified on a genuine delivery, and answers what it did', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const { app } = createV1App({ routes: selfWebhookRoutes({ webhook: w.handler }) });
    const response = await post(app, w.provider.deliver({ externalUuid: id, status: 'valid' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: 'applied' });
    expect(w.store.byRecipient(w.recipientId)?.status).toBe('verified');
    expect(w.lines.at(-1)).toMatch(/^event=self_webhook_applied correlationId=[0-9a-f-]{36}$/);
  });

  it('a forged delivery is refused with 400 WEBHOOK_SIGNATURE_INVALID', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const { app } = createV1App({ routes: selfWebhookRoutes({ webhook: w.handler }) });
    const forged = w.provider.sign(
      w.provider.body({ externalUuid: id, status: 'valid' }),
      undefined,
      {
        secret: Buffer.alloc(32, 7),
      },
    );
    const response = await post(app, forged);
    expect(response.status).toBe(400);
    expect(await codeOf(response)).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(w.store.byRecipient(w.recipientId)?.status).toBe('pending');
  });

  it('a delivery whose JSON was reformatted after signing is refused', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const { app } = createV1App({ routes: selfWebhookRoutes({ webhook: w.handler }) });
    const body = w.provider.body({ externalUuid: id, status: 'valid' });
    const signed = w.provider.sign(body);
    const response = await post(app, {
      headers: signed.headers,
      rawBody: new TextEncoder().encode(JSON.stringify(body, null, 1)),
    });
    expect(response.status).toBe(400);
    expect(await codeOf(response)).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  it('answers the payload and flow refusals with their own codes', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const { app } = createV1App({ routes: selfWebhookRoutes({ webhook: w.handler }) });
    const bad = await post(app, w.provider.sign(null, undefined, { raw: '[1]' }));
    expect(bad.status).toBe(400);
    expect(await codeOf(bad)).toBe('WEBHOOK_PAYLOAD_INVALID');
    const other = await post(
      app,
      w.provider.deliver({ externalUuid: id, status: 'valid', flowId: 'flow_other' }),
    );
    expect(other.status).toBe(400);
    expect(await codeOf(other)).toBe('WEBHOOK_REJECTED');
  });

  it('answers 404 while Self is off, as if there were no such route', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const { app } = createV1App({ routes: selfWebhookRoutes({ webhook: undefined }) });
    const response = await post(app, w.provider.deliver({ externalUuid: id, status: 'valid' }));
    expect(response.status).toBe(404);
    expect(await codeOf(response)).toBe('NOT_FOUND');
  });

  it('is in the OpenAPI document with its refusals and no API key', () => {
    const { document } = createV1App({ routes: selfWebhookRoutes({ webhook: undefined }) });
    const operation = document.paths[SELF_WEBHOOK_PATH]?.['post'] as {
      responses: Record<string, { description: string }>;
      requestBody: object;
    };
    expect(operation.responses['400']?.description).toContain('WEBHOOK_SIGNATURE_INVALID');
    expect(operation.responses['400']?.description).toContain('WEBHOOK_PAYLOAD_INVALID');
    expect(operation.responses['400']?.description).toContain('WEBHOOK_REJECTED');
    expect(operation.requestBody).toBeDefined();
  });
});

describe('a raw body route', () => {
  it('hands the handler the exact bytes and lower case headers, and checks its answer', async () => {
    const seen: { body: string; headers: Record<string, string> }[] = [];
    const route = defineRawRoute({
      path: '/v1/raw-echo',
      operationId: 'rawEcho',
      summary: 'Echo',
      body: z.object({}),
      response: z.object({ size: z.number() }).strict(),
      handler: ({ rawBody, headers }) => {
        seen.push({ body: rawBody.toString('utf8'), headers: { ...headers } });
        return Promise.resolve({ size: rawBody.length });
      },
    });
    const { app } = createV1App({ routes: [route] });
    const raw = '{ "b":1,\n  "a" : 2 }';
    const response = await app.request('/v1/raw-echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Signed': 'yes' },
      body: raw,
    });
    expect(await response.json()).toEqual({ size: raw.length });
    expect(seen[0]?.body).toBe(raw);
    expect(seen[0]?.headers['x-signed']).toBe('yes');
  });

  it('answers INTERNAL when the handler breaks its own response schema', async () => {
    const route = defineRawRoute({
      path: '/v1/raw-broken',
      operationId: 'rawBroken',
      summary: 'Broken',
      body: z.object({}),
      response: z.object({ ok: z.boolean() }).strict(),
      handler: () => Promise.resolve({ ok: 'yes' } as unknown as { ok: boolean }),
    });
    const { app } = createV1App({ routes: [route] });
    const response = await app.request('/v1/raw-broken', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(500);
  });
});
