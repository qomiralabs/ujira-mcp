// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The fee sponsor's daily caps, per principal, per member and for the whole
// service, against a real database as the role the API runs as. The races
// are real ones, on two pools.

import { createHash, randomUUID } from 'node:crypto';

import { sql, type RawBuilder } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { insertMember, insertProject, insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { feeSponsorships, type SponsoredFeeReservation } from './fee-sponsorships.js';
import { RepositoryInputError } from './values.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const DAY = '2026-11-27';
const CAP = 1_000n;
// Out of the way unless a test is about them.
const WIDE = 1n << 40n;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let other: Database;

/** A tenant and the signed in wallet sending its transactions. */
interface Payer extends ProjectContext {
  readonly wallet: string;
}

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

async function tenant(): Promise<Payer> {
  const context = await insertTenant(admin, `fees-${randomUUID()}`);
  const { wallet } = await insertMember(admin, context.principalId);
  return { ...context, wallet };
}

/** Another project of the same principal, sent from by the same wallet. */
async function sibling(of: Payer): Promise<Payer> {
  return { ...of, projectId: await insertProject(admin, of.principalId, 'second') };
}

/** A principal of its own that the same wallet also belongs to. */
async function alsoIn(wallet: string): Promise<Payer> {
  const context = await insertTenant(admin, `fees-${randomUUID()}`);
  await insertMember(admin, context.principalId, { wallet });
  return { ...context, wallet };
}

async function reserve(
  who: Payer,
  maxFee: bigint,
  options: {
    hash?: string;
    day?: string;
    cap?: bigint;
    memberCap?: bigint;
    globalCap?: bigint;
    wallet?: string;
    on?: Database;
  } = {},
): Promise<SponsoredFeeReservation> {
  return (options.on ?? db).tenant(who).transaction(async (tx) =>
    feeSponsorships.reserve(tx, {
      innerTxHash: options.hash ?? txHash(),
      day: options.day ?? DAY,
      maxFee,
      dailyCap: options.cap ?? CAP,
      memberWallet: options.wallet ?? who.wallet,
      memberDailyCap: options.memberCap ?? WIDE,
      globalDailyCap: options.globalCap ?? WIDE,
    }),
  );
}

async function settle(who: Payer, hash: string, charged: bigint): Promise<boolean> {
  return db
    .tenant(who)
    .transaction(async (tx) => feeSponsorships.settle(tx, { innerTxHash: hash, charged }));
}

async function release(who: Payer, hash: string): Promise<boolean> {
  return db
    .tenant(who)
    .transaction(async (tx) => feeSponsorships.release(tx, { innerTxHash: hash }));
}

async function used(who: ProjectContext, day = DAY): Promise<string | undefined> {
  const found = await admin.query<{ used: string }>(
    'select used_stroops::text as used from ujira.fee_sponsor_days where principal_id = $1 and day = $2',
    [who.principalId, day],
  );
  return found.rows[0]?.used;
}

async function usedByMember(wallet: string, day = DAY): Promise<string | undefined> {
  const found = await admin.query<{ used: string }>(
    `select d.used_stroops::text as used
       from ujira.fee_sponsor_member_days as d
       join ujira.members as m on m.id = d.member_id
      where m.wallet_address = $1 and d.day = $2`,
    [wallet, day],
  );
  return found.rows[0]?.used;
}

async function usedByAll(day: string): Promise<string | undefined> {
  const found = await admin.query<{ used: string }>(
    'select used_stroops::text as used from ujira.fee_sponsor_global_days where day = $1',
    [day],
  );
  return found.rows[0]?.used;
}

async function rowOf(hash: string): Promise<{ status: string; charged: string | null }[]> {
  const found = await admin.query<{ status: string; charged: string | null }>(
    `select status, charged_stroops::text as charged
       from ujira.fee_sponsorships where inner_tx_hash = decode($1, 'hex')`,
    [hash],
  );
  return found.rows;
}

async function memberOf(hash: string): Promise<string | null | undefined> {
  const found = await admin.query<{ wallet: string | null }>(
    `select m.wallet_address as wallet
       from ujira.fee_sponsorships as s
       left join ujira.members as m on m.id = s.member_id
      where s.inner_tx_hash = decode($1, 'hex')`,
    [hash],
  );
  return found.rows[0]?.wallet;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function fieldOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RepositoryInputError) return error.field;
    throw error;
  }
  return undefined;
}

// A day of its own for each test that reads the service's total, which every
// other test in the file adds to.
let nextDay = 0;
function ownDay(): string {
  nextDay += 1;
  return new Date(Date.UTC(2030, 0, nextDay)).toISOString().slice(0, 10);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 4);
  other = databaseAsServiceRoles(roleUrls, database, 4);
});

