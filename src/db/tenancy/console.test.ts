// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The console store matrix. Two principals with two projects each, every one
// with a console mandate that has recipient names and a receipt, and a mandate
// the console never registered. Every console method runs as A's first project
// against B's rows and A's other project, and must find nothing, refuse the
// write, or land it in A's own project.

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import {
  consoleMandates,
  receiptLog,
  type ReceiptLogEntry,
} from '../repositories/console-store.js';
import { mandates } from '../repositories/mandates.js';
import { testAccount, testAccounts, testContract } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import type { Schema } from '../schema.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.console;

const TASK = 'task-1';

type Tx = Kysely<Schema>;

interface Rows {
  readonly context: ProjectContext;
  /** Registered with the console, with names and a receipt. */
  readonly mandateId: string;
  /** A mandate of the project the console never registered. */
  readonly spareMandateId: string;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: { first: Rows; second: Rows };
let b: { first: Rows; second: Rows };

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

function entry(over: Partial<ReceiptLogEntry> = {}): ReceiptLogEntry {
  const at = new Date('2026-11-29T10:00:00Z');
  return {
    taskId: TASK,
    principalWallet: testAccount(),
    agent: testAccount(),
    network: 'testnet',
    recipient: 'alice',
    destination: testAccount(),
    amount: 25_000_000n,
    asset: 'USDC',
    rail: 'stellar.wallet',
    outcome: 'paid',
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

async function mandate(tx: Tx): Promise<string> {
  const row = await mandates.create(
    tx,
    {
      name: 'Console',
      network: 'stellar:testnet',
      contractAddress: testContract(),
      asset: 'USDC',
      scale: 7,
      agent: { address: testAccount() },
      principalWallet: testAccount(),
    },
    testAccounts,
  );
  return row.id;
}

async function rows(context: ProjectContext): Promise<Rows> {
  return db.tenant(context).transaction(async (tx) => {
    const mandateId = await mandate(tx);
    const spareMandateId = await mandate(tx);
    await consoleMandates.register(tx, { mandateId, kind: 'registry' });
    await consoleMandates.setRecipients(tx, mandateId, [{ label: context.projectId }]);
    await receiptLog.upsert(tx, mandateId, entry());
    return { context, mandateId, spareMandateId };
  });
}

async function world(name: string) {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

const asA = async <T>(work: (tx: Tx) => Promise<T>): Promise<T> =>
  db.tenant(a.first.context).transaction(work);
// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

// Each console row and receipt as the superuser sees it, so a write that
// slipped past the policies shows as a change.
async function stored(): Promise<string> {
  const result = await admin.query<{ digest: string | null }>(
    `select md5(coalesce((select string_agg(md5(t::text), '' order by md5(t::text))
                            from ujira.console_mandates t), '')
             || coalesce((select string_agg(md5(t::text), '' order by md5(t::text))
                            from ujira.receipt_log t), '')) as digest`,
  );
  return result.rows[0]?.digest ?? '';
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

const cases: Record<string, () => Promise<void>> = {
  'consoleMandates.register': async () => {
    const before = await stored();
    for (const other of foreign()) {
      // Already the console's in another tenant: the mandate's key refuses it.
      expect(
        await codeOf(
          asA(async (tx) =>
            consoleMandates.register(tx, { mandateId: other.mandateId, kind: 'registry' }),
          ),
        ),
      ).toBe('23505');
      // Not yet the console's: the tenant key to the mandate refuses it.
      expect(
        await codeOf(
          asA(async (tx) =>
            consoleMandates.register(tx, { mandateId: other.spareMandateId, kind: 'registry' }),
          ),
        ),
      ).toBe('23503');
    }
    expect(await stored()).toBe(before);
  },
  'consoleMandates.get': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => consoleMandates.get(tx, other.mandateId))).toBeUndefined();
    }
    expect(await asA(async (tx) => consoleMandates.get(tx, a.first.mandateId))).toMatchObject({
      kind: 'registry',
      recipients: [{ label: a.first.context.projectId }],
    });
  },
  'consoleMandates.setRecipients': async () => {
    const before = await stored();
    for (const other of foreign()) {
      expect(
        await asA(async (tx) =>
          consoleMandates.setRecipients(tx, other.mandateId, [{ label: 'planted' }]),
        ),
      ).toBe(false);
    }
    expect(await stored()).toBe(before);
  },
  'receiptLog.upsert': async () => {
    const before = await stored();
    for (const other of foreign()) {
      for (const mandateId of [other.mandateId, other.spareMandateId]) {
        const planted = asA(async (tx) =>
          receiptLog.upsert(tx, mandateId, entry({ outcome: 'blocked', reason: 'planted' })),
        );
        expect(await codeOf(planted)).toBe('23503');
      }
    }
    expect(await stored()).toBe(before);
  },
  'receiptLog.find': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => receiptLog.find(tx, other.mandateId, TASK))).toBeUndefined();
    }
    expect(await asA(async (tx) => receiptLog.find(tx, a.first.mandateId, TASK))).toBeDefined();
  },
  'receiptLog.list': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => receiptLog.list(tx, other.mandateId))).toEqual([]);
    }
    const own = await asA(async (tx) => receiptLog.list(tx, a.first.mandateId));
    expect(own.map((r) => r.taskId)).toEqual([TASK]);
  },
  'receiptLog.count': async () => {
    // Four receipts are stored, one per project; A's first project sees its own.
    const all = await admin.query<{ count: string }>(
      'select count(*)::text as count from ujira.receipt_log',
    );
    expect(all.rows[0]?.count).toBe('4');
    expect(await asA(async (tx) => receiptLog.count(tx))).toBe(1);
  },
};

describe('console store across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
