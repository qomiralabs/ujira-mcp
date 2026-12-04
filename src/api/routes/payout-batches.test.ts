// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The batch route in front of a service held in memory: what it accepts,
// which scope it asks for, how a retry is answered, and how each refusal
// reads on the wire. The route on a real database and the fake chain is in
// payout-batches.db.test.ts.

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  DatabaseUnavailableError,
  PayoutConflictError,
  type CreatedPayoutBatch,
  type PayoutView,
  type ProjectContext,
} from '../../db/index.js';
import { tokenAmount } from '../../money/index.js';
import {
  PayoutBatchError,
  type CreateBatchInput,
  type PayoutBatchService,
} from '../../payouts/payout-batch.js';
import { PayoutServiceError } from '../../payouts/payout-service.js';
import { createV1App } from '../app.js';
import type { Access, Authenticate, Caller } from '../authenticate.js';
import { errorEnvelopeSchema } from '../errors.js';
import { memoryIdempotencyStore } from '../idempotency.js';
import { buildOpenApi } from '../openapi.js';
import { payoutBatchRoutes } from './payout-batches.js';

const TENANT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const MANDATE_ID = randomUUID();
const RECIPIENT_ID = randomUUID();
const CONTRACT = 'CDEEDQ64YS6XHBTWC3QLS5JWOLI3LSO46VDDZE66FW6CZGHZNRDV4GZW';
const WALLET = 'GBT7ITQKEX3Z2YWIYLPRQ5W3JLA2TJ3JTABB765ZYNG7VLX5YYUPI3DT';
const CREATED = new Date('2026-12-04T09:00:00.000Z');
const NET = 'stellar:testnet';

function usdc(amount: string) {
  return { amount, asset: 'USDC', network: NET, scale: 7 };
}

