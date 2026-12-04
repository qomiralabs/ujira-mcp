// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every method of the payout, leg and receipt repositories, run as tenant A
// against tenant B's rows and against A's own second project. Two principals
// with two projects each; each project has a mandate, a recipient, a payout
// still moving and a finished payout with its receipt. The matrix fails when
// a method is added without a case.

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import {
  TESTNET,
  newBatch,
  newBatchItem,
  newPayout,
  payoutWorld,
  usdc,
  type PayoutWorld,
} from '../testing/payout-fixture.js';
import { feeTerms } from '../repositories/fee-terms.js';
import { payoutBatches } from '../repositories/payout-batches.js';
import { unwiredJobQueue } from '../repositories/payout-jobs.js';
import { payoutStats, type PayoutPeriodStats } from '../repositories/payout-stats.js';
import { payoutViews } from '../repositories/payout-views.js';
import { payoutLegs, payouts } from '../repositories/payouts.js';
import { receiptSeals } from '../repositories/receipt-seals.js';
import { receipts } from '../repositories/receipts.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

interface Rows {
  readonly context: ProjectContext;
  readonly world: PayoutWorld;
  readonly payoutId: string;
  readonly taskId: string;
  readonly legId: string;
  readonly finishedPayoutId: string;
  readonly receiptId: string;
  // The receipt is sealed and its seal is in no batch; the batch is the
  // project's own, waiting to be published.
  readonly batchId: string;
  // In pending_approval, for the approvals queue.
  readonly waitingPayoutId: string;
  // A batch under SHARED_BATCH_KEY, which every project uses.
  readonly payoutBatchId: string;
  readonly batchTaskId: string;
  // Zero fee terms, as testnet takes no fee, and a payout charged under them.
  readonly termsId: string;
  readonly feePayoutId: string;
}

const SEAL_FORMAT = 'ujira.receipt.v1';
const SIGNATURE = Buffer.alloc(64, 9).toString('base64');
const SHARED_BATCH_KEY = 'shared-batch-key';
const SHARED_BATCH_HASH = testHex32();

interface Tenant {
  readonly first: Rows;
  readonly second: Rows;
}

const REPOSITORIES = CROSS_TENANT_SUITES.payouts;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: Tenant;
let b: Tenant;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function columnOf(table: string, column: string, id: string): Promise<unknown> {
  const result = await admin.query<{ value: unknown }>(
    `select ${column} as value from ${table} where id = $1`,
    [id],
  );
  return result.rows[0]?.value;
}

