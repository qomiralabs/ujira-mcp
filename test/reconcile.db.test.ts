// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The reconcile sweep on a real database: the one read across tenants it may
// make, what that read answers and refuses, and the jobs it then queues under
// each payout's own tenant. Also the two payout tasks the sweep hands work to,
// and the dead letter that hands a waiting payout to reconcile.

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import {
  jobs,
  payoutJobQueue,
  payouts,
  reconcileTargets,
  type Database,
  type PayoutTransition,
  type ReconcileCursor,
  type ReconcileTarget,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  newPayout,
  payoutWorld,
  queueFixture,
  usdc,
  type PayoutWorld,
  type QueueFixture,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { deadLetterPayout, leavePayout } from '../src/worker/payout-store.js';
import {
  QUIET_SECONDS,
  ReconcileSweep,
  databaseSweepPorts,
} from '../src/worker/reconcile-sweep.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let fixture: QueueFixture;
let db: Database;
let a: PayoutWorld;
let b: PayoutWorld;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  fixture = await queueFixture(database);
  db = databaseAsServiceRoles(roleUrls, database, 4);
  a = await payoutWorld(db, await fixture.tenant('Reconcile A'));
  b = await payoutWorld(db, await fixture.tenant('Reconcile B'));
});

beforeEach(async () => {
  await fixture.clearJobs();
});

afterAll(async () => {
  await db.close();
  await fixture.close();
  await database.drop();
});

const asWorker = <T>(world: PayoutWorld, work: Parameters<Database['withTenant']>[2]) =>
  db.withTenant('worker', { ...world.context, scope: 'project' }, work) as Promise<T>;

/** A payout written as the API writes it, then walked along `path` as the jobs would. */
async function payout(world: PayoutWorld, path: readonly PayoutTransition[] = []): Promise<string> {
  const created = await db
    .tenant(world.context)
    .transaction((tx) =>
      payouts.create(tx, newPayout(world, { amount: usdc(1_000_000n) }), payoutJobQueue),
    );
  const id = created.payout.id;
  await asWorker(world, async (tx) => {
    for (const step of path) {
      if ((await payouts.transition(tx, id, step)) === undefined) throw new Error('did not move');
    }
  });
  return id;
}

const TO_PENDING: readonly PayoutTransition[] = [
  { from: 'queued', to: 'submitting' },
  { from: 'submitting', to: 'pending_approval' },
];
const TO_ATTENTION: readonly PayoutTransition[] = [
  { from: 'queued', to: 'submitting' },
  { from: 'submitting', to: 'needs_attention' },
];
const TO_BLOCKED: readonly PayoutTransition[] = [
  { from: 'queued', to: 'blocked', blockedBy: 'MANDATE_PAUSED' },
];

const movedAt = (id: string, at: string) => fixture.setPayoutMovedAt(id, at);
const movedAgo = async (id: string, seconds: number) => movedAt(id, await fixture.ago(seconds));

async function page(
  limit: number,
  after?: ReconcileCursor,
  role: 'worker' | 'app' = 'worker',
): Promise<readonly ReconcileTarget[]> {
  return db.unscoped(
    (tx) =>
      reconcileTargets.page(tx, {
        quietSeconds: QUIET_SECONDS,
        ...(after === undefined ? {} : { after }),
        limit,
      }),
    role,
  );
}