afterAll(async () => {
  await other.close();
  await db.close();
  await admin.end();
  await database.drop();
});

describe('the daily cap', () => {
  it('reserves up to the cap and refuses past it without writing anything', async () => {
    const who = await tenant();
    expect(await reserve(who, 600n)).toEqual({ kind: 'reserved', used: 600n });
    expect(await reserve(who, 400n)).toEqual({ kind: 'reserved', used: 1_000n });
    const hash = txHash();
    expect(await reserve(who, 1n, { hash })).toEqual({
      kind: 'capped',
      cap: 'principal',
      used: 1_000n,
    });
    expect(await rowOf(hash)).toEqual([]);
    expect(await used(who)).toBe('1000');
    expect(await usedByMember(who.wallet)).toBe('1000');
  });

  it('is shared by every project of a principal', async () => {
    const first = await tenant();
    const second = await sibling(first);
    expect((await reserve(first, 700n)).kind).toBe('reserved');
    expect(await reserve(second, 400n)).toEqual({ kind: 'capped', cap: 'principal', used: 700n });
    expect(await reserve(second, 300n)).toEqual({ kind: 'reserved', used: 1_000n });
  });

  it('is separate for each principal and each day', async () => {
    const one = await tenant();
    const two = await tenant();
    expect((await reserve(one, 1_000n)).kind).toBe('reserved');
    expect(await reserve(two, 1_000n)).toEqual({ kind: 'reserved', used: 1_000n });
    expect(await reserve(one, 1_000n, { day: '2026-11-28' })).toEqual({
      kind: 'reserved',
      used: 1_000n,
    });
    expect(await reserve(one, 1n)).toEqual({ kind: 'capped', cap: 'principal', used: 1_000n });
  });

  it('counts one envelope once, however often it is retried', async () => {
    const who = await tenant();
    const hash = txHash();
    expect(await reserve(who, 800n, { hash })).toEqual({ kind: 'reserved', used: 800n });
    expect(await reserve(who, 800n, { hash })).toEqual({ kind: 'replay', used: 800n });
    expect(await used(who)).toBe('800');
    expect(await usedByMember(who.wallet)).toBe('800');
  });

  it('never lets racing reservations of one principal pass the cap together', async () => {
    const first = await tenant();
    const second = await sibling(first);
    const results = await Promise.all(
      Array.from({ length: 12 }, async (_unused, index) =>
        reserve(index % 2 === 0 ? first : second, 300n, { on: index % 3 === 0 ? other : db }),
      ),
    );
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(3);
    expect(results.filter((r) => r.kind === 'capped')).toHaveLength(9);
    expect(await used(first)).toBe('900');
  });
});

