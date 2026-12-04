// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every method of the account sponsorship repository, run as one tenant
// against another tenant's opening. Each case shows the call finds nothing,
// changes nothing, or lands on the caller's own row. The matrix fails when a
// method is added without a case.

import { createHash, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { accountSponsorships } from '../repositories/account-sponsorships.js';
import { insertTenant } from '../testing/admin-tenants.js';
import { testAccount } from '../testing/accounts.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.sponsorship;

const DAY = '2026-12-04';
const NOW = new Date('2026-12-04T10:00:00Z');
const LATER = new Date('2026-12-04T10:05:00Z');
const CAP = 1n << 40n;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: ProjectContext;
let b: ProjectContext;

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

function opening() {
  return {
    account: testAccount(),
    envelope: 'AAAAAgAAAAB=',
    txHash: txHash(),
    expiresAt: LATER,
    day: DAY,
    reserve: 15_000_000n,
    maxFee: 40_000n,
  };
}

const as = async <T>(tenant: ProjectContext, work: (tx: Kysely<Schema>) => Promise<T>) =>
  db.tenant(tenant).transaction(work);

// B's opening, prepared again so every case starts from one that is waiting.
async function preparedByB(): Promise<string> {
  await admin.query(
    "update ujira.account_sponsorships set status = 'released' where principal_id = $1 and status = 'reserved'",
    [b.principalId],
  );
  const got = await as(b, (tx) => accountSponsorships.prepare(tx, opening()));
  if (got.kind !== 'prepared') throw new Error(`expected a prepared opening, got ${got.kind}`);
  return got.sponsorship.id;
}

async function reservedByB(): Promise<string> {
  const id = await preparedByB();
  const got = await as(b, (tx) =>
    accountSponsorships.reserve(tx, { id, day: DAY, globalDailyCap: CAP, now: NOW }),
  );
  if (got.kind !== 'reserved') throw new Error(`expected a reservation, got ${got.kind}`);
  return id;
}

async function statusOf(id: string): Promise<string | undefined> {
  const row = await admin.query<{ status: string }>(
    'select status from ujira.account_sponsorships where id = $1',
    [id],
  );
  return row.rows[0]?.status;
}

const cases: Record<string, () => Promise<void>> = {
  'accountSponsorships.visible': async () => {
    const id = await preparedByB();
    const seen = await as(a, (tx) => accountSponsorships.visible(tx));
    expect(seen.map((s) => s.id)).not.toContain(id);
  },
  // A prepare writes the context's own row, whatever B holds.
  'accountSponsorships.prepare': async () => {
    const id = await preparedByB();
    const mine = await as(a, (tx) => accountSponsorships.prepare(tx, opening()));
    expect(mine.kind).toBe('prepared');
    expect(mine.sponsorship.id).not.toBe(id);
    const owner = await admin.query<{ principal_id: string }>(
      'select principal_id from ujira.account_sponsorships where id = $1',
      [mine.sponsorship.id],
    );
    expect(owner.rows[0]?.principal_id).toBe(a.principalId);
    expect(await statusOf(id)).toBe('prepared');
  },
  'accountSponsorships.reserve': async () => {
    const id = await preparedByB();
    expect(
      await as(a, (tx) =>
        accountSponsorships.reserve(tx, { id, day: DAY, globalDailyCap: CAP, now: NOW }),
      ),
    ).toEqual({ kind: 'stale' });
    expect(await statusOf(id)).toBe('prepared');
  },
  'accountSponsorships.settle': async () => {
    const id = await reservedByB();
    expect(await as(a, (tx) => accountSponsorships.settle(tx, { id }))).toBe(false);
    expect(await statusOf(id)).toBe('reserved');
  },
  'accountSponsorships.release': async () => {
    const id = await reservedByB();
    expect(await as(a, (tx) => accountSponsorships.release(tx, { id }))).toBe(false);
    expect(await statusOf(id)).toBe('reserved');
  },
};

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await insertTenant(admin, 'alpha');
  b = await insertTenant(admin, 'bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });

  it('refuses a row written for another tenant, whatever the caller names', async () => {
    const attempt = as(a, (tx) =>
      tx
        .insertInto('ujira.account_sponsorships')
        .values({
          principal_id: b.principalId,
          project_id: b.projectId,
          account: testAccount(),
          envelope: 'AAAA',
          tx_hash: Buffer.alloc(32, 1),
          expires_at: LATER,
          day: DAY,
          reserve_stroops: '1',
          max_fee_stroops: '1',
        })
        .execute(),
    );
    await expect(attempt).rejects.toMatchObject({ code: '42501' });
  });
});
