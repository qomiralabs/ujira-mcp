// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Many payouts on one mandate, asked for in one request. Each item is checked
// and written exactly as a payout asked for alone: the same resolution, the
// same recipient and wallet checks, the same simulation on the mandate, the
// same row. A batch adds three things on top.
//
// Every item is read and checked against the database before anything else,
// and one item that cannot be paid at all, such as an unknown recipient or a
// task the mandate already has, refuses the whole batch before any chain call
// or write, naming every such item. A refusal by the mandate is not that: the
// item is written blocked with the spec error, as a single payout would be.
//
// Each item's simulation sees the mandate as it is, not as the items before
// it will leave it, so the batch is also fitted against the mandate's limits
// as a whole, in item order, the way the contract will take the requests one
// after another. An item that would pass the budget, the free balance or a
// recipient's daily cap once the items before it are counted is written
// blocked with the error the contract would give. The contract remains the
// authority; this only stops the batch asking for what it cannot get.
//
// Retries are safe at three levels: the HTTP layer replays the answer for the
// same Idempotency-Key, the batch is unique on that key, and every payout in
// it keeps its own unique key, task and on chain id.

import { createHash } from 'node:crypto';

import { callOptions } from '../chain/adapter.js';
import {
  MAX_BATCH_ITEMS,
  PayoutConflictError,
  type CreatedPayoutBatch,
  type Mandate,
  type NewPayoutBatch,
  type PayoutBatchView,
  type PayoutMethod,
  type ProjectContext,
  type Recipient,
} from '../db/index.js';
import { budgetLeftOf } from '../engine/quote.js';
import { computeFee, type FeeTerms } from './fees.js';
import { logLine, type Log } from '../log.js';
import {
  blockedByOf,
  isChainUnavailable,
  payoutChecks,
  payoutRequestHash,
  payoutRow,
  PayoutServiceError,
  resolveTarget,
  type MandateView,
  type PayoutCheckOptions,
  type PayoutStore,
  type ResolvedPayout,
  type WireAmount,
} from './payout-service.js';

export interface BatchItemInput {
  readonly recipientId: string;
  readonly amount: WireAmount;
  readonly taskId: string;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
}

export interface CreateBatchInput {
  readonly mandateId: string;
  // In the order the caller wants them requested.
  readonly items: readonly BatchItemInput[];
  readonly idempotencyKey: string;
}

export type BatchItemIssue =
  'not_found' | 'mismatch' | 'too_big' | 'recipient_has_no_method' | 'duplicate' | 'reused';

/** Where one item went wrong: its index, the field within it, and how. */
export interface BatchItemProblem {
  readonly index: number;
  // Such as recipientId or amount.asset.
  readonly field: string;
  readonly issue: BatchItemIssue;
}

export type PayoutBatchErrorCode =
  // Items that cannot be paid at all: unknown, malformed or repeated.
  | 'ITEMS_INVALID'
  // Tasks the mandate already has a payout for, under another key.
  | 'TASKS_REUSED';

/** A batch refused before anything was written, naming every item at fault. */
export class PayoutBatchError extends Error {
  override readonly name = 'PayoutBatchError';

  constructor(
    readonly code: PayoutBatchErrorCode,
    readonly problems: readonly BatchItemProblem[],
  ) {
    super(
      code === 'ITEMS_INVALID'
        ? 'some items of the batch cannot be paid'
        : 'some tasks of the batch already have a payout on this mandate',
    );
  }
}

/** What the database holds for a batch's mandate and recipients. */
export interface BatchTargets {
  readonly mandate: Mandate | undefined;
  // By recipient id. A recipient of another mandate, or of no one, is absent.
  readonly recipients: ReadonlyMap<
    string,
    { readonly recipient: Recipient; readonly method: PayoutMethod | null }
  >;
  // The project's terms in force for the mandate's token; none means no fee.
  readonly feeTerms?: FeeTerms | null;
}

/** The database side, one short tenant transaction per call. */
export interface PayoutBatchStore {
  targets(
    context: ProjectContext,
    mandateId: string,
    recipientIds: readonly string[],
  ): Promise<BatchTargets>;
  takenTasks(
    context: ProjectContext,
    mandateId: string,
    taskIds: readonly string[],
  ): Promise<readonly string[]>;
  recordCheck: PayoutStore['recordCheck'];
  find(context: ProjectContext, idempotencyKey: string): Promise<PayoutBatchView | undefined>;
  // Writes the batch, every payout, their legs and first jobs together, or
  // finds the retry.
  create(context: ProjectContext, input: NewPayoutBatch): Promise<CreatedPayoutBatch>;
}

export interface PayoutBatchServiceOptions extends PayoutCheckOptions {
  readonly store: PayoutBatchStore;
  // How many items are checked on the chain at once.
  readonly chainConcurrency?: number;
  readonly log?: Log;
}

