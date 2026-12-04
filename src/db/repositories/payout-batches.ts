// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Batches of payouts asked for in one request. A batch is written with every
// one of its payouts, their legs and their first jobs in the caller's one
// transaction, before anything is sent on chain, and the database refuses at
// commit a batch that does not hold exactly its items. Each item is written by
// payouts.create, the same code a single payout goes through, under a key
// derived from the batch, so the payouts keep every one of their own unique
// keys and a batch adds one more on top: its own key.
//
// A retry with the same key and request finds the batch it made; the same key
// for another request is refused with a typed error.

import { sql, type Kysely } from 'kysely';

import { sum, type TokenAmount } from '../../money/index.js';
import { amountParam, tokenFromRow } from '../money-mapper.js';
import type { Schema } from '../schema.js';
import type { PayoutJobQueue } from './payout-jobs.js';
import { viewsOf, type PayoutView } from './payout-views.js';
import { PayoutConflictError, payoutColumns, payouts, type NewPayout } from './payouts.js';
import { RepositoryInputError, bytesHex32, hex32Bytes } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

// The same form the column checks, so a caller gets a typed error.
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,255}$/;

/** The most payouts one batch may hold; the column check says the same. */
export const MAX_BATCH_ITEMS = 100;

export interface PayoutBatch {
  readonly id: string;
  readonly projectId: string;
  readonly mandateId: string;
  readonly idempotencyKey: string;
  // SHA-256 of the request, as 64 lowercase hex digits.
  readonly requestHash: string;
  readonly network: string;
  readonly itemCount: number;
  // Every item's amount added up, blocked items included.
  readonly total: TokenAmount;
  readonly createdAt: Date;
}

/** One payout of a batch: its key comes from the batch and its mandate is the batch's. */
export type NewBatchItem = Omit<NewPayout, 'idempotencyKey' | 'mandateId'>;

export interface NewPayoutBatch {
  readonly idempotencyKey: string;
  // SHA-256 of the request, as 64 lowercase hex digits.
  readonly requestHash: string;
  readonly mandateId: string;
  // In item order.
  readonly items: readonly NewBatchItem[];
}

export interface PayoutBatchView {
  readonly batch: PayoutBatch;
  // In item order.
  readonly items: readonly PayoutView[];
}

export interface CreatedPayoutBatch extends PayoutBatchView {
  // False when this was a retry and the batch already existed.
  readonly created: boolean;
}

/**
 * The key a batch's payout is written under. The batch id is the database's
 * own, so no caller can choose a key that lands on another batch's item.
 */
export function batchItemKey(batchId: string, index: number): string {
  return `batch:${batchId}:${String(index)}`;
}

const batchColumns = [
  'id',
  'project_id',
  'mandate_id',
  'idempotency_key',
  'request_hash',
  'network',
  'chain',
  'asset',
  'scale',
  'item_count',
  'total_amount',
  'created_at',
] as const;

function toBatch(row: {
  id: string;
  project_id: string;
  mandate_id: string;
  idempotency_key: string;
  request_hash: Buffer;
  network: string;
  chain: string;
  asset: string;
  scale: number;
  item_count: string;
  total_amount: string;
  created_at: Date;
}): PayoutBatch {
  return {
    id: row.id,
    projectId: row.project_id,
    mandateId: row.mandate_id,
    idempotencyKey: row.idempotency_key,
    requestHash: bytesHex32(row.request_hash),
    network: row.network,
    // At most 100, by the column check.
    itemCount: Number.parseInt(row.item_count, 10),
    total: tokenFromRow({
      asset: row.asset,
      chain: row.chain,
      scale: row.scale,
      amount: row.total_amount,
    }),
    createdAt: row.created_at,
  };
}

function checkedKey(key: string): string {
  if (!IDEMPOTENCY_KEY.test(key)) throw new RepositoryInputError('idempotencyKey');
  return key;
}

// The batch's payouts as views, in item order.
async function itemsOf(db: Tx, batchId: string): Promise<PayoutView[]> {
  const links = await db
    .selectFrom('ujira.payout_batch_items')
    .select(['item_index', 'payout_id'])
    .where('batch_id', '=', batchId)
    .orderBy('item_index')
    .execute();
  if (links.length === 0) return [];
  const rows = await db
    .selectFrom('ujira.payouts')
    .select(payoutColumns)
    .where(
      'id',
      'in',
      links.map((link) => link.payout_id),
    )
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return viewsOf(
    db,
    links.map((link) => {
      const row = byId.get(link.payout_id);
      // The item's foreign key holds the payout in the same tenant.
      if (row === undefined) throw new Error('a batch names a payout this transaction cannot see');
      return row;
    }),
  );
}

