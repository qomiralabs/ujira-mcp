// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The restore checks on a real database: a migrated one with tenants passes
// every check, and each check fails on the defect it is there for. The
// restore of a real backup, end to end, is the CI job `backups`.

import { readdirSync } from 'node:fs';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { MIGRATIONS_DIR } from './migrate.js';
import {
  dropRestore,
  prepareRestore,
  restoreTarget,
  rowCountsAt,
  runRestoreChecks,
  type RestoreCheck,
} from './restore-check.js';
import { insertTenant } from './testing/admin-tenants.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');
const FILES = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql'));

let database: TestDatabase;
let client: pg.Client;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
  await insertTenant(client, 'restore tenant one');
  await insertTenant(client, 'restore tenant two');
});

afterAll(async () => {
  await client.end();
  await database.drop();
});

function byName(checks: readonly RestoreCheck[]): Record<string, RestoreCheck> {
  return Object.fromEntries(checks.map((check) => [check.name, check]));
}

/** Runs the checks inside a transaction that is rolled back, after `damage`. */
async function checksAfter(damage: string[]): Promise<Record<string, RestoreCheck>> {
  await client.query('begin');
  try {
    for (const statement of damage) await client.query(statement);
    return byName((await runRestoreChecks(client, FILES, undefined)).checks);
  } finally {
    await client.query('rollback');
  }
}

describe('runRestoreChecks', () => {
  it('passes a migrated database with tenants, and its own counts', async () => {
    const counts = await rowCountsAt(database.url);
    const { checks } = await runRestoreChecks(client, FILES, counts);
    expect(checks.map((check) => [check.name, check.pass, check.lines?.length ?? 0])).toEqual([
      ['migrations', true, 0],
      ['tenant catalog', true, 0],
      ['tenant integrity', true, 0],
      ['row counts', true, Object.keys(counts).length],
      ['counts match the source', true, 0],
    ]);
    expect(byName(checks)['migrations']?.detail).toContain(
      `${String(FILES.length)} applied, latest ${FILES.at(-1)?.replace(/\.sql$/, '') ?? ''}`,
    );
  });

  it('fails the migrations when the backup holds one this checkout lacks', async () => {
    const checks = await checksAfter([
      `insert into public.ujira_migrations (name, run_on) values ('1999999999999_from_the_future', now())`,
    ]);
    expect(checks['migrations']?.pass).toBe(false);
    expect(checks['migrations']?.lines).toContain(
      'in the backup only (check out the release that made it): 1999999999999_from_the_future',
    );
  });

  it('fails tenant integrity on a row outside a project of its principal', async () => {
    // Foreign keys would refuse the row; with their triggers off, as a broken
    // restore could leave it, the check is what finds it.
    const checks = await checksAfter([
      'set local session_replication_role = replica',
      `insert into ujira.projects (principal_id, name) values (gen_random_uuid(), 'orphan')`,
    ]);
    expect(checks['tenant integrity']?.pass).toBe(false);
    expect(checks['tenant integrity']?.lines).toEqual(['ujira.projects: 1 row(s)']);
  });

  it('fails the catalog when a tenant table loses its row level security', async () => {
    const checks = await checksAfter(['alter table ujira.mandates no force row level security']);
    expect(checks['tenant catalog']?.pass).toBe(false);
    expect(checks['tenant catalog']?.lines).toContain(
      'ujira.mandates: row level security is not forced',
    );
  });

  it('fails the counts when a table differs from the source', async () => {
    const counts = await rowCountsAt(database.url);
    const { checks } = await runRestoreChecks(client, FILES, {
      ...counts,
      'ujira.principals': (counts['ujira.principals'] ?? 0) + 1,
    });
    const compared = byName(checks)['counts match the source'];
    expect(compared?.pass).toBe(false);
    expect(compared?.lines).toHaveLength(1);
  });
});

describe('prepareRestore and dropRestore', () => {
  const name = `ujira_restore_probe_${String(process.pid)}`;

  it('creates the roles a dump names and an empty database, refuses one that exists, and drops it', async () => {
    const target = restoreTarget({ RESTORE_TARGET_ADMIN_URL: adminUrl });
    const role = `restore_probe_role_${String(process.pid)}`;
    const sql = `ALTER TABLE public.t OWNER TO ${role};\nGRANT SELECT ON TABLE public.t TO ujira_app;\n`;
    try {
      expect(await prepareRestore(target, name, sql)).toBe(
        `the dump names 2 role(s), 1 created without login; database ${name} created`,
      );
      const made = await client.query<{ rolcanlogin: boolean }>(
        'select rolcanlogin from pg_roles where rolname = $1',
        [role],
      );
      expect(made.rows).toEqual([{ rolcanlogin: false }]);
      await expect(prepareRestore(target, name, sql)).rejects.toThrow(/exists already/);
      await expect(prepareRestore(target, 'ujira', sql)).rejects.toThrow(/must be named/);
    } finally {
      await dropRestore(target, name);
      await client.query(`drop role if exists ${client.escapeIdentifier(role)}`);
    }
    const left = await client.query('select 1 from pg_database where datname = $1', [name]);
    expect(left.rowCount).toBe(0);
  });
});
