// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The erasure matrix. Two principals with two projects each, every one with a
// recipient holding an email and a wallet, and one recipient already erased.
// Every erasure method runs as A's first project against B's rows and A's
// other project, and must find nothing and change nothing.

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { recipientErasures } from '../repositories/erasure.js';
import { recipientPii, recipients } from '../repositories/recipients.js';
import { nonce, sealed, testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { payoutWorld } from '../testing/payout-fixture.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.erasure;

interface Rows {
  readonly context: ProjectContext;
  // Live, with an email and a wallet.
  readonly recipientId: string;
  readonly erasedRecipientId: string;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: { first: Rows; second: Rows };
let b: { first: Rows; second: Rows };

async function rows(context: ProjectContext): Promise<Rows> {
  const world = await payoutWorld(db, context);
  const erasedRecipientId = await db.tenant(context).transaction(async (tx) => {
    await recipientPii.setEmail(tx, world.recipientId, { ciphertext: sealed(5), nonce: nonce(6) });
    const gone = await recipients.create(tx, {
      mandateId: world.mandateId,
      label: 'Gone',
      recipientRef: testHex32(),
    });
    await recipientErasures.erase(tx, {
      recipientId: gone.id,
      requestedBy: 'principal',
      actor: { kind: 'system' },
    });
    return gone.id;
  });
  return { context, recipientId: world.recipientId, erasedRecipientId };
}

async function world(name: string) {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

const asA = async <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
  db.tenant(a.first.context).transaction(work);
// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

async function stateOf(recipientId: string) {
  const found = await admin.query<{
    label: string | null;
    sealed: string | null;
    status: string;
    erased_at: Date | null;
    emails: string;
    methods: string;
  }>(
    `select r.label, encode(r.label_ciphertext, 'hex') as sealed, r.status, r.erased_at,
            (select count(*) from ujira.recipient_pii p where p.recipient_id = r.id)::text as emails,
            (select count(*) from ujira.payout_methods m where m.recipient_id = r.id)::text as methods
       from ujira.recipients r where r.id = $1`,
    [recipientId],
  );
  return found.rows[0];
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
  'recipientErasures.erase': async () => {
    for (const other of foreign()) {
      const before = await stateOf(other.recipientId);
      const outcome = await asA(async (tx) =>
        recipientErasures.erase(tx, {
          recipientId: other.recipientId,
          requestedBy: 'principal',
          actor: { kind: 'system' },
        }),
      );
      expect(outcome).toEqual({ kind: 'not_found' });
      expect(await stateOf(other.recipientId)).toEqual(before);
      expect(before).toMatchObject({ status: 'active', erased_at: null, emails: '1' });
      // The label is sealed, and the same ciphertext is still there.
      expect(before?.sealed).toMatch(/^[0-9a-f]{34,}$/);
    }
    const ledger = await admin.query<{ principal_id: string; project_id: string }>(
      'select principal_id, project_id from ujira.recipient_erasures where recipient_id = any($1)',
      [foreign().map((other) => other.recipientId)],
    );
    expect(ledger.rows).toEqual([]);
  },
  'recipientErasures.get': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => recipientErasures.get(tx, other.erasedRecipientId)),
      ).toBeUndefined();
    }
    expect(
      await asA(async (tx) => recipientErasures.get(tx, a.first.erasedRecipientId)),
    ).toBeDefined();
  },
  'recipientErasures.list': async () => {
    const own = await asA(async (tx) => recipientErasures.list(tx, { limit: 100 }));
    expect(own.items.map((erasure) => erasure.recipientId)).toEqual([a.first.erasedRecipientId]);
  },
};

describe('erasure across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
