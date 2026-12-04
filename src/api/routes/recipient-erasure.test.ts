// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The erasure route in front of a service held in memory and the real
// authenticate over a key store stub: what it answers, the scope it needs,
// who it records as asking, and how a refusal reads. The service on a real
// database is in test/recipient-erasure.db.test.ts.

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { ApiScope } from '../../auth/scopes.js';
import type { TokenAuthenticator } from '../../auth/token-auth.js';
import {
  DatabaseUnavailableError,
  type ErasureCounts,
  type ProjectContext,
  type RecipientErasure,
} from '../../db/index.js';
import {
  ErasureError,
  type EraseInput,
  type RecipientErasureService,
} from '../../identity/erasure.js';
import { createV1App } from '../app.js';
import { createAuthenticate } from '../authenticate.js';
import { errorEnvelopeSchema } from '../errors.js';
import { actorOf, erasureApiError, recipientErasureRoutes } from './recipient-erasure.js';

const TENANT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const TOKEN_ID = randomUUID();
const NOW = new Date('2026-12-04T09:00:00.000Z');

const NOTHING: ErasureCounts = {
  emails: 1,
  payoutMethods: 1,
  walletChallenges: 0,
  signingRequests: 0,
  embedSessions: 0,
  identityChecks: 0,
  storedAnswers: 0,
  consoleEntries: 0,
  consoleReceipts: 0,
};

function erasure(recipientId: string): RecipientErasure {
  return {
    id: randomUUID(),
    projectId: TENANT.projectId,
    recipientId,
    requestedBy: 'principal',
    actor: { kind: 'token', id: TOKEN_ID },
    erasedAt: NOW,
  };
}

function harness(
  erase?: RecipientErasureService['erase'],
  scopes: readonly ApiScope[] = ['recipients:read', 'recipients:write'],
) {
  const calls: { context: ProjectContext; input: EraseInput; correlationId: string }[] = [];
  const service: RecipientErasureService = {
    erase:
      erase ??
      ((context, input, correlationId) => {
        calls.push({ context, input, correlationId });
        return Promise.resolve({
          erasure: erasure(input.recipientId),
          alreadyErased: false,
          removed: NOTHING,
        });
      }),
    ledger: () => Promise.resolve([]),
    replay: () => Promise.resolve({ applied: 0, alreadyErased: 0, absent: 0 }),
  };
  const tokens: TokenAuthenticator = {
    authenticate: () =>
      Promise.resolve({
        ok: true,
        tenant: { ...TENANT, tokenId: TOKEN_ID, prefix: 'ujk_test_stub', scopes: [...scopes] },
      }),
    forget: () => undefined,
  };
  const { app } = createV1App({
    routes: recipientErasureRoutes({ service, authenticate: createAuthenticate({ tokens }) }),
  });
  const post = async (path: string, auth = true) => {
    const response = await app.request(path, {
      method: 'POST',
      headers: auth ? { authorization: 'Bearer ujk_test_stub' } : {},
    });
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
  return { calls, post };
}

const codeOf = (body: unknown): string => errorEnvelopeSchema.parse(body).error.code;

describe('POST /v1/recipients/{id}/erase', () => {
  it('erases the recipient in the caller tenant and records the key as asking', async () => {
    const { calls, post } = harness();
    const recipientId = randomUUID();
    const answer = await post(`/v1/recipients/${recipientId}/erase`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      erasure: {
        id: expect.any(String) as unknown,
        recipientId,
        requestedBy: 'principal',
        erasedAt: NOW.toISOString(),
        alreadyErased: false,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.context).toEqual(TENANT);
    expect(calls[0]?.input).toEqual({
      recipientId,
      actor: { kind: 'token', id: TOKEN_ID },
      requestedBy: 'principal',
    });
  });

  it('says so when the recipient was erased before, and answers with that erasure', async () => {
    const recipientId = randomUUID();
    const first = erasure(recipientId);
    const { post } = harness(() =>
      Promise.resolve({ erasure: first, alreadyErased: true, removed: null }),
    );
    const answer = await post(`/v1/recipients/${recipientId}/erase`);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ erasure: { id: first.id, alreadyErased: true } });
  });

  it('answers not found for a recipient the tenant does not hold', async () => {
    const { post } = harness(() =>
      Promise.reject(new ErasureError('RECIPIENT_NOT_FOUND', 'no such recipient in this project')),
    );
    const answer = await post(`/v1/recipients/${randomUUID()}/erase`);
    expect(answer.status).toBe(404);
    expect(codeOf(answer.body)).toBe('NOT_FOUND');
  });

  it('answers 503 when the database is down', async () => {
    const { post } = harness(() => Promise.reject(new DatabaseUnavailableError('timeout')));
    const answer = await post(`/v1/recipients/${randomUUID()}/erase`);
    expect(answer.status).toBe(503);
    expect(codeOf(answer.body)).toBe('DB_UNAVAILABLE');
  });

  it('needs the recipients write scope and a caller, and an id', async () => {
    const reader = harness(undefined, ['recipients:read']);
    const refused = await reader.post(`/v1/recipients/${randomUUID()}/erase`);
    expect(refused.status).toBe(403);
    expect(reader.calls).toEqual([]);
    const nobody = harness();
    expect((await nobody.post(`/v1/recipients/${randomUUID()}/erase`, false)).status).toBe(401);
    const bad = await nobody.post('/v1/recipients/not-an-id/erase');
    expect(bad.status).toBe(400);
    expect(codeOf(bad.body)).toBe('INVALID_REQUEST');
    expect(nobody.calls).toEqual([]);
  });
});

describe('who asked', () => {
  it('is the token for a key and the member for a session, by id only', () => {
    expect(
      actorOf({ kind: 'key', ...TENANT, tokenId: TOKEN_ID, scopes: ['recipients:write'] }),
    ).toEqual({ kind: 'token', id: TOKEN_ID });
    const memberId = randomUUID();
    expect(
      actorOf({
        kind: 'session',
        ...TENANT,
        memberId,
        role: 'owner',
        session: {} as never,
      }),
    ).toEqual({ kind: 'member', id: memberId });
  });

  it('leaves an error it does not know as it is', () => {
    const other = new Error('something else');
    expect(erasureApiError(other)).toBe(other);
  });
});
