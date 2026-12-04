// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Batches against a real database, as the app writes them. A batch and its
// payouts are one transaction: every payout or none, under keys derived from
// the batch, and the database itself refuses at commit a batch that does not
// hold exactly its items, whoever wrote the rows.

import { type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { MoneyError } from '../../money/index.js';
import type { Database } from '../database.js';
import type { Schema } from '../schema.js';
import { testHex32 } from '../testing/accounts.js';
import { insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import {
  newBatch,
  newBatchItem,
  newPayout,
  payoutWorld,
  recordingJobs,
  usdc,
  type PayoutWorld,
} from '../testing/payout-fixture.js';
import { MAX_BATCH_ITEMS, batchItemKey, payoutBatches } from './payout-batches.js';
import { unwiredJobQueue } from './payout-jobs.js';
import { PayoutConflictError, payouts } from './payouts.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let second: Database;
let world: PayoutWorld;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

const asApp = async <T>(work: (tx: Tx) => Promise<T>, on: Database = db): Promise<T> =>
  on.tenant(world.context).transaction(work);

async function rowsOf(table: string): Promise<number> {
  const counted = await admin.query<{ count: string }>(
    `select count(*)::text as count from ${table} where principal_id = $1 and project_id = $2`,
    [world.context.principalId, world.context.projectId],
  );
  return Number.parseInt(counted.rows[0]?.count ?? '0', 10);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 3);
  second = databaseAsServiceRoles(roleUrls, database, 3);
});

beforeEach(async () => {
  world = await payoutWorld(db, await insertTenant(admin, 'Acme'));
});

afterAll(async () => {
  await db.close();
  await second.close();
  await admin.end();
  await database.drop();
});

