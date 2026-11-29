// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The job queue matrix. A job is added inside a tenant transaction, and the
// database builds its tenant, queue and key from that transaction alone. So
// whatever payout id or payload a caller passes, a job added as A carries A's
// tenant, sits on A's queue under A's key, and never replaces or reaches a job
// of B's or of A's other project.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { jobs, payoutJobQueue } from '../repositories/jobs.js';
import { payoutJob, unwiredJobQueue } from '../repositories/payout-jobs.js';
import { payouts } from '../repositories/payouts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { newPayout, payoutWorld } from '../testing/payout-fixture.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.jobs;

interface Rows {
  readonly context: ProjectContext;
  readonly payoutId: string;
}

interface JobRow {
  readonly id: string;
  readonly task: string;
  readonly queue: string | null;
  readonly key: string | null;
  readonly payload: unknown;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: { first: Rows; second: Rows };
let b: { first: Rows; second: Rows };

async function rows(context: ProjectContext): Promise<Rows> {
  const world = await payoutWorld(db, context);
  const created = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  return { context, payoutId: created.payout.id };
}

async function world(name: string) {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

async function jobsOf(payoutId: string): Promise<JobRow[]> {
  const result = await admin.query<JobRow>(
    `select j.id::text as id, j.task_identifier as task, j.queue_name as queue, j.key,
            p.payload
       from graphile_worker.jobs as j
       join graphile_worker._private_jobs as p on p.id = j.id
      where p.payload ->> 'payoutId' = $1
      order by j.id`,
    [payoutId],
  );
  return result.rows;
}

// The job its own tenant adds for a payout, which A's attempts must leave be.
async function ownJob(owner: Rows): Promise<JobRow> {
  await db
    .tenant(owner.context)
    .transaction(async (tx) => jobs.enqueuePayout(tx, 'payout.advance', owner.payoutId));
  const [job] = (await jobsOf(owner.payoutId)).filter((row) =>
    row.key?.startsWith(owner.context.projectId),
  );
  if (job === undefined) throw new Error('the owner added no job');
  return job;
}

// A's job for another tenant's payout id: A's tenant, A's queue, A's key.
function expectAsJob(job: JobRow | undefined, payoutId: string, task: string): void {
  expect(job?.payload).toEqual({
    principalId: a.first.context.principalId,
    projectId: a.first.context.projectId,
    payoutId,
  });
  expect(job?.key).toBe(`${a.first.context.projectId}:payout:${payoutId}:${task}`);
  if (task === 'payout.advance') expect(job?.queue).toBe(`agent:${a.first.context.projectId}`);
}

async function afterAsA(other: Rows, task: string, add: () => Promise<unknown>): Promise<void> {
  const theirs = await ownJob(other);
  await add();
  const found = await jobsOf(other.payoutId);
  // Theirs is still there, untouched, and A's sits beside it under A's key.
  expect(found.find((job) => job.id === theirs.id)).toEqual(theirs);
  const mine = found.filter((job) => job.key?.startsWith(a.first.context.projectId));
  expect(mine).toHaveLength(1);
  expectAsJob(mine[0], other.payoutId, task);
  expect(found).toHaveLength(2);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await world('alpha');
  b = await world('bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

beforeEach(async () => {
  await admin.query('delete from graphile_worker._private_jobs');
});

const cases: Record<string, () => Promise<void>> = {
  'jobs.enqueuePayout': async () => {
    for (const other of foreign()) {
      await afterAsA(other, 'payout.advance', async () =>
        db
          .tenant(a.first.context)
          .transaction(async (tx) => jobs.enqueuePayout(tx, 'payout.advance', other.payoutId)),
      );
      await admin.query('delete from graphile_worker._private_jobs');
    }
  },
  'jobs.enqueuePayoutLater': async () => {
    for (const other of foreign()) {
      await afterAsA(other, 'receipt.issue', async () =>
        db.withTenant('worker', { ...a.first.context, scope: 'project' }, async (tx) =>
          jobs.enqueuePayoutLater(tx, 'receipt.issue', other.payoutId, 60),
        ),
      );
      await admin.query('delete from graphile_worker._private_jobs');
    }
  },
  'payoutJobQueue.enqueue': async () => {
    // The job names the other tenant outright; the database takes none of it.
    for (const other of foreign()) {
      const forged = payoutJob('payout.advance', {
        principalId: other.context.principalId,
        projectId: other.context.projectId,
        payoutId: other.payoutId,
      });
      await afterAsA(other, 'payout.advance', async () =>
        db.tenant(a.first.context).transaction(async (tx) => payoutJobQueue.enqueue(tx, forged)),
      );
      await admin.query('delete from graphile_worker._private_jobs');
    }
  },
  'unwiredJobQueue.enqueue': async () => {
    const other = b.first;
    const forged = payoutJob('payout.advance', {
      principalId: other.context.principalId,
      projectId: other.context.projectId,
      payoutId: other.payoutId,
    });
    await db.tenant(a.first.context).transaction(async (tx) => unwiredJobQueue.enqueue(tx, forged));
    expect(await jobsOf(other.payoutId)).toEqual([]);
  },
};

describe('jobs across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