describe('the member cap', () => {
  it('counts one wallet across every principal it sends for, and refuses past it', async () => {
    const day = ownDay();
    const a = await tenant();
    const b = await alsoIn(a.wallet);
    const c = await alsoIn(a.wallet);
    const memberCap = 1_000n;
    expect(await reserve(a, 400n, { day, memberCap })).toEqual({ kind: 'reserved', used: 400n });
    expect(await reserve(b, 400n, { day, memberCap })).toEqual({ kind: 'reserved', used: 400n });
    const hash = txHash();
    // C has the whole of its own principal cap left, and still the member has not.
    expect(await reserve(c, 300n, { day, memberCap, hash })).toEqual({
      kind: 'capped',
      cap: 'member',
      used: 800n,
    });
    expect(await rowOf(hash)).toEqual([]);
    expect(await used(c, day)).toBe('0');
    expect(await usedByMember(a.wallet, day)).toBe('800');
    expect(await usedByAll(day)).toBe('800');
    expect(await reserve(c, 200n, { day, memberCap })).toEqual({ kind: 'reserved', used: 200n });
    expect(await usedByMember(a.wallet, day)).toBe('1000');
  });

  it('holds each wallet to its own total, even inside one principal', async () => {
    const day = ownDay();
    const a = await tenant();
    const { wallet: colleague } = await insertMember(admin, a.principalId, { role: 'admin' });
    expect((await reserve(a, 500n, { day, memberCap: 500n })).kind).toBe('reserved');
    expect(await reserve(a, 1n, { day, memberCap: 500n })).toMatchObject({ cap: 'member' });
    expect(await reserve(a, 400n, { day, memberCap: 500n, wallet: colleague })).toEqual({
      kind: 'reserved',
      used: 900n,
    });
    expect(await usedByMember(colleague, day)).toBe('400');
  });

  it('gives the member back what a settle or a release frees', async () => {
    const day = ownDay();
    const a = await tenant();
    const b = await alsoIn(a.wallet);
    const settled = txHash();
    const released = txHash();
    await reserve(a, 900n, { day, hash: settled });
    await reserve(b, 500n, { day, hash: released });
    expect(await usedByMember(a.wallet, day)).toBe('1400');
    expect(await settle(a, settled, 150n)).toBe(true);
    expect(await usedByMember(a.wallet, day)).toBe('650');
    expect(await usedByAll(day)).toBe('650');
    expect(await release(b, released)).toBe(true);
    expect(await usedByMember(a.wallet, day)).toBe('150');
    expect(await usedByAll(day)).toBe('150');
    // Neither moves twice.
    expect(await settle(a, settled, 1n)).toBe(false);
    expect(await release(b, released)).toBe(false);
    expect(await usedByMember(a.wallet, day)).toBe('150');
  });

  it('charges a released envelope sent again to whoever sends it this time', async () => {
    const day = ownDay();
    const a = await tenant();
    const { wallet: colleague } = await insertMember(admin, a.principalId, { role: 'admin' });
    const hash = txHash();
    await reserve(a, 300n, { day, hash });
    await release(a, hash);
    expect(await reserve(a, 300n, { day, hash, wallet: colleague })).toEqual({
      kind: 'reserved',
      used: 300n,
    });
    expect(await memberOf(hash)).toBe(colleague);
    expect(await usedByMember(a.wallet, day)).toBe('0');
    expect(await usedByMember(colleague, day)).toBe('300');
  });

  it('never lets racing reservations of one wallet across principals pass it together', async () => {
    const day = ownDay();
    const first = await tenant();
    const payers = [first, await alsoIn(first.wallet), await alsoIn(first.wallet)];
    const results = await Promise.all(
      Array.from({ length: 15 }, async (_unused, index) =>
        reserve(payers[index % 3] ?? first, 300n, {
          day,
          memberCap: 1_000n,
          on: index % 2 === 0 ? other : db,
        }),
      ),
    );
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(3);
    expect(results.filter((r) => r.kind === 'capped')).toHaveLength(12);
    expect(await usedByMember(first.wallet, day)).toBe('900');
    const perPrincipal = await Promise.all(
      payers.map(async (p) => BigInt((await used(p, day)) ?? '0')),
    );
    expect(perPrincipal.reduce((sum, n) => sum + n, 0n)).toBe(900n);
  });

  it("refuses a wallet that is not an active member of the context's principal", async () => {
    const a = await tenant();
    const b = await tenant();
    const { wallet: suspended } = await insertMember(admin, a.principalId, {
      role: 'developer',
      status: 'suspended',
    });
    // B's own member cannot be charged from A's context, nor can a stranger
    // or a suspended member, and nothing is written for any of them.
    for (const wallet of [b.wallet, suspended, `G${'A'.repeat(55)}`]) {
      const hash = txHash();
      expect(await fieldOf(reserve(a, 10n, { hash, wallet }))).toBe('memberWallet');
      expect(await rowOf(hash)).toEqual([]);
    }
    expect(await used(a)).toBeUndefined();
    expect(await usedByMember(b.wallet)).toBeUndefined();
  });
});

describe('the global cap', () => {
  it('counts every wallet and principal together, and refuses past it', async () => {
    const day = ownDay();
    const globalCap = 1_000n;
    const one = await tenant();
    const two = await tenant();
    const three = await tenant();
    expect((await reserve(one, 600n, { day, globalCap })).kind).toBe('reserved');
    expect((await reserve(two, 300n, { day, globalCap })).kind).toBe('reserved');
    const hash = txHash();
    expect(await reserve(three, 200n, { day, globalCap, hash })).toEqual({
      kind: 'capped',
      cap: 'global',
      used: 900n,
    });
    expect(await rowOf(hash)).toEqual([]);
    expect(await usedByMember(three.wallet, day)).toBe('0');
    expect(await usedByAll(day)).toBe('900');
    expect((await reserve(three, 100n, { day, globalCap })).kind).toBe('reserved');
  });

  it('never lets racing reservations of many principals pass it together', async () => {
    const day = ownDay();
    const payers = await Promise.all(Array.from({ length: 6 }, async () => tenant()));
    const results = await Promise.all(
      Array.from({ length: 18 }, async (_unused, index) => {
        const payer = payers[index % 6];
        if (payer === undefined) throw new Error('six payers');
        return reserve(payer, 250n, {
          day,
          globalCap: 1_000n,
          on: index % 2 === 0 ? other : db,
        });
      }),
    );
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(4);
    expect(results.filter((r) => r.kind === 'capped')).toHaveLength(14);
    expect(await usedByAll(day)).toBe('1000');
  });
});