describe('creating a batch', () => {
  it('writes the batch and every payout with its leg and job, in item order, under derived keys', async () => {
    const jobs = recordingJobs();
    const input = newBatch(world, 3, {
      items: [
        newBatchItem(world, {
          amount: usdc(10n),
          legs: [{ payoutMethodId: world.methodId, amount: usdc(10n) }],
        }),
        newBatchItem(world),
        newBatchItem(world, {
          recipientId: world.otherRecipientId,
          amount: usdc(5n),
          legs: [{ payoutMethodId: world.otherMethodId, amount: usdc(5n) }],
        }),
      ],
    });
    const created = await asApp(async (tx) => payoutBatches.create(tx, input, jobs));
    expect(created.created).toBe(true);
    expect(created.batch).toEqual({
      id: expect.any(String) as string,
      projectId: world.context.projectId,
      mandateId: world.mandateId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      network: 'stellar:testnet',
      itemCount: 3,
      total: usdc(25_000_015n),
      createdAt: expect.any(Date) as Date,
    });
    expect(created.items.map((item) => item.payout.taskId)).toEqual(
      input.items.map((item) => item.taskId),
    );
    expect(created.items.map((item) => item.payout.idempotencyKey)).toEqual([
      batchItemKey(created.batch.id, 0),
      batchItemKey(created.batch.id, 1),
      batchItemKey(created.batch.id, 2),
    ]);
    expect(created.items.map((item) => item.recipient.label)).toEqual(['Ada', 'Ada', 'Grace']);
    expect(created.items.every((item) => item.legs.length === 1)).toBe(true);
    expect(created.items.every((item) => item.principalId === world.context.principalId)).toBe(
      true,
    );
    expect(jobs.jobs.map((job) => job.payload.payoutId)).toEqual(
      created.items.map((item) => item.payout.id),
    );
    const found = await asApp(async (tx) => payoutBatches.findByKey(tx, input.idempotencyKey));
    expect(found).toEqual({ batch: created.batch, items: created.items });
  });

  it('answers a retry with the batch it made, and writes and queues nothing more', async () => {
    const input = newBatch(world, 2);
    const first = await asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue));
    const jobs = recordingJobs();
    const again = await asApp(async (tx) => payoutBatches.create(tx, input, jobs));
    expect(again).toEqual({ ...first, created: false });
    expect(jobs.jobs).toEqual([]);
    expect(await rowsOf('ujira.payout_batches')).toBe(1);
    expect(await rowsOf('ujira.payouts')).toBe(2);
  });

  it('refuses the same key for another request, and writes nothing', async () => {
    const input = newBatch(world, 2);
    await asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue));
    const other = newBatch(world, 2, { idempotencyKey: input.idempotencyKey });
    await expect(
      asApp(async (tx) => payoutBatches.create(tx, other, unwiredJobQueue)),
    ).rejects.toEqual(new PayoutConflictError('IDEMPOTENCY_KEY_REUSED'));
    expect(await rowsOf('ujira.payouts')).toBe(2);
  });

  it('writes none of the batch when one item reuses a task the mandate already has', async () => {
    const taken = newPayout(world);
    await asApp(async (tx) => payouts.create(tx, taken, unwiredJobQueue));
    const input = newBatch(world, 2, {
      items: [newBatchItem(world), newBatchItem(world, { taskId: taken.taskId })],
    });
    await expect(
      asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue)),
    ).rejects.toEqual(new PayoutConflictError('TASK_ID_REUSED'));
    expect(await rowsOf('ujira.payout_batches')).toBe(0);
    expect(await rowsOf('ujira.payouts')).toBe(1);
  });

  it('writes none of the batch when the last job cannot be queued', async () => {
    let queued = 0;
    const failing = {
      enqueue: () => {
        queued += 1;
        return queued === 3 ? Promise.reject(new Error('queue down')) : Promise.resolve();
      },
    };
    await expect(
      asApp(async (tx) => payoutBatches.create(tx, newBatch(world, 3), failing)),
    ).rejects.toThrow('queue down');
    expect(await rowsOf('ujira.payout_batches')).toBe(0);
    expect(await rowsOf('ujira.payouts')).toBe(0);
    expect(await rowsOf('ujira.payout_legs')).toBe(0);
  });

  it('writes an item the quote refused as blocked, with its receipt queued', async () => {
    const jobs = recordingJobs();
    const input = newBatch(world, 2, {
      items: [newBatchItem(world), newBatchItem(world, { blockedBy: 'BUDGET_EXCEEDED' })],
    });
    const created = await asApp(async (tx) => payoutBatches.create(tx, input, jobs));
    expect(created.items.map((item) => [item.payout.status, item.payout.blockedBy])).toEqual([
      ['queued', null],
      ['blocked', 'BUDGET_EXCEEDED'],
    ]);
    expect(jobs.jobs.map((job) => job.task)).toEqual(['payout.advance', 'receipt.issue']);
  });

  it('gives two identical batches sent at once, on two pools, one batch', async () => {
    const input = newBatch(world, 5);
    const answers = await Promise.all([
      asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue), db),
      asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue), second),
    ]);
    expect(new Set(answers.map((answer) => answer.batch.id)).size).toBe(1);
    expect(answers.map((answer) => answer.created).sort()).toEqual([false, true]);
    expect(answers[0].items.map((item) => item.payout.id)).toEqual(
      answers[1].items.map((item) => item.payout.id),
    );
    expect(await rowsOf('ujira.payouts')).toBe(5);
  });

  it('refuses no items, too many, a bad key and money in two units, before any row', async () => {
    const create = (input: Parameters<typeof payoutBatches.create>[1]) =>
      asApp(async (tx) => payoutBatches.create(tx, input, unwiredJobQueue));
    await expect(create(newBatch(world, 0))).rejects.toEqual(new RepositoryInputError('items'));
    await expect(create(newBatch(world, MAX_BATCH_ITEMS + 1))).rejects.toEqual(
      new RepositoryInputError('items'),
    );
    await expect(create(newBatch(world, 1, { idempotencyKey: 'no spaces' }))).rejects.toEqual(
      new RepositoryInputError('idempotencyKey'),
    );
    // Money of another scale than its token is no amount the batch can add up.
    const odd = { ...usdc(5n), scale: 6 };
    await expect(
      create(
        newBatch(world, 2, {
          items: [
            newBatchItem(world),
            newBatchItem(world, {
              amount: odd,
              legs: [{ payoutMethodId: world.methodId, amount: odd }],
            }),
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(MoneyError);
    expect(await rowsOf('ujira.payout_batches')).toBe(0);
  });

  it('writes a batch of the most items one may hold', async () => {
    const created = await asApp(async (tx) =>
      payoutBatches.create(tx, newBatch(world, MAX_BATCH_ITEMS), unwiredJobQueue),
    );
    expect(created.items).toHaveLength(MAX_BATCH_ITEMS);
    expect(await rowsOf('ujira.payout_batch_items')).toBe(MAX_BATCH_ITEMS);
  });
});

describe('the database keeps a batch whole', () => {
  // Rows written straight past the repository, as the app role may.
  const rawBatch =
    (itemCount: number, total: string, key = `raw-${testHex32().slice(0, 16)}`) =>
    async (tx: Tx) =>
      tx
        .insertInto('ujira.payout_batches')
        .values({
          principal_id: world.context.principalId,
          project_id: world.context.projectId,
          idempotency_key: key,
          request_hash: Buffer.alloc(32, 1),
          mandate_id: world.mandateId,
          network: 'stellar:testnet',
          chain: 'stellar',
          asset: 'USDC',
          scale: 7,
          item_count: itemCount,
          total_amount: total,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
  const rawItem = (batchId: string, index: number, payoutId: string) => async (tx: Tx) =>
    tx
      .insertInto('ujira.payout_batch_items')
      .values({
        principal_id: world.context.principalId,
        project_id: world.context.projectId,
        batch_id: batchId,
        item_index: index,
        payout_id: payoutId,
      })
      .execute();
  const payout = async (tx: Tx, mandateWorld: PayoutWorld = world) =>
    (await payouts.create(tx, newPayout(mandateWorld), unwiredJobQueue)).payout.id;

  it('refuses at commit a batch missing an item, or paying another total', async () => {
    const short = asApp(async (tx) => {
      const batch = await rawBatch(2, '25000000')(tx);
      await rawItem(batch.id, 0, await payout(tx))(tx);
    });
    expect(await codeOf(short)).toBe('UJ015');
    const wrongTotal = asApp(async (tx) => {
      const batch = await rawBatch(1, '1')(tx);
      await rawItem(batch.id, 0, await payout(tx))(tx);
    });
    expect(await codeOf(wrongTotal)).toBe('UJ015');
    const holes = asApp(async (tx) => {
      const batch = await rawBatch(2, '50000000')(tx);
      await rawItem(batch.id, 0, await payout(tx))(tx);
      await rawItem(batch.id, 5, await payout(tx))(tx);
    });
    expect(await codeOf(holes)).toBe('UJ015');
    expect(await rowsOf('ujira.payout_batches')).toBe(0);
  });

  it('refuses at commit an item paying on another mandate than its batch', async () => {
    const elsewhere = await payoutWorld(db, world.context);
    const mixed = asApp(async (tx) => {
      const batch = await rawBatch(1, '25000000')(tx);
      await rawItem(batch.id, 0, await payout(tx, elsewhere))(tx);
    });
    expect(await codeOf(mixed)).toBe('UJ015');
  });

  it('refuses an item added to a batch that is already whole', async () => {
    const made = await asApp(async (tx) =>
      payoutBatches.create(tx, newBatch(world, 1), unwiredJobQueue),
    );
    const late = asApp(async (tx) => rawItem(made.batch.id, 1, await payout(tx))(tx));
    expect(await codeOf(late)).toBe('UJ015');
  });

  it('never lets the app change or remove a batch or an item, nor the owner either', async () => {
    const made = await asApp(async (tx) =>
      payoutBatches.create(tx, newBatch(world, 1), unwiredJobQueue),
    );
    const update = asApp(async (tx) =>
      tx
        .updateTable('ujira.payout_batches')
        .set({ item_count: 2 })
        .where('id', '=', made.batch.id)
        .execute(),
    );
    expect(await codeOf(update)).toBe('42501');
    const removed = asApp(async (tx) =>
      tx.deleteFrom('ujira.payout_batch_items').where('batch_id', '=', made.batch.id).execute(),
    );
    expect(await codeOf(removed)).toBe('42501');
    expect(
      await codeOf(admin.query('delete from ujira.payout_batches where id = $1', [made.batch.id])),
    ).toBe('UJ002');
    expect(
      await codeOf(
        admin.query('delete from ujira.payout_batch_items where batch_id = $1', [made.batch.id]),
      ),
    ).toBe('UJ002');
  });
});

describe('finding tasks a batch would reuse', () => {
  it('names only the tasks the mandate already holds', async () => {
    const taken = newPayout(world);
    await asApp(async (tx) => payouts.create(tx, taken, unwiredJobQueue));
    expect(
      await asApp(async (tx) =>
        payoutBatches.takenTasks(tx, world.mandateId, [taken.taskId, 'never-asked']),
      ),
    ).toEqual([taken.taskId]);
    expect(await asApp(async (tx) => payoutBatches.takenTasks(tx, world.mandateId, []))).toEqual(
      [],
    );
    await expect(
      asApp(async (tx) =>
        payoutBatches.takenTasks(
          tx,
          world.mandateId,
          Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => `t-${String(i)}`),
        ),
      ),
    ).rejects.toEqual(new RepositoryInputError('taskIds'));
  });
});
