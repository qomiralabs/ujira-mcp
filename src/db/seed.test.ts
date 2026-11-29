// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The development seed against a real database, written as the app login so
// every policy, trigger and deferred check applies: it commits, it holds a
// payout in every status, running it again changes nothing, and each seeded
// project sees only its own rows.

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { isAccountAddress } from '../chain/stellar/addresses.js';
import { PAYOUT_STATUSES, RESERVED_STATUSES } from '../payouts/status.js';
import type { Database, ProjectContext } from './database.js';
import { entryPoints } from './repositories/entry-points.js';
import { mandates } from './repositories/mandates.js';
import { payouts } from './repositories/payouts.js';
import { receipts } from './repositories/receipts.js';
import { recipients } from './repositories/recipients.js';
import type { AccountParser } from './repositories/values.js';
import {
  DEV_SEED_ACCOUNTS,
  DEV_SEED_CONTRACTS,
  DEV_SEED_PLAN,
  seedDevelopment,
  seedMarkerPrefix,
  type SeedReport,
} from './seed.js';
import { databaseAsServiceRoles } from './testing/databases.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

// The check the product's adapter makes, checksum included.
const stellarAccounts: AccountParser = {
  parseAccount: (raw) => {
    const value = raw.trim();
    if (!isAccountAddress(value)) throw new Error('not an account address');
    return value;
  },
};

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let first: SeedReport;
let contexts: ReadonlyMap<string, ProjectContext>;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

// Every row of every table outside the system schemas, as the superuser sees
// it, so a second run that wrote, moved or touched anything, the job queue
// included, changes the digest.
async function snapshot(): Promise<Record<string, string>> {
  const tables = await admin.query<{ schema: string; name: string }>(
    `select n.nspname as schema, c.relname as name
       from pg_catalog.pg_class as c
       join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        and c.relkind in ('r', 'p')
      order by 1, 2`,
  );
  const digests: Record<string, string> = {};
  for (const { schema, name } of tables.rows) {
    const result = await admin.query<{ digest: string | null }>(
      `select md5(string_agg(t::text, '|' order by t::text)) as digest from "${schema}"."${name}" as t`,
    );
    digests[`${schema}.${name}`] = result.rows[0]?.digest ?? 'empty';
  }
  return digests;
}