export interface PayoutBatchService {
  create(
    context: ProjectContext,
    input: CreateBatchInput,
    correlationId: string,
  ): Promise<CreatedPayoutBatch>;
}

const DEFAULT_CHAIN_CONCURRENCY = 8;

/** The spec errors the contract gives when a request does not fit what is left. */
export const BATCH_LIMIT_BLOCKS = {
  budget: 'BUDGET_EXCEEDED',
  dailyCap: 'DAILY_CAP_EXCEEDED',
  funds: 'INSUFFICIENT_FUNDS',
} as const;

/**
 * The fingerprint a batch row keeps, so the same key sent with another batch
 * is told apart from a retry. Each item counts as the payout it becomes, in
 * order, since the order is the order of the requests.
 */
export function batchRequestHash(input: Omit<CreateBatchInput, 'idempotencyKey'>): string {
  const canonical = JSON.stringify([
    'ujira/payout-batch/v1',
    input.mandateId.toLowerCase(),
    input.items.map((item) => payoutRequestHash({ ...item, mandateId: input.mandateId })),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** One item as the fit sees it. */
export interface BatchCharge {
  readonly recipientId: string;
  // What the request takes from the mandate: the amount and its fee.
  readonly charge: bigint;
  // Already refused by its own checks; such an item takes nothing.
  readonly blockedBy: string | undefined;
}

/**
 * Takes the items in order against what the mandate has left, as the contract
 * would take their requests one after another, and says which of them it
 * would refuse and why, in the contract's own order of checks. The daily cap
 * counts only this batch's items: what each recipient was paid earlier today
 * is not on the view, and each item's own simulation has already counted it.
 */
export function fitBatch(view: MandateView, items: readonly BatchCharge[]): (string | undefined)[] {
  const { limits } = view.config;
  let budgetLeft = budgetLeftOf(limits, view.state);
  let free = view.state.free;
  const daily = new Map<string, bigint>();
  return items.map((item) => {
    if (item.blockedBy !== undefined) return item.blockedBy;
    const recipientTotal = (daily.get(item.recipientId) ?? 0n) + item.charge;
    if (item.charge > budgetLeft) return BATCH_LIMIT_BLOCKS.budget;
    if (recipientTotal > limits.perRecipientDailyCap) return BATCH_LIMIT_BLOCKS.dailyCap;
    if (item.charge > free) return BATCH_LIMIT_BLOCKS.funds;
    budgetLeft -= item.charge;
    free -= item.charge;
    daily.set(item.recipientId, recipientTotal);
    return undefined;
  });
}

// Runs `work` over the items with at most `limit` running at once, keeping
// the results in item order. The lanes share one iterator, so each item is
// taken exactly once.
async function inLanes<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const queue = items.entries();
  const lanes = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    for (const [index, item] of queue) results[index] = await work(item, index);
  });
  await Promise.all(lanes);
  return results;
}

interface Payable {
  readonly item: BatchItemInput;
  readonly r: ResolvedPayout;
  readonly method: PayoutMethod;
}

function byIndex(a: BatchItemProblem, b: BatchItemProblem): number {
  return a.index - b.index;
}