async function all(): Promise<readonly ReconcileTarget[]> {
  const out: ReconcileTarget[] = [];
  let after: ReconcileCursor | undefined;
  for (;;) {
    const got = await page(500, after);
    out.push(...got);
    const last = got.at(-1);
    if (last === undefined || got.length < 500) return out;
    after = { position: last.position, payoutId: last.payoutId };
  }
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('reconcile_targets', () => {
  it('answers quiet open payouts of every tenant, oldest move first, and nothing else', async () => {
    const quietQueued = await payout(a);
    const quietPending = await payout(b, TO_PENDING);
    const fresh = await payout(a);
    const finished = await payout(a, TO_BLOCKED);
    const attention = await payout(b, TO_ATTENTION);
    const attentionLongAgo = await payout(b, TO_ATTENTION);
    await movedAgo(quietQueued, 1_200);
    await movedAgo(quietPending, 3_600);
    await movedAgo(finished, 3_600);
    await movedAgo(attention, 86_400);
    await movedAgo(attentionLongAgo, 32 * 86_400);

    const ours = new Set([quietQueued, quietPending, fresh, finished, attention, attentionLongAgo]);
    const found = (await all()).filter((t) => ours.has(t.payoutId));
    expect(found.map((t) => t.payoutId)).toEqual([attention, quietPending, quietQueued]);
    // Each comes with the tenant it belongs to, and nothing else about it.
    expect(found.map((t) => t.projectId)).toEqual([
      b.context.projectId,
      b.context.projectId,
      a.context.projectId,
    ]);
    expect(found.map((t) => t.principalId)).toEqual([
      b.context.principalId,
      b.context.principalId,
      a.context.principalId,
    ]);
    for (const target of found) {
      expect(Object.keys(target).sort()).toEqual([
        'payoutId',
        'position',
        'principalId',
        'projectId',
      ]);
      expect(target.position).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    }
  });

  it('pages after a cursor with no repeat and no gap, ties broken by id', async () => {
    const ids = [await payout(a), await payout(b), await payout(a), await payout(b)];
    // Two at the very same microsecond, so the id decides between them.
    await movedAt(ids[0] ?? '', '2026-01-01T00:00:00.000001Z');
    await movedAt(ids[1] ?? '', '2026-01-01T00:00:00.000001Z');
    await movedAt(ids[2] ?? '', '2026-01-01T00:00:00.000002Z');
    await movedAt(ids[3] ?? '', '2026-01-01T00:00:00.000003Z');
    const seen: string[] = [];
    let after: ReconcileCursor | undefined;
    for (let i = 0; i < 10; i += 1) {
      const got = await page(1, after);
      const [only] = got;
      if (only === undefined) break;
      seen.push(only.payoutId);
      after = { position: only.position, payoutId: only.payoutId };
    }
    const ours = seen.filter((id) => ids.includes(id));
    expect(new Set(ours).size).toBe(ours.length);
    const tied = [ids[0] ?? '', ids[1] ?? ''].sort();
    expect(ours).toEqual([...tied, ids[2], ids[3]]);
  });

  it('is the worker alone: the app may not call it, in a tenant transaction or out of one', async () => {
    expect(await codeOf(page(10, undefined, 'app'))).toBe('42501');
    expect(
      await codeOf(
        db
          .tenant(a.context)
          .transaction((tx) =>
            reconcileTargets.page(tx, { quietSeconds: QUIET_SECONDS, limit: 10 }),
          ),
      ),
    ).toBe('42501');
  });

  it('refuses bounds outside its range, in the repository and in the database', async () => {
    await expect(
      db.unscoped((tx) => reconcileTargets.page(tx, { quietSeconds: 10, limit: 10 }), 'worker'),
    ).rejects.toMatchObject({ name: 'RepositoryInputError' });
    await expect(
      db.unscoped(
        (tx) => reconcileTargets.page(tx, { quietSeconds: QUIET_SECONDS, limit: 501 }),
        'worker',
      ),
    ).rejects.toMatchObject({ name: 'RepositoryInputError' });
    // Straight to the function, past the repository's own checks.
    const raw = fixture.reconcileTargetsRaw;
    expect(await codeOf(raw(10, null, null, 10))).toBe('22023');
    expect(await codeOf(raw(600, null, null, 0))).toBe('22023');
    expect(await codeOf(raw(600, null, null, null))).toBe('22023');
    expect(await codeOf(raw(600, '2026-01-01T00:00:00Z', null, 10))).toBe('22023');
    expect(await raw(600, null, null, 10)).toBeGreaterThanOrEqual(0);
  });
});

describe('the sweep on a real database', () => {
  it('queues one reconcile job per stuck payout, under its own tenant, once however often it runs', async () => {
    const inA = await payout(a, TO_PENDING);
    const inB = await payout(b, TO_PENDING);
    await movedAgo(inA, 1_200);
    await movedAgo(inB, 1_200);
    await fixture.clearJobs();
    const lines: string[] = [];
    const sweep = new ReconcileSweep({ ports: databaseSweepPorts(db), log: (l) => lines.push(l) });
    await sweep.run(new AbortController().signal);
    await sweep.run(new AbortController().signal);
    const reconcile = (await fixture.jobs()).filter((row) => row.task === 'payout.reconcile');
    const byPayout = new Map(
      reconcile.map((row) => [(row.payload as { payoutId: string }).payoutId, row]),
    );
    expect(byPayout.get(inA)).toMatchObject({
      queue: null,
      key: `${a.context.projectId}:payout:${inA}:payout.reconcile`,
      payload: { ...a.context, payoutId: inA },
      maxAttempts: 3,
    });
    expect(byPayout.get(inB)).toMatchObject({
      key: `${b.context.projectId}:payout:${inB}:payout.reconcile`,
      payload: { ...b.context, payoutId: inB },
    });
    expect(
      reconcile.filter((row) =>
        [inA, inB].includes((row.payload as { payoutId: string }).payoutId),
      ),
    ).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith('event=reconcile_run '))).toHaveLength(2);
  });
});

describe('the new payout tasks in enqueue_payout', () => {
  it('puts payout.cancel on the executor queue and payout.reconcile on none', async () => {
    const id = await payout(a, TO_PENDING);
    await fixture.clearJobs();
    await asWorker(a, async (tx) => {
      await jobs.enqueuePayout(tx, 'payout.cancel', id);
      await jobs.enqueuePayoutLater(tx, 'payout.reconcile', id, 60);
    });
    const rows = (await fixture.jobs()).filter(
      (row) => (row.payload as { payoutId?: string }).payoutId === id,
    );
    expect(rows.map((row) => [row.task, row.queue, row.maxAttempts]).sort()).toEqual([
      ['payout.cancel', 'executor', 10],
      ['payout.reconcile', null, 3],
    ]);
  });
});

describe('the dead letters', () => {
  it('hands a payout waiting on its approvers to reconcile, leaving it pending_approval', async () => {
    const id = await payout(a, TO_PENDING);
    await fixture.clearJobs();
    expect(await asWorker<string | null>(a, (tx) => deadLetterPayout(tx, id))).toBe(
      'pending_approval',
    );
    const rows = (await fixture.jobs()).filter(
      (row) => (row.payload as { payoutId?: string }).payoutId === id,
    );
    expect(rows.map((row) => row.task)).toEqual(['payout.reconcile']);
  });

  it('leaves a payout as it is for a check that failed, and finds nothing of another tenant', async () => {
    const id = await payout(a, TO_PENDING);
    expect(await asWorker<string | null>(a, (tx) => leavePayout(tx, id))).toBe('pending_approval');
    expect(await asWorker<string | null>(b, (tx) => leavePayout(tx, id))).toBeNull();
    expect(await asWorker<string | null>(b, (tx) => deadLetterPayout(tx, id))).toBeNull();
  });
});
