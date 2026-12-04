// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the migration that records who added a payout method makes of rows
// written before it. The owner's API adds a wallet in the transaction that
// creates its recipient; a wallet saved through an invite comes later. Only
// the first may be taken for the owner's, so an unproven invite wallet stays
// unpaid until it is proven, and nothing that could be paid before stops.

import { readdirSync } from 'node:fs';

import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from './database.js';
import { MIGRATIONS_DIR, runMigrations } from './migrate.js';
import { mandates } from './repositories/mandates.js';
import { testAccount, testAccounts, testContract, testHex32 } from './testing/accounts.js';
import { insertTenant } from './testing/admin-tenants.js';
import { databaseAsServiceRoles } from './testing/databases.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

type Tx = Parameters<Parameters<ReturnType<Database['tenant']>['transaction']>[0]>[0];

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const MIGRATION = '1800000000043_payout_method_source_and_cap.sql';

let database: TestDatabase;
let admin: pg.Client;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url, { empty: true });
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
});

afterAll(async () => {
  await admin.end();
  await database.drop();
});

describe('the payout method source migration', () => {
  it('marks a wallet added with its recipient as the owner, and any later one as the recipient', async () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    const before = files.indexOf(MIGRATION);
    expect(before).toBeGreaterThan(0);
    await runMigrations({ databaseUrl: database.url, direction: 'up', count: before });

    const tenant: ProjectContext = await insertTenant(admin, 'Acme');
    const db: Database = databaseAsServiceRoles(roleUrls, database, 2);
    let ids: { owners: string; saved: string; proven: string };
    try {
      const mandate = await db.tenant(tenant).transaction(async (tx) =>
        mandates.create(
          tx,
          {
            name: 'Payroll',
            network: 'stellar:testnet',
            contractAddress: testContract(),
            asset: 'USDC',
            scale: 7,
            agent: { address: testAccount() },
            principalWallet: testAccount(),
          },
          testAccounts,
        ),
      );
      // Recipients too, since the schema here is from before labels were sealed.
      const insertRecipient = async (tx: Tx, label: string) =>
        tx
          .insertInto('ujira.recipients')
          .values({
            principal_id: tenant.principalId,
            project_id: tenant.projectId,
            mandate_id: mandate.id,
            label,
            recipient_ref: Buffer.from(testHex32(), 'hex'),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
      const person = (label: string) =>
        db.tenant(tenant).transaction(async (tx) => insertRecipient(tx, label));
      // Written as the code before the migration wrote them, without a source.
      const method = (recipientId: string, verified: boolean) =>
        db.tenant(tenant).transaction(async (tx) => {
          const row = await tx
            .insertInto('ujira.payout_methods')
            .values({
              principal_id: tenant.principalId,
              project_id: tenant.projectId,
              recipient_id: recipientId,
              method: 'stellar_wallet',
              destination_address: testAccount(),
              verified_at: verified ? sql<Date>`now()` : null,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          return row.id;
        });

      const owners = await db.tenant(tenant).transaction(async (tx) => {
        const ada = await insertRecipient(tx, 'Ada');
        const row = await tx
          .insertInto('ujira.payout_methods')
          .values({
            principal_id: tenant.principalId,
            project_id: tenant.projectId,
            recipient_id: ada.id,
            method: 'stellar_wallet',
            destination_address: testAccount(),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        return row.id;
      });
      const bo = await person('Bo');
      const cy = await person('Cy');
      ids = { owners, saved: await method(bo.id, false), proven: await method(cy.id, true) };
    } finally {
      await db.close();
    }

    await runMigrations({ databaseUrl: database.url, direction: 'up' });

    const rows = await admin.query<{ id: string; added_by: string; verified: boolean }>(
      `select id, added_by, verified_at is not null as verified
         from ujira.payout_methods where principal_id = $1`,
      [tenant.principalId],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(ids.owners)).toMatchObject({ added_by: 'owner', verified: false });
    expect(byId.get(ids.saved)).toMatchObject({ added_by: 'recipient', verified: false });
    // Still payable: its proof stands.
    expect(byId.get(ids.proven)).toMatchObject({ added_by: 'recipient', verified: true });
    expect(rows.rows).toHaveLength(3);
  }, 300_000);
});