export function createPayoutBatchService(o: PayoutBatchServiceOptions): PayoutBatchService {
  const log = o.log ?? (() => undefined);
  const checks = payoutChecks(o);
  const lanes = o.chainConcurrency ?? DEFAULT_CHAIN_CONCURRENCY;

  // Every item resolved against the database, or every problem found.
  async function payable(
    context: ProjectContext,
    input: CreateBatchInput,
  ): Promise<{ readonly mandate: Mandate; readonly items: readonly Payable[] }> {
    const problems: BatchItemProblem[] = [];
    const firstOfTask = new Set<string>();
    input.items.forEach((item, index) => {
      if (firstOfTask.has(item.taskId))
        problems.push({ index, field: 'taskId', issue: 'duplicate' });
      firstOfTask.add(item.taskId);
    });

    const recipientIds = [...new Set(input.items.map((item) => item.recipientId))];
    const targets = await o.store.targets(context, input.mandateId, recipientIds);
    const mandate = targets.mandate;
    if (mandate === undefined) {
      throw new PayoutServiceError('MANDATE_NOT_FOUND', 'no such mandate in this project');
    }
    // The whole batch is on one mandate, so this is one answer for all of it.
    if (mandate.network !== o.chain.network) {
      throw new PayoutServiceError(
        'MANDATE_NOT_SERVED',
        'the mandate is on a network not served here',
      );
    }

    const items: Payable[] = [];
    input.items.forEach((item, index) => {
      const found = targets.recipients.get(item.recipientId);
      try {
        const r = resolveTarget(
          {
            mandate,
            recipient: found?.recipient,
            method: found?.method ?? null,
            feeTerms: targets.feeTerms ?? null,
          },
          item.amount,
          o.chain.network,
        );
        if (r.method === null) {
          problems.push({ index, field: 'recipientId', issue: 'recipient_has_no_method' });
        } else {
          items.push({ item, r, method: r.method });
        }
      } catch (error) {
        if (!(error instanceof PayoutServiceError)) throw error;
        if (error.code === 'RECIPIENT_NOT_FOUND') {
          problems.push({ index, field: 'recipientId', issue: 'not_found' });
        } else if (error.code === 'AMOUNT_MISMATCH') {
          const field = error.field ?? 'amount';
          problems.push({
            index,
            field: `amount.${field}`,
            issue: field === 'amount' ? 'too_big' : 'mismatch',
          });
        } else {
          throw error;
        }
      }
    });
    if (problems.length > 0) throw new PayoutBatchError('ITEMS_INVALID', problems.sort(byIndex));

    const taken = new Set(
      await o.store.takenTasks(
        context,
        mandate.id,
        input.items.map((item) => item.taskId),
      ),
    );
    if (taken.size > 0) {
      throw new PayoutBatchError(
        'TASKS_REUSED',
        input.items.flatMap((item, index) =>
          taken.has(item.taskId) ? [{ index, field: 'taskId', issue: 'reused' as const }] : [],
        ),
      );
    }
    return { mandate, items };
  }

  return {
    async create(context, input, correlationId) {
      if (input.items.length < 1 || input.items.length > MAX_BATCH_ITEMS) {
        throw new PayoutBatchError('ITEMS_INVALID', []);
      }
      const requestHash = batchRequestHash(input);
      // A retry is answered from what was written, without asking the chain
      // again: the batch was settled when it was first written.
      const replay = async (): Promise<CreatedPayoutBatch | undefined> => {
        const earlier = await o.store.find(context, input.idempotencyKey);
        if (earlier === undefined) return undefined;
        if (earlier.batch.requestHash !== requestHash) {
          throw new PayoutConflictError('IDEMPOTENCY_KEY_REUSED');
        }
        log(
          logLine('payout_batch_create_retried', {
            requestId: correlationId,
            batchId: earlier.batch.id,
            principalId: context.principalId,
            projectId: context.projectId,
          }),
        );
        return { created: false, ...earlier };
      };
      const earlier = await replay();
      if (earlier !== undefined) return earlier;

      let resolved: Awaited<ReturnType<typeof payable>>;
      try {
        resolved = await payable(context, input);
      } catch (error) {
        // The same batch may have been written since it was looked for, by a
        // retry that ran at the same time; its tasks are then this batch's own.
        if (error instanceof PayoutBatchError && error.code === 'TASKS_REUSED') {
          const raced = await replay();
          if (raced !== undefined) return raced;
        }
        throw error;
      }
      const { mandate, items } = resolved;

      // One read of the mandate serves every item's check and the fit.
      let view: Promise<MandateView> | undefined;
      const readMandate = (): Promise<MandateView> =>
        (view ??= o.chain.readMandate(
          mandate.contractAddress,
          callOptions(correlationId, o.chainTimeoutMs),
        ));
      const outcomes = await inLanes(items, lanes, ({ item, r }) =>
        checks.assess(context, r, item.taskId, correlationId, readMandate),
      );
      const unanswered = outcomes.filter((outcome) => outcome.kind === 'unknown').length;
      const refused = outcomes.map(blockedByOf);
      let blockedBy = refused;
      if (refused.some((reason) => reason === undefined)) {
        try {
          const fitted = await readMandate();
          blockedBy = fitBatch(
            fitted,
            items.map(({ item, r }, index) => ({
              recipientId: item.recipientId,
              // The mandate counts the fee against its limits too.
              charge: r.amount.amount + (outcomes[index]?.fee.amount.amount ?? 0n),
              blockedBy: refused[index],
            })),
          );
        } catch (error) {
          if (!isChainUnavailable(error)) throw error;
          // The contract still checks every request as the worker sends it.
          log(logLine('payout_batch_limits_unchecked', { requestId: correlationId }));
        }
      }
      if (unanswered > 0) {
        log(
          logLine('payout_batch_chain_unavailable', {
            requestId: correlationId,
            items: unanswered,
          }),
        );
      }

      const created = await o.store.create(context, {
        idempotencyKey: input.idempotencyKey,
        requestHash,
        mandateId: mandate.id,
        items: items.map(({ item, r, method }, index) =>
          payoutRow(
            { ...item, mandateId: input.mandateId },
            r,
            method,
            blockedBy[index],
            // Every item was assessed; the terms alone stand in only for the type.
            outcomes[index]?.fee ?? computeFee(r.amount, r.feeTerms, null),
          ),
        ),
      });
      log(
        logLine(created.created ? 'payout_batch_created' : 'payout_batch_create_retried', {
          requestId: correlationId,
          batchId: created.batch.id,
          principalId: context.principalId,
          projectId: context.projectId,
          items: created.items.length,
          blocked: created.items.filter((view) => view.payout.status === 'blocked').length,
        }),
      );
      return created;
    },
  };
}