async function countOf(sql: string): Promise<number> {
  const result = await admin.query<{ count: string }>(sql);
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  first = await seedDevelopment(db, stellarAccounts);
  const found = new Map<string, ProjectContext>();
  for (const project of DEV_SEED_PLAN.flatMap((principal) => principal.projects)) {
    const token = await db.unscoped((tx) =>
      entryPoints.authenticateToken(tx, seedMarkerPrefix(project.key)),
    );
    if (token === undefined) throw new Error(`no marker for ${project.key}`);
    found.set(project.key, { principalId: token.principalId, projectId: token.projectId });
  }
  contexts = found;
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

function contextOf(key: string): ProjectContext {
  const context = contexts.get(key);
  if (context === undefined) throw new Error(`no context for ${key}`);
  return context;
}

describe('the first run', () => {
  it('writes two principals and three projects', async () => {
    expect(first).toEqual({
      projectsCreated: 3,
      projectsFound: 0,
      principals: 2,
      projects: 3,
      mandates: 4,
      recipients: 8,
      payouts: 21,
    });
    expect(await countOf('select count(*) from ujira.principals')).toBe(2);
    expect(await countOf('select count(*) from ujira.projects')).toBe(3);
    expect(await countOf('select count(*) from ujira.mandates')).toBe(4);
    expect(await countOf('select count(*) from ujira.recipients')).toBe(8);
    expect(await countOf('select count(*) from ujira.payouts')).toBe(21);
    expect(contextOf('contractors').principalId).toBe(contextOf('bounties').principalId);
    expect(contextOf('creators').principalId).not.toBe(contextOf('contractors').principalId);
  });

  it('holds a payout in every status but the reserved ones', async () => {
    const result = await admin.query<{ status: string }>(
      'select distinct status from ujira.payouts order by 1',
    );
    const expected = PAYOUT_STATUSES.filter((status) => !RESERVED_STATUSES.includes(status));
    expect(result.rows.map((row) => row.status)).toEqual([...expected].sort());
  });

  it('issues a receipt for every finished payout and none for the rest', async () => {
    const finished = await countOf(
      `select count(*) from ujira.payouts
        where status in ('paid', 'blocked', 'rejected', 'cancelled', 'failed')`,
    );
    expect(await countOf('select count(*) from ujira.receipts')).toBe(finished);
    expect(
      await countOf(
        `select count(*) from ujira.payouts as p
          where not exists (select 1 from ujira.receipts as r where r.payout_id = p.id)
            and p.status in ('paid', 'blocked', 'rejected', 'cancelled', 'failed')`,
      ),
    ).toBe(0);
    expect(
      await countOf(
        `select count(*) from ujira.receipts
          where status = 'paid' and chain_receipt_ref not like 'ujira:tx:v1:stellar:testnet:%:0'`,
      ),
    ).toBe(0);
  });

  it('keeps leg states in step with their payouts', async () => {
    const result = await admin.query<{ payout: string; leg: string }>(
      `select distinct p.status as payout, l.status as leg
         from ujira.payouts as p join ujira.payout_legs as l on l.payout_id = p.id
        order by 1, 2`,
    );
    expect(result.rows).toEqual([
      { payout: 'approved', leg: 'planned' },
      { payout: 'blocked', leg: 'cancelled' },
      { payout: 'cancelled', leg: 'cancelled' },
      { payout: 'failed', leg: 'failed' },
      { payout: 'needs_attention', leg: 'submitted' },
      { payout: 'paid', leg: 'settled' },
      { payout: 'pending_approval', leg: 'planned' },
      { payout: 'queued', leg: 'planned' },
      { payout: 'rejected', leg: 'cancelled' },
      { payout: 'settling', leg: 'submitted' },
      { payout: 'submitting', leg: 'planned' },
    ]);
    // The split payout pays two wallets and the legs add up to it.
    expect(
      await countOf(
        `select count(*) from ujira.payouts as p
          where (select count(*) from ujira.payout_legs as l where l.payout_id = p.id) = 2`,
      ),
    ).toBe(1);
  });

  it('carries money as integer minor units of USDC at scale 7', async () => {
    const result = await admin.query<{ amount: string; asset: string; scale: number }>(
      'select amount::text as amount, asset, scale from ujira.payouts',
    );
    for (const row of result.rows) {
      expect(row.amount).toMatch(/^[1-9][0-9]*$/);
      expect(row).toMatchObject({ asset: 'USDC', scale: 7 });
    }
  });

  it('names only the placeholder addresses, each a valid strkey', async () => {
    const known = new Set<string>([
      ...Object.values(DEV_SEED_ACCOUNTS),
      ...Object.values(DEV_SEED_CONTRACTS),
    ]);
    const result = await admin.query<{ address: string }>(
      `select public_key as address from ujira.agent_keys
       union select contract_address from ujira.mandates
       union select agent_address from ujira.mandates
       union select principal_wallet from ujira.mandates
       union select destination_address from ujira.payout_methods
       union select destination_address from ujira.payout_legs
       union select wallet_address from ujira.members`,
    );
    expect(result.rows.length).toBeGreaterThan(0);
    for (const { address } of result.rows) expect(known.has(address)).toBe(true);
    for (const account of Object.values(DEV_SEED_ACCOUNTS)) {
      expect(isAccountAddress(account)).toBe(true);
    }
  });

  it('leaves the marker keys revoked, so none can sign a request in', async () => {
    expect(await countOf(`select count(*) from ujira.api_tokens where revoked_at is null`)).toBe(0);
  });
});

describe('a second run', () => {
  it('changes nothing', async () => {
    const before = await snapshot();
    const again = await seedDevelopment(db, stellarAccounts);
    expect(again).toEqual({ ...first, projectsCreated: 0, projectsFound: 3 });
    expect(await snapshot()).toEqual(before);
  });
});

describe('across tenants', () => {
  it('lets each project read only its own payouts', async () => {
    for (const [key, context] of contexts) {
      const page = await db
        .tenant(context)
        .transaction((tx) => payouts.list(tx, {}, { limit: 100 }));
      expect(page.items.length).toBeGreaterThan(0);
      for (const payout of page.items) expect(payout.projectId).toBe(context.projectId);
      const planned = DEV_SEED_PLAN.flatMap((principal) => principal.projects)
        .find((project) => project.key === key)
        ?.mandates.reduce((count, mandate) => count + mandate.payouts.length, 0);
      expect(page.items).toHaveLength(planned ?? -1);
    }
  });

  it('finds nothing of another principal by id and refuses a write into it', async () => {
    const acacia = contextOf('contractors');
    const baobab = contextOf('creators');
    const theirs = await db.tenant(baobab).transaction(async (tx) => ({
      payouts: (await payouts.list(tx, {}, { limit: 100 })).items,
      mandates: (await mandates.list(tx, { limit: 100 })).items,
    }));
    const theirMandate = theirs.mandates[0];
    if (theirMandate === undefined) throw new Error('the seed gave Baobab no mandate');
    await db.tenant(acacia).transaction(async (tx) => {
      for (const payout of theirs.payouts) {
        expect(await payouts.get(tx, payout.id)).toBeUndefined();
        expect(await receipts.forPayout(tx, payout.id)).toBeUndefined();
      }
      expect(await mandates.get(tx, theirMandate.id)).toBeUndefined();
    });
    expect(
      await codeOf(
        db.tenant(acacia).transaction((tx) =>
          recipients.create(tx, {
            mandateId: theirMandate.id,
            label: 'Intruder',
            recipientRef: 'ab'.repeat(32),
          }),
        ),
      ),
    ).toBe('23503');
  });

  it('shows a principal both of its projects and nothing of the other principal', async () => {
    const acacia = contextOf('contractors');
    const seen = await db
      .principal(acacia, 'app')
      .transaction((tx) => payouts.list(tx, {}, { limit: 100 }));
    const projectIds = new Set(seen.items.map((payout) => payout.projectId));
    expect(projectIds).toEqual(
      new Set([contextOf('contractors').projectId, contextOf('bounties').projectId]),
    );
  });
});