describe('settling and releasing', () => {
  it('settles at what the network charged and gives the rest back to the day', async () => {
    const who = await tenant();
    const hash = txHash();
    await reserve(who, 900n, { hash });
    expect(await settle(who, hash, 150n)).toBe(true);
    expect(await rowOf(hash)).toEqual([{ status: 'settled', charged: '150' }]);
    expect(await used(who)).toBe('150');
    expect((await reserve(who, 850n)).kind).toBe('reserved');
    // A settled envelope sent again counts nothing more.
    expect(await reserve(who, 900n, { hash })).toEqual({ kind: 'replay', used: 1_000n });
  });

  it('never settles above the reservation, nor twice', async () => {
    const who = await tenant();
    const hash = txHash();
    await reserve(who, 200n, { hash });
    expect(await settle(who, hash, 999n)).toBe(true);
    expect(await settle(who, hash, 999n)).toBe(false);
    expect(await rowOf(hash)).toEqual([{ status: 'settled', charged: '200' }]);
    expect(await used(who)).toBe('200');
    expect(await usedByMember(who.wallet)).toBe('200');
  });

  it('releases what the network never took, and the same envelope can be reserved again', async () => {
    const who = await tenant();
    const hash = txHash();
    await reserve(who, 1_000n, { hash });
    expect(await release(who, hash)).toBe(true);
    expect(await release(who, hash)).toBe(false);
    expect(await rowOf(hash)).toEqual([{ status: 'released', charged: '0' }]);
    expect(await used(who)).toBe('0');
    expect(await reserve(who, 1_000n, { hash })).toEqual({ kind: 'reserved', used: 1_000n });
    expect(await rowOf(hash)).toEqual([{ status: 'reserved', charged: null }]);
  });

  it('finds nothing to settle or release for a hash it never reserved', async () => {
    const who = await tenant();
    const results = await db
      .tenant(who)
      .transaction(async (tx) => [
        await feeSponsorships.settle(tx, { innerTxHash: txHash(), charged: 1n }),
        await feeSponsorships.release(tx, { innerTxHash: txHash() }),
      ]);
    expect(results).toEqual([false, false]);
  });

  it('closes a reservation from before the member cap without touching the shared totals', async () => {
    const day = ownDay();
    const who = await tenant();
    const hash = txHash();
    // As the previous release wrote it: a reservation that names no member.
    await admin.query(
      'insert into ujira.fee_sponsor_days (principal_id, day, used_stroops) values ($1, $2, 500)',
      [who.principalId, day],
    );
    await admin.query(
      `insert into ujira.fee_sponsorships
         (principal_id, project_id, inner_tx_hash, day, max_fee_stroops)
       values ($1, $2, decode($3, 'hex'), $4, 500)`,
      [who.principalId, who.projectId, hash, day],
    );
    expect(await usedByAll(day)).toBeUndefined();
    expect(await settle(who, hash, 120n)).toBe(true);
    expect(await used(who, day)).toBe('120');
    expect(await usedByAll(day)).toBeUndefined();
    expect(await usedByMember(who.wallet, day)).toBeUndefined();
  });
});

