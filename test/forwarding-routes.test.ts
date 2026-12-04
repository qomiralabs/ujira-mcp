// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The forwarding routes in front of the real service on the in memory
// tables, with real sign in and real API keys: who may read and who may sign,
// that a submit is answered once per key and sends once per deposit whatever
// the key, and that another project's deposit is not found.

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { createAuthenticate } from '../src/api/authenticate.js';
import { memoryIdempotencyStore } from '../src/api/idempotency.js';
import { buildOpenApi } from '../src/api/openapi.js';
import { apiKeyRoutes } from '../src/api/routes/api-keys.js';
import { authRoutes } from '../src/api/routes/auth.js';
import { forwardingRoutes } from '../src/api/routes/forwarding.js';
import { createApiKeyService } from '../src/auth/api-key-service.js';
import { SignIn } from '../src/auth/sign-in.js';
import { createTokenAuthenticator } from '../src/auth/token-auth.js';
import type { ProjectContext } from '../src/db/index.js';
import { codeOf, MemoryKeys, ProjectSignInStore, requestFor } from './api-key-helpers.js';
import { A, B, EXCHANGE, MANDATE, USDC, world } from './forwarding-fakes.js';
import {
  clientFor,
  ORIGIN,
  signInWith,
  START,
  verifier,
  wallet,
  type Clock,
} from './sign-in-helpers.js';

function harness() {
  const w = world();
  const clock: Clock = { now: START };
  const now = () => new Date(clock.now);
  const sessions = new ProjectSignInStore(clock);
  const keys = new MemoryKeys(clock);
  const log = () => undefined;
  const signIn = new SignIn({ store: sessions, verifier, origin: ORIGIN, log, now });
  const tokens = createTokenAuthenticator({ store: keys, environment: 'test', log, now });
  const keyService = createApiKeyService({
    records: keys,
    environment: 'test',
    onRevoked: (prefix) => {
      tokens.forget(prefix);
    },
    now,
  });
  const authenticate = createAuthenticate({ tokens, session: { signIn, origin: ORIGIN } });
  const routes = [
    ...authRoutes({ signIn, origin: ORIGIN, now }),
    ...apiKeyRoutes({ keys: keyService, authenticate }),
    ...forwardingRoutes({
      authenticate,
      service: w.service,
      idempotency: memoryIdempotencyStore(now),
      log,
    }),
  ];
  const v1 = createV1App({ routes, log });
  const request = requestFor(v1.app);
  const call = clientFor(v1.app);

  async function member(context: ProjectContext, role = 'owner') {
    const kp = wallet();
    sessions.grant(kp.publicKey(), { principalId: context.principalId, name: 'Acme', role });
    const memberId = sessions.members.get(kp.publicKey()) ?? '';
    sessions.access.set(memberId, [{ ...context, role }]);
    const { token } = await signInWith(call, kp, { client: randomUUID() });
    if (token === undefined) throw new Error('sign in failed');
    return { ...context, cookie: token };
  }

  return { w, request, member, routes };
}

let paymentIds = 5_000;
function arrive(
  h: ReturnType<typeof harness>,
  over: { asset?: string; forwardable?: boolean } = {},
) {
  paymentIds += 1;
  h.w.chain.payments.push({
    id: String(paymentIds),
    txHash: paymentIds.toString(16).padStart(64, '0'),
    from: EXCHANGE,
    asset: over.asset ?? USDC,
    forwardable: over.forwardable ?? true,
    amount: 30_000_000n,
    memo: null,
    at: new Date(START),
  });
}