function made(input: CreateBatchInput, blocked: readonly number[] = []): CreatedPayoutBatch {
  const zero = tokenAmount(0n, 'USDC', 'stellar');
  const batchId = randomUUID();
  const items = input.items.map((item, index): PayoutView => {
    const amount = tokenAmount(item.amount.amount, 'USDC', 'stellar');
    const id = randomUUID();
    const refused = blocked.includes(index);
    return {
      principalId: TENANT.principalId,
      payout: {
        id,
        projectId: TENANT.projectId,
        mandateId: MANDATE_ID,
        recipientId: item.recipientId,
        taskId: item.taskId,
        idempotencyKey: `batch:${batchId}:${String(index)}`,
        network: NET,
        amount,
        fee: zero,
        status: refused ? 'blocked' : 'queued',
        blockedBy: refused ? 'INSUFFICIENT_FUNDS' : null,
        onchainPayoutId: 'f'.repeat(64),
        requestTxHash: null,
        metadata: item.metadata ?? {},
        createdAt: CREATED,
        updatedAt: CREATED,
        settledAt: null,
      },
      mandate: { id: MANDATE_ID, contractAddress: CONTRACT },
      recipient: { id: item.recipientId, label: 'Ada' },
      legs: [
        {
          id: randomUUID(),
          payoutId: id,
          index: 0,
          payoutMethodId: randomUUID(),
          method: 'stellar_wallet',
          destination: WALLET,
          amount,
          fee: zero,
          legKey: 'a'.repeat(64),
          txHash: null,
          status: refused ? 'cancelled' : 'planned',
          createdAt: CREATED,
          updatedAt: CREATED,
        },
      ],
      receiptId: null,
    };
  });
  return {
    created: true,
    batch: {
      id: batchId,
      projectId: TENANT.projectId,
      mandateId: MANDATE_ID,
      idempotencyKey: input.idempotencyKey,
      requestHash: 'e'.repeat(64),
      network: NET,
      itemCount: items.length,
      total: tokenAmount(
        input.items.reduce((total, item) => total + BigInt(item.amount.amount), 0n),
        'USDC',
        'stellar',
      ),
      createdAt: CREATED,
    },
    items,
  };
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function harness(create?: (input: CreateBatchInput) => Promise<CreatedPayoutBatch>) {
  const creates: CreateBatchInput[] = [];
  const callers: ProjectContext[] = [];
  const service: PayoutBatchService = {
    async create(context, input) {
      callers.push(context);
      creates.push(input);
      return (create ?? ((i) => Promise.resolve(made(i))))(input);
    },
  };
  const scopes: string[] = [];
  const authenticate = ((access: Access) => () => {
    scopes.push('scope' in access ? access.scope : access.permission);
    return Promise.resolve<Caller>({ kind: 'key', ...TENANT, tokenId: randomUUID(), scopes: [] });
  }) as Authenticate;
  const routes = payoutBatchRoutes({
    service,
    authenticate,
    idempotency: { store: memoryIdempotencyStore(), log: () => undefined },
  });
  const { app } = createV1App({ routes });
  return {
    routes,
    creates,
    callers,
    scopes,
    async send(body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
      const response = await app.request('/v1/payouts/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        headers: response.headers,
        body: (await response.json()) as Record<string, unknown>,
      };
    },
  };
}

function item(over: Record<string, unknown> = {}) {
  return {
    recipientId: RECIPIENT_ID,
    amount: usdc('25000000'),
    taskId: `task-${randomUUID()}`,
    ...over,
  };
}

function body(items: readonly unknown[] = [item(), item()]) {
  return { mandateId: MANDATE_ID, items };
}

function errorOf(answer: Answer) {
  return errorEnvelopeSchema.parse(answer.body).error;
}

describe('POST /v1/payouts/batch', () => {
  it('answers 202 with the batch and every payout in item order, after asking for payouts:write', async () => {
    const h = harness((input) => Promise.resolve(made(input, [1])));
    const items = [item({ metadata: { run: 'w49' } }), item({ amount: usdc('5') })];
    const sent = body(items);
    const answer = await h.send(sent, { 'idempotency-key': 'batch-1' });
    expect(answer.status).toBe(202);
    expect(h.scopes).toEqual(['payouts:write']);
    expect(h.callers).toMatchObject([TENANT]);
    expect(h.creates[0]).toMatchObject({ mandateId: MANDATE_ID, idempotencyKey: 'batch-1' });
    expect(answer.body['batch']).toMatchObject({
      mandateId: MANDATE_ID,
      itemCount: 2,
      total: usdc('25000005'),
      blocked: 1,
      createdAt: CREATED.toISOString(),
    });
    const payouts = answer.body['payouts'] as { taskId: string; status: string; legs: unknown[] }[];
    expect(payouts.map((p) => p.taskId)).toEqual(items.map((i) => i.taskId));
    expect(payouts.map((p) => p.status)).toEqual(['queued', 'blocked']);
    // Metadata is never sent back, and the destination is masked.
    expect(JSON.stringify(answer.body)).not.toContain('w49');
    expect(JSON.stringify(answer.body)).not.toContain(WALLET);
  });

  it('replays the first answer for the same key and body, running the service once', async () => {
    const h = harness();
    const sent = body();
    const first = await h.send(sent, { 'idempotency-key': 'batch-2' });
    const again = await h.send(sent, { 'idempotency-key': 'batch-2' });
    expect(again.status).toBe(202);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(h.creates).toHaveLength(1);
  });

  it('needs an Idempotency-Key', async () => {
    const h = harness();
    const answer = await h.send(body());
    expect(answer.status).toBe(400);
    expect(errorOf(answer).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(h.creates).toEqual([]);
  });

  it('refuses no items, more than 100, and an unknown field, before the service', async () => {
    const h = harness();
    const none = await h.send(body([]), { 'idempotency-key': 'b-none' });
    expect(errorOf(none).details).toEqual([{ path: 'body.items', issue: 'too_small' }]);
    const many = await h.send(body(Array.from({ length: 101 }, () => item())), {
      'idempotency-key': 'b-many',
    });
    expect(errorOf(many).details).toEqual([{ path: 'body.items', issue: 'too_big' }]);
    const stray = await h.send(body([item(), item({ fee: '1' })]), { 'idempotency-key': 'b-x' });
    expect(errorOf(stray).details).toEqual([
      { path: 'body.items.1.fee', issue: 'unrecognized_keys' },
    ]);
    expect(h.creates).toEqual([]);
  });

  it('names every invalid item, and every reused task, by index', async () => {
    const invalid = harness(() =>
      Promise.reject(
        new PayoutBatchError('ITEMS_INVALID', [
          { index: 0, field: 'recipientId', issue: 'not_found' },
          { index: 3, field: 'amount.asset', issue: 'mismatch' },
        ]),
      ),
    );
    const bad = await invalid.send(body(), { 'idempotency-key': 'b-bad' });
    expect(bad.status).toBe(400);
    expect(errorOf(bad)).toMatchObject({
      code: 'INVALID_REQUEST',
      details: [
        { path: 'body.items.0.recipientId', issue: 'not_found' },
        { path: 'body.items.3.amount.asset', issue: 'mismatch' },
      ],
    });
    const reused = harness(() =>
      Promise.reject(
        new PayoutBatchError('TASKS_REUSED', [{ index: 1, field: 'taskId', issue: 'reused' }]),
      ),
    );
    const taken = await reused.send(body(), { 'idempotency-key': 'b-taken' });
    expect(taken.status).toBe(409);
    expect(errorOf(taken)).toMatchObject({
      code: 'TASK_ID_REUSED',
      details: [{ path: 'body.items.1.taskId', issue: 'reused' }],
    });
  });

  it('lists at most 20 item problems', async () => {
    const h = harness(() =>
      Promise.reject(
        new PayoutBatchError(
          'ITEMS_INVALID',
          Array.from({ length: 30 }, (_, index) => ({
            index,
            field: 'recipientId',
            issue: 'not_found' as const,
          })),
        ),
      ),
    );
    const answer = await h.send(body(), { 'idempotency-key': 'b-30' });
    expect(errorOf(answer).details).toHaveLength(20);
  });

  it.each([
    [new PayoutConflictError('IDEMPOTENCY_KEY_REUSED'), 422, 'IDEMPOTENCY_KEY_REUSED'],
    [new PayoutConflictError('TASK_ID_REUSED'), 409, 'TASK_ID_REUSED'],
    [new PayoutServiceError('MANDATE_NOT_FOUND', 'x'), 404, 'NOT_FOUND'],
    [new PayoutServiceError('MANDATE_NOT_SERVED', 'x'), 409, 'MANDATE_REFUSED'],
    [new DatabaseUnavailableError('down'), 503, 'DB_UNAVAILABLE'],
  ] as const)('answers %s as %i %s', async (error, status, code) => {
    const h = harness(() => Promise.reject(error));
    const answer = await h.send(body(), { 'idempotency-key': `b-${randomUUID()}` });
    expect(answer.status).toBe(status);
    expect(errorOf(answer).code).toBe(code);
  });

  it('publishes the route in the OpenAPI document', () => {
    const document = buildOpenApi(harness().routes, { title: 'UJIRA', version: '1' });
    expect(document.paths['/v1/payouts/batch']?.['post']?.['operationId']).toBe(
      'createPayoutBatch',
    );
  });
});