describe('the tables', () => {
  it('refuse values no row can hold, by field', async () => {
    const who = await tenant();
    const refused = async (input: Partial<Parameters<typeof feeSponsorships.reserve>[1]>) =>
      fieldOf(
        db.tenant(who).transaction(async (tx) =>
          feeSponsorships.reserve(tx, {
            innerTxHash: txHash(),
            day: DAY,
            maxFee: 1n,
            dailyCap: CAP,
            memberWallet: who.wallet,
            memberDailyCap: CAP,
            globalDailyCap: CAP,
            ...input,
          }),
        ),
      );
    expect(await refused({ innerTxHash: 'AB'.repeat(32) })).toBe('innerTxHash');
    expect(await refused({ day: '27/11/2026' })).toBe('day');
    expect(await refused({ maxFee: 0n })).toBe('maxFee');
    expect(await refused({ maxFee: 1n << 63n })).toBe('maxFee');
    expect(await refused({ dailyCap: -1n })).toBe('dailyCap');
    expect(await refused({ memberWallet: 'not a wallet' })).toBe('memberWallet');
    expect(await refused({ memberWallet: '' })).toBe('memberWallet');
    expect(await refused({ memberDailyCap: -1n })).toBe('memberDailyCap');
    expect(await refused({ globalDailyCap: 1n << 63n })).toBe('globalDailyCap');
  });

  it('hold one row per envelope per project, by the unique constraint', async () => {
    const who = await tenant();
    const hash = txHash();
    await reserve(who, 10n, { hash });
    expect(
      await codeOf(
        db.tenant(who).transaction(async (tx) =>
          sql`
            insert into ujira.fee_sponsorships (
              principal_id, project_id, inner_tx_hash, day, max_fee_stroops
            ) values (
              ujira.current_principal_id(), ujira.current_project_id(),
              decode(${hash}, 'hex'), ${DAY}::date, 10
            )
          `.execute(tx),
        ),
      ),
    ).toBe('23505');
  });

  it('refuse a sponsorship charged to a member of another principal, by the key', async () => {
    const a = await tenant();
    const b = await tenant();
    const theirs = await admin.query<{ id: string }>(
      'select id from ujira.members where wallet_address = $1',
      [b.wallet],
    );
    const memberId = theirs.rows[0]?.id ?? randomUUID();
    expect(
      await codeOf(
        db.tenant(a).transaction(async (tx) =>
          sql`
            insert into ujira.fee_sponsorships (
              principal_id, project_id, inner_tx_hash, day, max_fee_stroops, member_id
            ) values (
              ujira.current_principal_id(), ujira.current_project_id(),
              decode(${txHash()}, 'hex'), ${DAY}::date, 10, ${memberId}::uuid
            )
          `.execute(tx),
        ),
      ),
    ).toBe('23503');
  });

  it('refuse a status change the machine does not have, and a charge without a settle', async () => {
    const who = await tenant();
    const hash = txHash();
    await reserve(who, 10n, { hash });
    await settle(who, hash, 5n);
    expect(
      await codeOf(
        db.tenant(who).transaction(async (tx) =>
          sql`
            update ujira.fee_sponsorships set status = 'reserved', charged_stroops = null
             where inner_tx_hash = decode(${hash}, 'hex')
          `.execute(tx),
        ),
      ),
    ).toBe('UJ004');
    const open = txHash();
    await reserve(who, 10n, { hash: open });
    expect(
      await codeOf(
        db.tenant(who).transaction(async (tx) =>
          sql`
            update ujira.fee_sponsorships set charged_stroops = 1
             where inner_tx_hash = decode(${open}, 'hex')
          `.execute(tx),
        ),
      ),
    ).toBe('23514');
  });

  it('let the app read but never write a day under the read only scope of every project', async () => {
    const who = await tenant();
    await reserve(who, 10n);
    const seen = await db.principal(who, 'app').transaction(async (tx) =>
      sql<{
        used: string;
      }>`select used_stroops::text as used from ujira.fee_sponsor_days`.execute(tx),
    );
    expect(seen.rows).toEqual([{ used: '10' }]);
    expect(
      await codeOf(
        db.principal(who, 'app').transaction(async (tx) =>
          feeSponsorships.reserve(tx, {
            innerTxHash: txHash(),
            day: '2026-12-01',
            maxFee: 1n,
            dailyCap: CAP,
            memberWallet: who.wallet,
            memberDailyCap: CAP,
            globalDailyCap: CAP,
          }),
        ),
      ),
    ).toBeDefined();
  });

  it('keep the shared totals out of reach of the app, except through the lock', async () => {
    const who = await tenant();
    await reserve(who, 10n);
    const asApp = async (statement: RawBuilder<unknown>) =>
      codeOf(db.tenant(who).transaction(async (tx) => statement.execute(tx)));
    expect(await asApp(sql`select * from ujira.fee_sponsor_member_days`)).toBe('42501');
    expect(await asApp(sql`select * from ujira.fee_sponsor_global_days`)).toBe('42501');
    expect(await asApp(sql`update ujira.fee_sponsor_global_days set used_stroops = 0`)).toBe(
      '42501',
    );
    expect(
      await asApp(sql`select ujira.fee_sponsor_shared_add(gen_random_uuid(), ${DAY}::date, -10)`),
    ).toBe('42501');
    // Under scope all the lock refuses, since nothing may be reserved there.
    expect(
      await codeOf(
        db
          .principal(who, 'app')
          .transaction(async (tx) =>
            sql`select * from ujira.fee_sponsor_shared_lock(${who.wallet}, ${DAY}::date)`.execute(
              tx,
            ),
          ),
      ),
    ).toBe('42501');
    // And outside any tenant it refuses as every policy does.
    expect(
      await codeOf(
        db.unscoped(async (tx) =>
          sql`select * from ujira.fee_sponsor_shared_lock(${who.wallet}, ${DAY}::date)`.execute(tx),
        ),
      ),
    ).toBe('UJ001');
  });
});
