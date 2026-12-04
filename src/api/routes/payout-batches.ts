// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// POST /v1/payouts/batch: up to 100 payouts on one mandate under one
// Idempotency-Key, each still its own payout with its own task.
//
// The answer lists every payout in item order, each as GET /v1/payouts/{id}
// would show it, so a caller reads per item results from the statuses: an
// item the mandate refuses is blocked with the spec error, like a single
// payout. An item that cannot be paid at all refuses the whole batch before
// anything is written, and the error names every such item by its index.

import { z } from 'zod';

import { MAX_BATCH_ITEMS, PayoutConflictError } from '../../db/index.js';
import { taskId } from '../../ids.js';
import { PayoutBatchError, type PayoutBatchService } from '../../payouts/payout-batch.js';
import type { Authenticate } from '../authenticate.js';
import { ApiError, type ErrorDetail } from '../errors.js';
import type { IdempotencyStore } from '../idempotency.js';
import { defineIdempotentRoute, type Route } from '../route.js';
import {
  AUTH_ERRORS,
  amountOut,
  amountWire,
  lowerUuid,
  metadataSchema,
  payoutApiError,
  payoutDetailSchema,
  payoutWire,
  tokenAmountWireSchema,
} from './payouts.js';

export interface PayoutBatchRouteOptions {
  readonly service: PayoutBatchService;
  readonly authenticate: Authenticate;
  readonly idempotency: {
    readonly store: IdempotencyStore;
    readonly log: (line: string) => void;
  };
}

// As many as a single error envelope lists anywhere else.
const MAX_DETAILS = 20;

const batchItemBody = z
  .object({
    recipientId: lowerUuid,
    amount: tokenAmountWireSchema,
    taskId,
    metadata: metadataSchema.optional(),
  })
  .strict();

export const createPayoutBatchBody = z
  .object({
    mandateId: lowerUuid,
    items: z.array(batchItemBody).min(1).max(MAX_BATCH_ITEMS),
  })
  .strict();

const batchSchema = z
  .object({
    id: z.uuid(),
    mandateId: z.uuid(),
    itemCount: z.int(),
    // Every item's amount, blocked ones included.
    total: amountOut,
    // How many items the mandate refused, now.
    blocked: z.int(),
    createdAt: z.iso.datetime(),
  })
  .strict();

function itemDetails(error: PayoutBatchError): ErrorDetail[] {
  return error.problems.slice(0, MAX_DETAILS).map((problem) => ({
    path: `body.items.${String(problem.index)}.${problem.field}`,
    issue: problem.issue,
  }));
}

// Refusals as the one error envelope. Messages are fixed here, so nothing the
// caller sent is echoed back; details name items by index only.
export function payoutBatchApiError(error: unknown): unknown {
  if (error instanceof PayoutBatchError) {
    return error.code === 'TASKS_REUSED'
      ? new ApiError(
          'TASK_ID_REUSED',
          'Some tasks already have a payout on this mandate; nothing was written',
          { details: itemDetails(error), cause: error },
        )
      : new ApiError(
          'INVALID_REQUEST',
          'Some items of the batch cannot be paid; nothing was written',
          { details: itemDetails(error), cause: error },
        );
  }
  if (error instanceof PayoutConflictError) {
    if (error.code === 'IDEMPOTENCY_KEY_REUSED') {
      return new ApiError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different batch',
        { cause: error },
      );
    }
    // A single payout for one of the tasks landed while the batch was being
    // written, so the batch was rolled back whole.
    return new ApiError(
      'TASK_ID_REUSED',
      'A task of the batch already has a payout on this mandate; nothing was written',
      { cause: error },
    );
  }
  return payoutApiError(error);
}

export function payoutBatchRoutes(o: PayoutBatchRouteOptions): Route[] {
  const create = defineIdempotentRoute({
    method: 'post',
    path: '/v1/payouts/batch',
    operationId: 'createPayoutBatch',
    summary: 'Create a batch of payouts',
    description: `Up to ${String(MAX_BATCH_ITEMS)} payouts on one mandate, each with its own task, under one Idempotency-Key. Every item is checked before anything is written: an unknown recipient, an amount in another unit, a recipient with no wallet, a repeated task or a task the mandate already has refuses the whole batch, naming each item by its index. Each item is then quoted as a single payout is, and the batch is fitted against the mandate's budget, free balance and daily cap per recipient as a whole, in item order. An item the mandate refuses is written as blocked with the spec error in blockedBy and gets a receipt later. The batch and every payout are written in one transaction. The same Idempotency-Key and body answer the same batch and the same payouts again.`,
    tags: ['payouts'],
    body: createPayoutBatchBody,
    status: 202,
    response: z.object({ batch: batchSchema, payouts: z.array(payoutDetailSchema) }).strict(),
    responseDescription: 'The batch and its payouts in item order, accepted',
    errors: [
      ...AUTH_ERRORS,
      'NOT_FOUND',
      'TASK_ID_REUSED',
      'MANDATE_REFUSED',
      'IDEMPOTENCY_KEY_REUSED',
      'DB_UNAVAILABLE',
    ],
    idempotency: {
      store: o.idempotency.store,
      log: o.idempotency.log,
      authenticate: o.authenticate({ scope: 'payouts:write' }),
    },
    handler: async ({ body, idempotent }, c) => {
      const { batch, items } = await o.service
        .create(
          idempotent.caller,
          { mandateId: body.mandateId, items: body.items, idempotencyKey: idempotent.key },
          c.get('requestId'),
        )
        .catch((error: unknown) => {
          throw payoutBatchApiError(error);
        });
      return {
        batch: {
          id: batch.id,
          mandateId: batch.mandateId,
          itemCount: batch.itemCount,
          total: amountWire(batch.total, batch.network),
          blocked: items.filter((view) => view.payout.status === 'blocked').length,
          createdAt: batch.createdAt.toISOString(),
        },
        payouts: items.map((view) => payoutWire(view, view.receiptId)),
      };
    },
  });
  return [create];
}