async function ownerOf(table: string, id: string): Promise<ProjectContext | undefined> {
  const result = await admin.query<{ principal_id: string; project_id: string }>(
    `select principal_id, project_id from ${table} where id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : { principalId: row.principal_id, projectId: row.project_id };
}

async function rows(context: ProjectContext): Promise<Rows> {
  const world = await payoutWorld(db, context);
  const moving = newPayout(world);
  const created = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, moving, unwiredJobQueue));
  const leg = created.legs[0];
  if (leg === undefined) throw new Error('no leg written');
  const finished = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const receipt = await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    await payouts.transition(tx, finished.payout.id, { from: 'queued', to: 'failed' });
    const issued = await receipts.issue(tx, finished.payout.id, null);
    await receiptSeals.seal(tx, {
      receiptId: issued.receipt.id,
      documentSha256: testHex32(),
      documentFormat: SEAL_FORMAT,
      signer: null,
      signature: null,
    });
    return issued;
  });
  // A batch with no seal in it yet, planted past the policies, so each
  // project has one waiting to be published while its seal waits for a batch.
  const batch = await admin.query<{ id: string }>(
    `insert into ujira.receipt_seal_batches
       (principal_id, project_id, root, leaf_count, signer, signature)
     values ($1, $2, $3, 1, 'GSIGNER', $4) returning id`,
    [context.principalId, context.projectId, Buffer.alloc(32, 4), Buffer.alloc(64, 5)],
  );
  const batchId = batch.rows[0]?.id;
  if (batchId === undefined) throw new Error('no batch written');
  const waiting = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    await payouts.transition(tx, waiting.payout.id, { from: 'queued', to: 'submitting' });
    await payouts.transition(tx, waiting.payout.id, {
      from: 'submitting',
      to: 'pending_approval',
      requestTxHash: testHex32(),
    });
  });
  const payoutBatch = await db
    .tenant(context)
    .transaction(async (tx) =>
      payoutBatches.create(
        tx,
        newBatch(world, 1, { idempotencyKey: SHARED_BATCH_KEY, requestHash: SHARED_BATCH_HASH }),
        unwiredJobQueue,
      ),
    );
  const batchTask = payoutBatch.items[0]?.payout.taskId;
  if (batchTask === undefined) throw new Error('no batch item written');
  const terms = await db.tenant(context).transaction(async (tx) =>
    feeTerms.record(tx, {
      network: TESTNET,
      rateBps: 0,
      minimum: usdc(0n),
      maximum: null,
    }),
  );
  const charged = await db.tenant(context).transaction(async (tx) =>
    payouts.create(
      tx,
      newPayout(world, {
        fee: usdc(0n),
        feeLeg: { termsId: terms.id, amount: usdc(0n), bound: 'rate', mandateMaxFeeBps: 100 },
      }),
      unwiredJobQueue,
    ),
  );
  return {
    context,
    world,
    payoutId: created.payout.id,
    taskId: moving.taskId,
    legId: leg.id,
    finishedPayoutId: finished.payout.id,
    receiptId: receipt.receipt.id,
    batchId,
    waitingPayoutId: waiting.payout.id,
    payoutBatchId: payoutBatch.batch.id,
    batchTaskId: batchTask,
    termsId: terms.id,
    feePayoutId: charged.payout.id,
  };
}

async function sealColumn(receiptId: string, column: string): Promise<unknown> {
  const result = await admin.query<{ value: unknown }>(
    `select ${column} as value from ujira.receipt_seals where receipt_id = $1`,
    [receiptId],
  );
  return result.rows[0]?.value;
}

async function tenant(name: string): Promise<Tenant> {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

const asA = async <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
  db.tenant(a.first.context).transaction(work);
// Every project of A, read only.
const acrossA = async <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
  db.principal(a.first.context, 'app').transaction(work);
const asAWorker = async <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
  db.withTenant('worker', { ...a.first.context, scope: 'project' }, work);

// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

const cases: Record<string, () => Promise<void>> = {
  'payouts.create': async () => {
    // Another tenant's mandate reads as nothing, so the row has no network.
    for (const other of foreign()) {
      const planted = asA(async (tx) =>
        payouts.create(tx, newPayout(other.world), unwiredJobQueue),
      );
      expect(await codeOf(planted)).toBe('23502');
      // A's own mandate with another tenant's recipient fails its key.
      const borrowed = asA(async (tx) =>
        payouts.create(
          tx,
          newPayout(a.first.world, {
            recipientId: other.world.recipientId,
            legs: [{ payoutMethodId: other.world.methodId, amount: usdc(25_000_000n) }],
          }),
          unwiredJobQueue,
        ),
      );
      expect(await codeOf(borrowed)).toBe('23503');
    }
    const own = await asA(async (tx) =>
      payouts.create(tx, newPayout(a.first.world), unwiredJobQueue),
    );
    expect(await ownerOf('ujira.payouts', own.payout.id)).toEqual(a.first.context);
    expect(await ownerOf('ujira.payout_legs', own.legs[0]?.id ?? '')).toEqual(a.first.context);
  },
  'payouts.get': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => payouts.get(tx, other.payoutId))).toBeUndefined();
    }
    expect(await asA(async (tx) => payouts.get(tx, a.first.payoutId))).toBeDefined();
  },
  'payouts.findByTask': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => payouts.findByTask(tx, other.world.mandateId, other.taskId)),
      ).toBeUndefined();
    }
  },
  'payouts.list': async () => {
    const across = await acrossA(async (tx) => payouts.list(tx, {}, { limit: 100 }));
    const ids = across.items.map((payout) => payout.id);
    expect(ids).toContain(a.first.payoutId);
    expect(ids).toContain(a.second.payoutId);
    for (const other of [b.first, b.second]) {
      expect(ids).not.toContain(other.payoutId);
      expect(ids).not.toContain(other.finishedPayoutId);
    }
    for (const other of foreign()) {
      const filtered = await asA(async (tx) =>
        payouts.list(tx, { mandateId: other.world.mandateId }, { limit: 100 }),
      );
      expect(filtered.items).toEqual([]);
    }
  },
  'payouts.transition': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          payouts.transition(tx, other.payoutId, { from: 'queued', to: 'submitting' }),
        ),
      ).toBeUndefined();
      expect(await columnOf('ujira.payouts', 'status', other.payoutId)).toBe('queued');
    }
  },
  'feeTerms.record': async () => {
    // The tenant comes from the transaction alone, so a write lands in A's own
    // project whatever else is going on.
    const written = await asA(async (tx) =>
      feeTerms.record(tx, { network: TESTNET, rateBps: 0, minimum: usdc(0n), maximum: null }),
    );
    expect(await ownerOf('ujira.fee_terms', written.id)).toEqual(a.first.context);
    for (const other of foreign()) {
      const theirs = await db.tenant(other.context).transaction(async (tx) => feeTerms.list(tx));
      expect(theirs.map((terms) => terms.id)).not.toContain(written.id);
    }
  },
  'feeTerms.current': async () => {
    const mine = await asA(async (tx) => feeTerms.current(tx, TESTNET, 'USDC'));
    expect(mine).toBeDefined();
    expect(await ownerOf('ujira.fee_terms', mine?.id ?? '')).toEqual(a.first.context);
    for (const other of foreign()) expect(mine?.id).not.toBe(other.termsId);
  },
  'feeTerms.list': async () => {
    const ids = (await asA(async (tx) => feeTerms.list(tx))).map((terms) => terms.id);
    expect(ids).toContain(a.first.termsId);
    for (const other of foreign()) expect(ids).not.toContain(other.termsId);
  },
  'payoutLegs.list': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => payoutLegs.list(tx, other.payoutId))).toEqual([]);
    }
    expect(await asA(async (tx) => payoutLegs.list(tx, a.first.payoutId))).toHaveLength(1);
  },
  'payoutLegs.transition': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          payoutLegs.transition(tx, other.legId, {
            from: 'planned',
            to: 'submitted',
            txHash: testHex32(),
          }),
        ),
      ).toBeUndefined();
      expect(await columnOf('ujira.payout_legs', 'status', other.legId)).toBe('planned');
    }
  },
  'receipts.issue': async () => {
    // Another tenant's payout cannot be seen, so there is no finished payout
    // to copy from.
    for (const other of foreign()) {
      expect(
        await codeOf(asAWorker(async (tx) => receipts.issue(tx, other.finishedPayoutId, null))),
      ).toBe('UJ008');
    }
  },
  'receipts.get': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => receipts.get(tx, other.receiptId))).toBeUndefined();
    }
    expect(await asA(async (tx) => receipts.get(tx, a.first.receiptId))).toBeDefined();
  },
  'receipts.forPayout': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => receipts.forPayout(tx, other.finishedPayoutId)),
      ).toBeUndefined();
    }
  },
  'receiptSeals.seal': async () => {
    // Another tenant's receipt fails the seal's composite key.
    for (const other of foreign()) {
      expect(
        await codeOf(
          asAWorker(async (tx) =>
            receiptSeals.seal(tx, {
              receiptId: other.receiptId,
              documentSha256: testHex32(),
              documentFormat: SEAL_FORMAT,
              signer: 'GSIGNER',
              signature: SIGNATURE,
            }),
          ),
        ),
      ).toBe('23503');
      expect(await sealColumn(other.receiptId, 'signer')).toBeNull();
    }
    const again = await asAWorker(async (tx) =>
      receiptSeals.seal(tx, {
        receiptId: a.first.receiptId,
        documentSha256: testHex32(),
        documentFormat: SEAL_FORMAT,
        signer: null,
        signature: null,
      }),
    );
    expect(again.created).toBe(false);
  },
  'receiptSeals.forReceipt': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => receiptSeals.forReceipt(tx, other.receiptId))).toBeUndefined();
    }
    const own = await asA(async (tx) => receiptSeals.forReceipt(tx, a.first.receiptId));
    expect(own?.seal.receiptId).toBe(a.first.receiptId);
  },
  'receiptSeals.unbatched': async () => {
    const own = await asAWorker(async (tx) => receiptSeals.unbatched(tx, 100));
    expect(own.map((seal) => seal.receiptId)).toEqual([a.first.receiptId]);
  },
  'receiptSeals.batch': async () => {
    // Another tenant's seal cannot be placed, so the whole batch is refused
    // and nothing of it is kept.
    for (const other of foreign()) {
      const planted = asAWorker(async (tx) =>
        receiptSeals.batch(tx, {
          root: testHex32(),
          signer: 'GSIGNER',
          signature: SIGNATURE,
          leaves: [{ receiptId: other.receiptId, proof: [] }],
        }),
      );
      await expect(planted).rejects.toMatchObject({ field: 'leaves' });
      expect(await sealColumn(other.receiptId, 'batch_id')).toBeNull();
    }
    const batches = await admin.query<{ count: string }>(
      'select count(*)::text as count from ujira.receipt_seal_batches where project_id = $1',
      [a.first.context.projectId],
    );
    expect(batches.rows[0]?.count).toBe('1');
  },
  'receiptSeals.unpublished': async () => {
    const own = await asAWorker(async (tx) =>
      receiptSeals.unpublished(tx, { limit: 100, maxAttempts: 10 }),
    );
    expect(own.map((batch) => batch.id)).toEqual([a.first.batchId]);
  },
  'receiptSeals.recordPublication': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          receiptSeals.recordPublication(tx, other.batchId, { failed: true }),
        ),
      ).toBeUndefined();
      expect(await columnOf('ujira.receipt_seal_batches', 'publish_attempts', other.batchId)).toBe(
        '0',
      );
    }
  },
  'payoutViews.get': async () => {
    for (const other of foreign()) {
      for (const id of [other.payoutId, other.finishedPayoutId, other.waitingPayoutId]) {
        expect(await asA(async (tx) => payoutViews.get(tx, id))).toBeUndefined();
      }
    }
    const own = await asA(async (tx) => payoutViews.get(tx, a.first.finishedPayoutId));
    expect(own?.receiptId).toBe(a.first.receiptId);
  },
  'payoutViews.findByTask': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => payoutViews.findByTask(tx, other.world.mandateId, other.taskId)),
      ).toBeUndefined();
    }
    const own = await asA(async (tx) =>
      payoutViews.findByTask(tx, a.first.world.mandateId, a.first.taskId),
    );
    expect(own?.payout.id).toBe(a.first.payoutId);
  },
  'payoutViews.list': async () => {
    const across = await acrossA(async (tx) => payoutViews.list(tx, {}, { limit: 100 }));
    const ids = across.items.map((view) => view.payout.id);
    expect(ids).toContain(a.first.payoutId);
    expect(ids).toContain(a.second.payoutId);
    expect(across.items.every((view) => view.principalId === a.first.context.principalId)).toBe(
      true,
    );
    for (const other of [b.first, b.second]) {
      for (const id of [other.payoutId, other.finishedPayoutId, other.waitingPayoutId]) {
        expect(ids).not.toContain(id);
      }
    }
    for (const other of foreign()) {
      const filtered = await asA(async (tx) =>
        payoutViews.list(
          tx,
          { mandateId: other.world.mandateId, recipientId: other.world.recipientId },
          { limit: 100 },
        ),
      );
      expect(filtered.items).toEqual([]);
    }
    // Every payout of A's first project and nothing else, read past the
    // policies. The payouts.create case adds one, and the cases share rows.
    const stored = await admin.query<{ id: string }>(
      'select id from ujira.payouts where principal_id = $1 and project_id = $2',
      [a.first.context.principalId, a.first.context.projectId],
    );
    const own = await asA(async (tx) => payoutViews.list(tx, {}, { limit: 100 }));
    const ownIds = own.items.map((view) => view.payout.id).sort();
    expect(ownIds).toEqual(stored.rows.map((row) => row.id).sort());
    expect(ownIds).toEqual(
      expect.arrayContaining([a.first.payoutId, a.first.finishedPayoutId, a.first.waitingPayoutId]),
    );
  },
  'payoutViews.waitingApproval': async () => {
    const across = await acrossA(async (tx) => payoutViews.waitingApproval(tx, { limit: 100 }));
    expect(across.items.map((view) => view.payout.id).sort()).toEqual(
      [a.first.waitingPayoutId, a.second.waitingPayoutId].sort(),
    );
    const own = await asA(async (tx) => payoutViews.waitingApproval(tx, { limit: 100 }));
    expect(own.items.map((view) => view.payout.id)).toEqual([a.first.waitingPayoutId]);
  },
  'receipts.list': async () => {
    const across = await acrossA(async (tx) => receipts.list(tx, { limit: 100 }));
    const ids = across.items.map((receipt) => receipt.id);
    expect(ids).toContain(a.first.receiptId);
    expect(ids).toContain(a.second.receiptId);
    expect(ids).not.toContain(b.first.receiptId);
    expect(ids).not.toContain(b.second.receiptId);
    const own = await asA(async (tx) => receipts.list(tx, { limit: 100 }));
    expect(own.items.map((receipt) => receipt.id)).toEqual([a.first.receiptId]);
    // A filter naming another tenant's mandate or recipient matches nothing.
    for (const other of foreign()) {
      for (const filter of [
        { mandateId: other.world.mandateId },
        { recipientId: other.world.recipientId },
      ]) {
        const filtered = await asA(async (tx) => receipts.list(tx, { limit: 100 }, filter));
        expect(filtered.items).toEqual([]);
      }
    }
    const mine = await asA(async (tx) =>
      receipts.list(
        tx,
        { limit: 100 },
        { mandateId: a.first.world.mandateId, statuses: ['failed'] },
      ),
    );
    expect(mine.items.map((receipt) => receipt.id)).toEqual([a.first.receiptId]);
  },
  'payoutStats.period': async () => {
    // Counted from every payout the context can see, so one project sees its
    // own, scope all sees both of A's, and neither ever counts B's.
    const period = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };
    const total = (stats: PayoutPeriodStats): string =>
      Object.values(stats.byStatus)
        .reduce<number>((sum, count) => sum + count, 0)
        .toString();
    const stored = async (projectIds: readonly string[]): Promise<string | undefined> => {
      const result = await admin.query<{ count: string }>(
        'select count(*)::text as count from ujira.payouts where project_id = any($1::uuid[])',
        [projectIds],
      );
      return result.rows[0]?.count;
    };
    const own = await asA(async (tx) => payoutStats.period(tx, period));
    expect(total(own)).toBe(await stored([a.first.context.projectId]));
    expect(own.approvalsWaiting).toBe(1);
    const across = await acrossA(async (tx) => payoutStats.period(tx, period));
    expect(total(across)).toBe(
      await stored([a.first.context.projectId, a.second.context.projectId]),
    );
    expect(across.approvalsWaiting).toBe(2);
    const theirs = await db
      .tenant(b.first.context)
      .transaction(async (tx) => payoutStats.period(tx, period));
    expect(total(theirs)).toBe(await stored([b.first.context.projectId]));
  },
  'receipts.details': async () => {
    // Another tenant's receipt cannot be read to ask for its details, and
    // a forged one names a payout whose rows the policies hide.
    const own = await asA(async (tx) => {
      const receipt = await receipts.get(tx, a.first.receiptId);
      return receipt === undefined ? [] : receipts.details(tx, [receipt]);
    });
    expect(own.map((detail) => detail.mandate.id)).toEqual([a.first.world.mandateId]);
    const theirs = await db
      .tenant(b.first.context)
      .transaction(async (tx) => receipts.get(tx, b.first.receiptId));
    if (theirs === undefined) throw new Error('B cannot read its own receipt');
    await expect(asA(async (tx) => receipts.details(tx, [theirs]))).rejects.toThrow(
      'cannot be read',
    );
  },
  'payoutBatches.create': async () => {
    for (const other of foreign()) {
      // Another tenant's mandate reads as nothing, so the batch has no network.
      const planted = asA(async (tx) =>
        payoutBatches.create(tx, newBatch(other.world), unwiredJobQueue),
      );
      expect(await codeOf(planted)).toBe('23502');
      // A's own mandate with another tenant's recipient fails the payout's key,
      // and the batch goes with it.
      const borrowed = asA(async (tx) =>
        payoutBatches.create(
          tx,
          newBatch(a.first.world, 1, {
            items: [
              newBatchItem(a.first.world),
              newBatchItem(a.first.world, {
                recipientId: other.world.recipientId,
                legs: [{ payoutMethodId: other.world.methodId, amount: usdc(25_000_000n) }],
              }),
            ],
          }),
          unwiredJobQueue,
        ),
      );
      expect(await codeOf(borrowed)).toBe('23503');
    }
    const own = await asA(async (tx) =>
      payoutBatches.create(tx, newBatch(a.first.world), unwiredJobQueue),
    );
    expect(await ownerOf('ujira.payout_batches', own.batch.id)).toEqual(a.first.context);
    for (const item of own.items) {
      expect(await ownerOf('ujira.payouts', item.payout.id)).toEqual(a.first.context);
    }
    // Every project keeps its own batch under the same key and request.
    const shared = { idempotencyKey: SHARED_BATCH_KEY, requestHash: SHARED_BATCH_HASH };
    const replay = await asA(async (tx) =>
      payoutBatches.create(tx, newBatch(a.first.world, 1, shared), unwiredJobQueue),
    );
    expect(replay.created).toBe(false);
    expect(replay.batch.id).toBe(a.first.payoutBatchId);
    const reused = asA(async (tx) =>
      payoutBatches.create(
        tx,
        newBatch(a.first.world, 1, { idempotencyKey: SHARED_BATCH_KEY }),
        unwiredJobQueue,
      ),
    );
    expect(await codeOf(reused)).toBe('IDEMPOTENCY_KEY_REUSED');
  },
  'payoutBatches.findByKey': async () => {
    // Every project holds a batch under the same key; A only ever finds its own.
    const own = await asA(async (tx) => payoutBatches.findByKey(tx, SHARED_BATCH_KEY));
    expect(own?.batch.id).toBe(a.first.payoutBatchId);
    expect(own?.items.map((item) => item.payout.taskId)).toEqual([a.first.batchTaskId]);
    for (const other of foreign()) {
      expect(own?.batch.id).not.toBe(other.payoutBatchId);
    }
    const across = await acrossA(async (tx) => payoutBatches.findByKey(tx, 'never-used-key'));
    expect(across).toBeUndefined();
  },
  'payoutBatches.takenTasks': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) =>
          payoutBatches.takenTasks(tx, other.world.mandateId, [other.batchTaskId, other.taskId]),
        ),
      ).toEqual([]);
    }
    expect(
      await asA(async (tx) =>
        payoutBatches.takenTasks(tx, a.first.world.mandateId, [a.first.batchTaskId]),
      ),
    ).toEqual([a.first.batchTaskId]);
  },
};

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await tenant('alpha');
  b = await tenant('bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('payouts across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });

  it("refuses a fee leg that names another tenant's terms, and shows each payout only its own", async () => {
    for (const other of foreign()) {
      const borrowed = asA(async (tx) =>
        payouts.create(
          tx,
          newPayout(a.first.world, {
            fee: usdc(0n),
            feeLeg: {
              termsId: other.termsId,
              amount: usdc(0n),
              bound: 'rate',
              mandateMaxFeeBps: 100,
            },
          }),
          unwiredJobQueue,
        ),
      );
      expect(await codeOf(borrowed)).toBe('23503');
      expect(await asA(async (tx) => payoutViews.get(tx, other.feePayoutId))).toBeUndefined();
    }
    const own = await asA(async (tx) => payoutViews.get(tx, a.first.feePayoutId));
    expect(own?.feeLeg).toMatchObject({ termsId: a.first.termsId, termsVersion: 1, rateBps: 0 });
  });

  it('refuses a payout row written for another tenant, whatever the caller names', async () => {
    const other = b.first.world;
    const planted = asA(async (tx) =>
      tx
        .insertInto('ujira.payouts')
        .values({
          principal_id: other.context.principalId,
          project_id: other.context.projectId,
          idempotency_key: 'planted',
          request_hash: Buffer.alloc(32, 1),
          mandate_id: other.mandateId,
          recipient_id: other.recipientId,
          task_id: 'planted',
          onchain_payout_id: Buffer.alloc(32, 2),
          network: TESTNET,
          chain: 'stellar',
          amount: '100',
          asset: 'USDC',
          scale: 7,
        })
        .execute(),
    );
    expect(await codeOf(planted)).toBe('42501');
  });

  it('refuses a batch or a batch item written for another tenant, whatever the caller names', async () => {
    const other = b.first;
    const batch = asA(async (tx) =>
      tx
        .insertInto('ujira.payout_batches')
        .values({
          principal_id: other.context.principalId,
          project_id: other.context.projectId,
          idempotency_key: 'planted',
          request_hash: Buffer.alloc(32, 1),
          mandate_id: other.world.mandateId,
          network: TESTNET,
          chain: 'stellar',
          asset: 'USDC',
          scale: 7,
          item_count: 1,
          total_amount: '100',
        })
        .execute(),
    );
    expect(await codeOf(batch)).toBe('42501');
    const item = asA(async (tx) =>
      tx
        .insertInto('ujira.payout_batch_items')
        .values({
          principal_id: other.context.principalId,
          project_id: other.context.projectId,
          batch_id: other.payoutBatchId,
          item_index: 1,
          payout_id: other.payoutId,
        })
        .execute(),
    );
    expect(await codeOf(item)).toBe('42501');
  });
});
