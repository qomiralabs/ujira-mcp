// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The record of stored backups: the backup login adds a row through one
// function and can do nothing else with it, the app reads the newest time
// through another, the server dates every row, and rows past 90 days go as
// new ones arrive.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import type { Database } from '../database.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { opsCatalogProblems } from '../testing/ops-catalog.js';
import { backupCompletions } from './backups.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let db: Database;
let admin: pg.Client;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database, 2);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

beforeEach(async () => {
  await admin.query('truncate ops.backup_completions');
});

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

// As a role, for one transaction that is read only unless asked, as the
// backup login's sessions are.
async function as<T>(
  role: 'ujira_backup' | 'ujira_app',
  work: (client: pg.Client) => Promise<T>,
  mode: 'read only' | 'read write' = 'read write',
): Promise<T> {
  await admin.query(`begin ${mode}`);
  try {
    await admin.query(`set local role ${role}`);
    const result = await work(admin);
    await admin.query('commit');
    return result;
  } catch (error) {
    await admin.query('rollback');
    throw error;
  }
}

const newest = () => db.unscoped((tx) => backupCompletions.newest(tx));

describe('the backup record', () => {
  it('reads null before the first backup, then the time the server gave the newest', async () => {
    expect(await newest()).toBeNull();
    const before = Date.now();
    await as('ujira_backup', (c) => c.query('select ops.record_backup_completion(4096)'));
    const first = await newest();
    expect(first).toBeInstanceOf(Date);
    // The database's clock, which runs beside this one.
    expect(Math.abs((first?.getTime() ?? 0) - before)).toBeLessThan(60_000);
    const { rows } = await admin.query<{ bytes: string }>(
      'select bytes::text from ops.backup_completions',
    );
    expect(rows).toEqual([{ bytes: '4096' }]);
  });

  it('is written by the backup login only in a read write transaction, as its default is read only', async () => {
    const code = await codeOf(
      as('ujira_backup', (c) => c.query('select ops.record_backup_completion(1)'), 'read only'),
    );
    expect(code).toBe('25006');
    expect(await newest()).toBeNull();
  });

  it('refuses a size that is not positive', async () => {
    for (const bytes of ['0', '-1', 'null']) {
      const code = await codeOf(
        as('ujira_backup', (c) => c.query(`select ops.record_backup_completion(${bytes})`)),
      );
      expect(['23514', '23502']).toContain(code);
    }
  });

  it('gives the backup login no other way in, and the app no way to write', async () => {
    for (const statement of [
      'insert into ops.backup_completions (bytes) values (1)',
      'update ops.backup_completions set bytes = 2',
      'delete from ops.backup_completions',
      'select ops.newest_backup_completion()',
    ]) {
      expect(await codeOf(as('ujira_backup', (c) => c.query(statement))), statement).toBe('42501');
    }
    for (const statement of [
      'select ops.record_backup_completion(1)',
      'select * from ops.backup_completions',
      'insert into ops.backup_completions (bytes) values (1)',
    ]) {
      expect(await codeOf(as('ujira_app', (c) => c.query(statement))), statement).toBe('42501');
    }
  });

  it('drops rows past 90 days as a new one is recorded, and keeps the rest', async () => {
    await admin.query(
      `insert into ops.backup_completions (completed_at, bytes)
       values (now() - interval '91 days', 1), (now() - interval '89 days', 2)`,
    );
    await as('ujira_backup', (c) => c.query('select ops.record_backup_completion(3)'));
    const { rows } = await admin.query<{ bytes: string }>(
      'select bytes::text from ops.backup_completions order by completed_at',
    );
    expect(rows).toEqual([{ bytes: '2' }, { bytes: '3' }]);
  });

  it('is never changed once written', async () => {
    await as('ujira_backup', (c) => c.query('select ops.record_backup_completion(5)'));
    expect(await codeOf(admin.query('update ops.backup_completions set bytes = 6'))).toBeDefined();
  });

  it('keeps schema ops free of tenant and personal data', async () => {
    expect(await opsCatalogProblems(admin)).toEqual([]);
  });
});
