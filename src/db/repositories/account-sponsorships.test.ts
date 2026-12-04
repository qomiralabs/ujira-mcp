// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The account sponsorship rules as the database holds them: one account per
// principal and one per wallet, ever, a daily total of reserves for
// everyone, and openings that run out of time or were never taken.

import { createHash, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { constraintViolation } from '../errors.js';
import type { Schema } from '../schema.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { testAccount } from '../testing/accounts.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { accountSponsorships, type NewAccountOpening } from './account-sponsorships.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const NOW = new Date('2026-12-04T10:00:00Z');
const LATER = new Date('2026-12-04T10:05:00Z');
const RESERVE = 15_000_000n;
const ROOMY = 1n << 40n;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
// Each test takes its own day, so the totals of one never reach another.
let dayCount = 0;
const nextDay = (): string => {
  dayCount += 1;
  return `2027-01-${String(dayCount).padStart(2, '0')}`;
};

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

function opening(over: Partial<NewAccountOpening> = {}): NewAccountOpening {
  return {
    account: testAccount(),
    envelope: 'AAAAAgAAAAB=',
    txHash: txHash(),
    expiresAt: LATER,
    day: '2026-12-04',
    reserve: RESERVE,
    maxFee: 40_000n,
    ...over,
  };
}

const as = async <T>(tenant: ProjectContext, work: (tx: Kysely<Schema>) => Promise<T>) =>
  db.tenant(tenant).transaction(work);

async function prepare(tenant: ProjectContext, over: Partial<NewAccountOpening> = {}) {
  const got = await as(tenant, (tx) => accountSponsorships.prepare(tx, opening(over)));
  if (got.kind !== 'prepared') throw new Error(`expected a prepared opening, got ${got.kind}`);
  return got.sponsorship;
}

function reserve(tenant: ProjectContext, id: string, day: string, globalDailyCap = ROOMY) {
  return as(tenant, (tx) => accountSponsorships.reserve(tx, { id, day, globalDailyCap, now: NOW }));
}

async function violation(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return constraintViolation(error);
  }
  throw new Error('expected the database to refuse it');
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('an opening', () => {
  it('is prepared, reserved and created once, and then holds', async () => {
    const t = await insertTenant(admin, 'one');
    const day = nextDay();
    const s = await prepare(t);
    expect(s).toMatchObject({ status: 'prepared', reserve: RESERVE, maxFee: 40_000n });
    expect(await reserve(t, s.id, day)).toEqual({ kind: 'reserved' });
    // A second reservation of the same opening finds it no longer waiting.
    expect(await reserve(t, s.id, day)).toEqual({ kind: 'stale' });
    expect(await as(t, (tx) => accountSponsorships.settle(tx, { id: s.id }))).toBe(true);
    expect(await as(t, (tx) => accountSponsorships.settle(tx, { id: s.id }))).toBe(false);
    const again = await as(t, (tx) => accountSponsorships.prepare(tx, opening()));
    expect(again.kind).toBe('held');
    expect(again.sponsorship).toMatchObject({ id: s.id, status: 'created', day });
    expect((await as(t, (tx) => accountSponsorships.visible(tx))).map((v) => v.id)).toEqual([s.id]);
  });

  it('replaces a waiting opening in place, and comes back after a release', async () => {
    const t = await insertTenant(admin, 'replace');
    const first = await prepare(t);
    const second = await prepare(t);
    expect(second.id).toBe(first.id);
    expect(second.txHash).not.toBe(first.txHash);
    expect(await reserve(t, second.id, nextDay())).toEqual({ kind: 'reserved' });
    expect(await as(t, (tx) => accountSponsorships.release(tx, { id: second.id }))).toBe(true);
    const third = await prepare(t);
    expect(third).toMatchObject({ id: first.id, status: 'prepared' });
  });

  it('is stale once its time has passed', async () => {
    const t = await insertTenant(admin, 'late');
    const s = await prepare(t, { expiresAt: NOW });
    expect(await reserve(t, s.id, nextDay())).toEqual({ kind: 'stale' });
  });

  it('can never leave created', async () => {
    const t = await insertTenant(admin, 'final');
    const s = await prepare(t);
    await reserve(t, s.id, nextDay());
    await as(t, (tx) => accountSponsorships.settle(tx, { id: s.id }));
    await expect(
      admin.query("update ujira.account_sponsorships set status = 'released' where id = $1", [
        s.id,
      ]),
    ).rejects.toMatchObject({ code: 'UJ004' });
  });

  it('refuses input that is not an opening before any SQL', async () => {
    const t = await insertTenant(admin, 'input');
    for (const bad of [
      { account: 'not an account' },
      { envelope: '' },
      { txHash: 'abc' },
      { day: 'today' },
      { reserve: 0n },
      { maxFee: 1n << 63n },
    ]) {
      await expect(as(t, (tx) => accountSponsorships.prepare(tx, opening(bad)))).rejects.toThrow();
    }
    await expect(
      as(t, (tx) => accountSponsorships.release(tx, { id: 'not-a-uuid' })),
    ).rejects.toThrow();
  });
});

describe('one account per principal and per wallet', () => {
  it('refuses a second reserved opening in another project of the same principal', async () => {
    const t = await insertTenant(admin, 'two projects');
    const other: ProjectContext = {
      principalId: t.principalId,
      projectId: await insertProject(admin, t.principalId, 'second'),
    };
    const day = nextDay();
    const first = await prepare(t);
    expect(await reserve(t, first.id, day)).toEqual({ kind: 'reserved' });
    const second = await prepare(other);
    expect(await violation(reserve(other, second.id, day))).toEqual({
      kind: 'unique',
      constraint: 'account_sponsorships_one_per_principal',
    });
  });

  it('refuses the same wallet for a second principal', async () => {
    const wallet = testAccount();
    const one = await insertTenant(admin, 'first owner');
    const two = await insertTenant(admin, 'second owner');
    const day = nextDay();
    const mine = await prepare(one, { account: wallet });
    expect(await reserve(one, mine.id, day)).toEqual({ kind: 'reserved' });
    const theirs = await prepare(two, { account: wallet });
    expect(await violation(reserve(two, theirs.id, day))).toEqual({
      kind: 'unique',
      constraint: 'account_sponsorships_one_per_account',
    });
  });
});

describe('the daily total for everyone', () => {
  it('refuses a reserve past it, counting every principal, and frees what was released', async () => {
    const day = nextDay();
    const cap = RESERVE + RESERVE / 2n;
    const x = await insertTenant(admin, 'x');
    const y = await insertTenant(admin, 'y');
    const sx = await prepare(x);
    expect(await reserve(x, sx.id, day, cap)).toEqual({ kind: 'reserved' });
    const sy = await prepare(y);
    expect(await reserve(y, sy.id, day, cap)).toEqual({ kind: 'capped', used: RESERVE });
    // Nothing was written by the refusal.
    expect((await as(y, (tx) => accountSponsorships.visible(tx)))[0]?.status).toBe('prepared');
    await as(x, (tx) => accountSponsorships.release(tx, { id: sx.id }));
    expect(await reserve(y, sy.id, day, cap)).toEqual({ kind: 'reserved' });
    // Another day starts from nothing.
    const z = await insertTenant(admin, 'z');
    const sz = await prepare(z);
    expect(await reserve(z, sz.id, nextDay(), cap)).toEqual({ kind: 'reserved' });
  });

  it('cannot be read under scope all', async () => {
    const t = await insertTenant(admin, 'scope all');
    await expect(
      db.principal(t, 'app').transaction(async (tx) =>
        accountSponsorships.reserve(tx, {
          id: randomUUID(),
          day: nextDay(),
          globalDailyCap: ROOMY,
          now: NOW,
        }),
      ),
    ).rejects.toMatchObject({ code: '25006' });
  });
});
