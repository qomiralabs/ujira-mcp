// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The label backfill against a real database: rows written the way the
// release before sealed labels wrote them, sealed in batches that resume,
// checked row by row, never waiting on a row in use, and never logged.

import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { createRecipientLabelProtector } from '../keys/recipient-labels.js';
import { createSealer } from '../keys/sealer.js';
import type { FullDatabaseConfig } from './config.js';
import type { Database, ProjectContext } from './database.js';
import { runLabelBackfill, verifyLabels, type LabelBackfillOptions } from './label-backfill.js';
import { mandates } from './repositories/mandates.js';
import type { RecipientLabelProtector } from './repositories/recipient-labels.js';
import { recipients } from './repositories/recipients.js';
import { testAccount, testAccounts, testContract, testHex32 } from './testing/accounts.js';
import { insertTenant } from './testing/admin-tenants.js';
import { databaseAsServiceRoles, testDatabaseConfig } from './testing/databases.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const NAMES = ['Wanjiru Kamau', 'Kofi Mensah', 'Zainab Bello', 'Ngozi Okafor', 'Tunde Bakare'];

let database: TestDatabase;
let admin: pg.Client;
let config: FullDatabaseConfig;
let labels: RecipientLabelProtector;
let db: Database;
let lines: string[];

const sealer = createSealer(randomBytes(32).toString('base64'));
const firstKey = { version: 1, key: randomBytes(32) };

async function makeMandate(tenant: ProjectContext): Promise<string> {
  const made = await db.tenant(tenant).transaction(async (tx) =>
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
  return made.id;
}

// A row as the release before sealed labels wrote it.
async function plainRow(tenant: ProjectContext, mandateId: string, label: string): Promise<string> {
  const made = await admin.query<{ id: string }>(
    `insert into ujira.recipients (principal_id, project_id, mandate_id, label, recipient_ref)
     values ($1, $2, $3, $4, $5) returning id`,
    [tenant.principalId, tenant.projectId, mandateId, label, Buffer.from(testHex32(), 'hex')],
  );
  const id = made.rows[0]?.id;
  if (id === undefined) throw new Error('no row');
  return id;
}

function options(overrides: Partial<LabelBackfillOptions> = {}): LabelBackfillOptions {
  return { labels, log: (line) => lines.push(line), ...overrides };
}

async function plainLeft(): Promise<number> {
  const counted = await admin.query<{ count: string }>(
    'select count(*)::text as count from ujira.recipients where label is not null',
  );
  return Number.parseInt(counted.rows[0]?.count ?? '0', 10);
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  config = testDatabaseConfig(roleUrls, database);
  labels = createRecipientLabelProtector({ sealer, current: firstKey });
  db = databaseAsServiceRoles(roleUrls, database, 2, { recipientLabels: labels });
});