async function findByKey(db: Tx, idempotencyKey: string): Promise<PayoutBatchView | undefined> {
  const row = await db
    .selectFrom('ujira.payout_batches')
    .select(batchColumns)
    .where('idempotency_key', '=', checkedKey(idempotencyKey))
    .executeTakeFirst();
  if (row === undefined) return undefined;
  return { batch: toBatch(row), items: await itemsOf(db, row.id) };
}

export const payoutBatches = {
  // A mandate outside the transaction's project reads as no network, 23502.
  // An item the payouts repository refuses refuses the whole batch, and since
  // it is one transaction the caller rolls it all back.
  create: async (
    db: Tx,
    input: NewPayoutBatch,
    jobs: PayoutJobQueue,
  ): Promise<CreatedPayoutBatch> => {
    const key = checkedKey(input.idempotencyKey);
    const hash = hex32Bytes(input.requestHash, 'requestHash');
    if (input.items.length < 1 || input.items.length > MAX_BATCH_ITEMS) {
      throw new RepositoryInputError('items');
    }
    // The money module refuses items in different units.
    const total = sum(input.items.map((item) => item.amount));

    const row = await db
      .insertInto('ujira.payout_batches')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        idempotency_key: key,
        request_hash: hash,
        mandate_id: input.mandateId,
        // Read under the same policies, so another project's mandate reads as
        // nothing and the not null check refuses the row.
        network: sql<string>`(select m.network from ujira.mandates as m where m.id = ${input.mandateId}::uuid)`,
        chain: total.chain,
        asset: total.asset,
        scale: total.scale,
        item_count: input.items.length,
        total_amount: amountParam(total),
      })
      .onConflict((conflict) =>
        conflict.columns(['principal_id', 'project_id', 'idempotency_key']).doNothing(),
      )
      .returning(batchColumns)
      .executeTakeFirst();
    if (row === undefined) {
      const existing = await findByKey(db, key);
      // The conflict was on the key, so the batch is there to be read.
      if (existing === undefined) throw new Error('a batch key conflicted but no batch was found');
      if (existing.batch.requestHash !== input.requestHash) {
        throw new PayoutConflictError('IDEMPOTENCY_KEY_REUSED');
      }
      return { created: false, ...existing };
    }

    const payoutIds: string[] = [];
    for (const [index, item] of input.items.entries()) {
      const made = await payouts.create(
        db,
        { ...item, mandateId: input.mandateId, idempotencyKey: batchItemKey(row.id, index) },
        jobs,
      );
      // The key names a batch made in this transaction, so nothing could hold it.
      if (!made.created) throw new Error('a new batch found a payout under its own item key');
      payoutIds.push(made.payout.id);
    }
    await db
      .insertInto('ujira.payout_batch_items')
      .values(
        payoutIds.map((payoutId, index) => ({
          principal_id: CURRENT_PRINCIPAL,
          project_id: CURRENT_PROJECT,
          batch_id: row.id,
          item_index: index,
          payout_id: payoutId,
        })),
      )
      .execute();
    return { created: true, batch: toBatch(row), items: await itemsOf(db, row.id) };
  },

  // The batch a key made, with its payouts as they now are.
  findByKey,

  // Which of these tasks already have a payout on the mandate, so a batch can
  // name every one of them before it writes anything.
  takenTasks: async (db: Tx, mandateId: string, taskIds: readonly string[]): Promise<string[]> => {
    if (taskIds.length === 0) return [];
    if (taskIds.length > MAX_BATCH_ITEMS) throw new RepositoryInputError('taskIds');
    const rows = await db
      .selectFrom('ujira.payouts')
      .select('task_id')
      .where('mandate_id', '=', mandateId)
      .where('task_id', 'in', [...taskIds])
      .execute();
    return rows.map((row) => row.task_id);
  },
};

// For the cross-tenant matrix, which requires a case for each method here.
export const payoutBatchRepositories = { payoutBatches } as const;