describe('the forwarding routes', () => {
  it('asks for the deposit address, shows it once open, and lists what arrived', async () => {
    const h = harness();
    const owner = await h.member(A);
    const as = { cookie: owner.cookie, project: owner.projectId };
    expect((await h.request('GET', '/v1/forwarding-account', as)).json).toEqual({ account: null });
    const mandateId = h.w.tables.addMandate(A, MANDATE);
    const opened = await h.request('POST', '/v1/forwarding-account', {
      ...as,
      body: { mandateId },
    });
    expect(opened.status).toBe(201);
    expect(opened.json?.['account']).toMatchObject({ status: 'opening', address: null });
    await h.w.run();
    const shown = await h.request('GET', '/v1/forwarding-account', as);
    expect(shown.json?.['account']).toMatchObject({
      status: 'active',
      minimum: { amount: '10000000', asset: 'USDC', scale: 7 },
    });
    arrive(h);
    arrive(h, { asset: 'native', forwardable: false });
    await h.w.run();
    const listed = await h.request('GET', '/v1/forwarding-account/deposits?limit=1', as);
    expect(listed.status).toBe(200);
    expect(listed.json?.['items']).toHaveLength(1);
    expect(listed.json?.['nextCursor']).toEqual(expect.any(String));
  });

  it('forwards a deposit once: a replayed key gets the first answer, a new key is refused', async () => {
    const h = harness();
    const owner = await h.member(A);
    const as = { cookie: owner.cookie, project: owner.projectId };
    const mandateId = h.w.tables.addMandate(A, MANDATE);
    await h.request('POST', '/v1/forwarding-account', { ...as, body: { mandateId } });
    await h.w.run();
    arrive(h);
    await h.w.run();
    const items = (await h.request('GET', '/v1/forwarding-account/deposits', as)).json?.['items'];
    const id = String((items as { id: string }[])[0]?.id);
    const prepared = await h.request('POST', `/v1/forwarding-account/deposits/${id}/prepare`, as);
    expect(prepared.status).toBe(201);
    const request = prepared.json?.['signingRequest'] as { xdr: string; action: string };
    expect(request.action).toBe('forward');
    const submit = (key: string) =>
      h.request('POST', `/v1/forwarding-account/deposits/${id}/submit`, {
        ...as,
        headers: { 'idempotency-key': key },
        body: { xdr: `signed:${request.xdr}` },
      });
    const first = await submit('forward-1');
    expect(first.status).toBe(200);
    const replay = await submit('forward-1');
    expect(replay.json).toEqual(first.json);
    const again = await submit('forward-2');
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe('DEPOSIT_NOT_READY');
    expect(h.w.chain.sent).toHaveLength(1);
  });

  it('lets an API key read but not sign, and hides another project', async () => {
    const h = harness();
    const owner = await h.member(A);
    const as = { cookie: owner.cookie, project: owner.projectId };
    const mandateId = h.w.tables.addMandate(A, MANDATE);
    await h.request('POST', '/v1/forwarding-account', { ...as, body: { mandateId } });
    await h.w.run();
    arrive(h);
    await h.w.run();
    const created = await h.request('POST', '/v1/api-keys', {
      ...as,
      body: { name: 'Reads', scopes: ['mandates:read'] },
    });
    const key = String(created.json?.['secret']);
    expect((await h.request('GET', '/v1/forwarding-account', { key })).status).toBe(200);
    const byKey = await h.request('POST', '/v1/forwarding-account', { key, body: { mandateId } });
    expect(byKey.status).toBe(403);
    const items = (await h.request('GET', '/v1/forwarding-account/deposits', as)).json?.['items'];
    const id = String((items as { id: string }[])[0]?.id);
    const stranger = await h.member(B);
    const theirs = { cookie: stranger.cookie, project: stranger.projectId };
    const refused = await h.request(
      'POST',
      `/v1/forwarding-account/deposits/${id}/prepare`,
      theirs,
    );
    expect(refused.status).toBe(404);
    expect(
      (await h.request('GET', '/v1/forwarding-account/deposits', theirs)).json?.['items'],
    ).toEqual([]);
  });

  it('is in the OpenAPI document with the codes it answers', () => {
    const h = harness();
    const doc = buildOpenApi(h.routes, { title: 'UJIRA', version: '1' });
    const operation = doc.paths['/v1/forwarding-account/deposits/{id}/submit']?.['post'];
    expect(operation?.['operationId']).toBe('submitForward');
    expect(JSON.stringify(operation)).toContain('DEPOSIT_NOT_READY');
  });
});