beforeEach(async () => {
  // The backfill walks every tenant, so each test starts from no recipients.
  await admin.query('delete from ujira.recipients');
  lines = [];
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('the label backfill', () => {
  it('seals every plain label in batches, resumes where a stopped run left off, and reads back the same names', async () => {
    const a = await insertTenant(admin, 'Acme');
    const b = await insertTenant(admin, 'Globex');
    const aMandate = await makeMandate(a);
    const bMandate = await makeMandate(b);
    const ids = new Map<string, { tenant: ProjectContext; label: string }>();
    for (const [i, label] of NAMES.entries()) {
      const tenant = i % 2 === 0 ? a : b;
      ids.set(await plainRow(tenant, i % 2 === 0 ? aMandate : bMandate, label), { tenant, label });
    }

    const dry = await runLabelBackfill(config, options({ dryRun: true }));
    expect(dry.remaining).toBe(5);
    expect(await plainLeft()).toBe(5);

    // A run that stops after one batch, as one killed part way would.
    const started = await runLabelBackfill(config, options({ batchSize: 2, maxBatches: 1 }));
    expect(started).toMatchObject({ sealed: 2, batches: 1, remaining: 3 });
    expect(await plainLeft()).toBe(3);

    const resumed = await runLabelBackfill(config, options({ batchSize: 2 }));
    expect(resumed).toMatchObject({ sealed: 3, conflicts: 0, unreadable: 0, remaining: 0 });
    expect(await plainLeft()).toBe(0);

    // Run again, it finds nothing to do.
    expect(await runLabelBackfill(config, options())).toMatchObject({ sealed: 0, remaining: 0 });

    for (const [id, { tenant, label }] of ids) {
      const read = await db.tenant(tenant).transaction(async (tx) => recipients.get(tx, id));
      expect(read?.label).toBe(label);
    }
    // Found by the hash now, in any case.
    const kofi = [...ids].find(([, v]) => v.label === 'Kofi Mensah');
    expect(
      (
        await db
          .tenant(b)
          .transaction(async (tx) => recipients.findByLabel(tx, bMandate, 'KOFI MENSAH'))
      )?.id,
    ).toBe(kofi?.[0]);

    expect(await verifyLabels(config, options())).toEqual({
      rows: 5,
      plain: 0,
      stale: 0,
      failed: 0,
    });
  });

  it('leaves a row whose label clashes in case with a sealed one, and says which', async () => {
    const a = await insertTenant(admin, 'Acme');
    const mandate = await makeMandate(a);
    // The release before wrote Ada while this one had already sealed ADA.
    await db
      .tenant(a)
      .transaction(async (tx) =>
        recipients.create(tx, { mandateId: mandate, label: 'ADA', recipientRef: testHex32() }),
      );
    const clash = await plainRow(a, mandate, 'Ada');
    const report = await runLabelBackfill(config, options());
    expect(report).toMatchObject({ sealed: 0, conflicts: 1, remaining: 1 });
    expect(lines.join('\n')).toContain(`recipient ${clash} has a label another recipient`);
    // Left exactly as it was, for a person to resolve.
    const row = await admin.query<{ label: string | null }>(
      'select label from ujira.recipients where id = $1',
      [clash],
    );
    expect(row.rows[0]?.label).toBe('Ada');
  });

  it('leaves a row whose sealed label its keys do not open, and says which', async () => {
    const a = await insertTenant(admin, 'Acme');
    const mandate = await makeMandate(a);
    const made = [];
    for (const label of ['Bo', 'Cy']) {
      made.push(
        await db
          .tenant(a)
          .transaction(async (tx) =>
            recipients.create(tx, { mandateId: mandate, label, recipientRef: testHex32() }),
          ),
      );
    }
    const [bo, cy] = made;
    // Cy's sealed label copied onto Bo's row, where it is bound to another id.
    await admin.query(
      `update ujira.recipients as r
          set label_ciphertext = s.label_ciphertext, label_nonce = s.label_nonce
         from ujira.recipients as s
        where r.id = $1 and s.id = $2`,
      [bo?.id, cy?.id],
    );
    const rotated = createRecipientLabelProtector({
      sealer,
      current: { version: 2, key: randomBytes(32) },
      previous: firstKey,
    });
    const report = await runLabelBackfill(config, options({ labels: rotated }));
    expect(report).toMatchObject({ sealed: 1, unreadable: 1, remaining: 1 });
    expect(lines.join('\n')).toContain(`recipient ${String(bo?.id)} holds a sealed label`);
    expect(await verifyLabels(config, options({ labels: rotated }))).toMatchObject({
      stale: 1,
      failed: 0,
    });
  });

  it('rehashes every row under a new hash key, and verify counts rows left on the old one', async () => {
    const a = await insertTenant(admin, 'Acme');
    const mandate = await makeMandate(a);
    for (const label of NAMES) {
      await db
        .tenant(a)
        .transaction(async (tx) =>
          recipients.create(tx, { mandateId: mandate, label, recipientRef: testHex32() }),
        );
    }
    const rotated = createRecipientLabelProtector({
      sealer,
      current: { version: 2, key: randomBytes(32) },
      previous: firstKey,
    });
    expect(await verifyLabels(config, options({ labels: rotated }))).toMatchObject({
      rows: 5,
      stale: 5,
    });
    const report = await runLabelBackfill(config, options({ labels: rotated, batchSize: 3 }));
    expect(report).toMatchObject({ sealed: 5, remaining: 0 });
    expect(await verifyLabels(config, options({ labels: rotated }))).toEqual({
      rows: 5,
      plain: 0,
      stale: 0,
      failed: 0,
    });
    const versions = await admin.query<{ v: string }>(
      'select distinct label_key_version::text as v from ujira.recipients',
    );
    expect(versions.rows).toEqual([{ v: '2' }]);
  });

  it('skips a row another transaction holds rather than waiting on it, and seals it on the next run', async () => {
    const a = await insertTenant(admin, 'Acme');
    const mandate = await makeMandate(a);
    const held = await plainRow(a, mandate, 'Held');
    await plainRow(a, mandate, 'Free');
    const other = new pg.Client({ connectionString: database.url });
    await other.connect();
    try {
      await other.query('begin');
      await other.query('select id from ujira.recipients where id = $1 for update', [held]);
      const started = Date.now();
      const report = await runLabelBackfill(config, options());
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(report).toMatchObject({ sealed: 1, remaining: 1 });
      await other.query('commit');
    } finally {
      await other.end();
    }
    expect(await runLabelBackfill(config, options())).toMatchObject({ sealed: 1, remaining: 0 });
  });

  it('never writes a label to its log', async () => {
    const a = await insertTenant(admin, 'Acme');
    const mandate = await makeMandate(a);
    for (const label of NAMES) await plainRow(a, mandate, label);
    await runLabelBackfill(config, options({ dryRun: true }));
    await runLabelBackfill(config, options({ batchSize: 2 }));
    await verifyLabels(config, options());
    expect(lines.length).toBeGreaterThan(3);
    const logged = lines.join('\n').toLowerCase();
    for (const label of NAMES) {
      for (const part of label.toLowerCase().split(' ')) expect(logged).not.toContain(part);
    }
  });

  it('refuses a batch size it cannot use', async () => {
    await expect(runLabelBackfill(config, options({ batchSize: 0 }))).rejects.toMatchObject({
      code: 'BATCH_SIZE',
    });
    await expect(runLabelBackfill(config, options({ batchSize: 1001 }))).rejects.toMatchObject({
      code: 'BATCH_SIZE',
    });
  });
});
