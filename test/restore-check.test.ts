// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The decisions of the restore that need no database: where it may restore
// to, which roles a dump needs, how the migrations compare with this
// checkout, and the report. The restore itself, from a real backup, is the
// CI job `backups`, and src/db/restore-check.test.ts runs the checks on a
// real database.

import { describe, expect, it } from 'vitest';

import {
  compareCounts,
  migrationStatus,
  restoreReport as report,
  RestoreRefusedError,
  restoreTarget,
  rolesInSchemaSql,
  stripColumnOptions,
} from '../src/db/index.js';

describe('restoreTarget', () => {
  const local = 'postgresql://postgres:scratch-not-secret@127.0.0.1:55432/postgres';

  it('takes a scratch server on this machine', () => {
    expect(restoreTarget({ RESTORE_TARGET_ADMIN_URL: local })).toEqual({
      host: '127.0.0.1',
      port: '55432',
      user: 'postgres',
      password: 'scratch-not-secret',
      remote: false,
    });
  });

  it('refuses a hosted database, whatever else is set', () => {
    for (const host of [
      'dpg-abc123-a.virginia-postgres.render.com',
      'dpg-abc123-a',
      'db.example.supabase.co',
      'roundhouse.proxy.rlwy.net',
    ]) {
      expect(
        () =>
          restoreTarget({
            RESTORE_TARGET_ADMIN_URL: `postgresql://u:p@${host}:5432/postgres`,
            RESTORE_ALLOW_REMOTE_HOST: host,
          }),
        host,
      ).toThrow(/hosted database/);
    }
  });

  it('refuses the host of any live database URL in the environment, by its setting', () => {
    expect(() =>
      restoreTarget({
        RESTORE_TARGET_ADMIN_URL: local,
        BACKUP_DATABASE_URL: 'postgresql://ujira_backup:x@127.0.0.1:5432/ujira',
      }),
    ).toThrow(
      new RestoreRefusedError(
        'RESTORE_TARGET_ADMIN_URL names the same host as BACKUP_DATABASE_URL; restore into a scratch server only',
      ),
    );
    expect(() =>
      restoreTarget({
        RESTORE_TARGET_ADMIN_URL: 'postgresql://u:p@db.internal.example:5432/postgres',
        RESTORE_ALLOW_REMOTE_HOST: 'db.internal.example',
        UJIRA_DB_APP_URL: 'postgresql://a:b@DB.internal.example:6432/ujira',
      }),
    ).toThrow(/same host as UJIRA_DB_APP_URL/);
  });

  it('takes another host only when RESTORE_ALLOW_REMOTE_HOST names it', () => {
    const remote = 'postgresql://u:p@scratch.example:5432/postgres';
    expect(() => restoreTarget({ RESTORE_TARGET_ADMIN_URL: remote })).toThrow(/not this machine/);
    expect(
      restoreTarget({
        RESTORE_TARGET_ADMIN_URL: remote,
        RESTORE_ALLOW_REMOTE_HOST: 'scratch.example',
      }).remote,
    ).toBe(true);
  });

  it('refuses a URL with a query or no password, and never repeats the URL', () => {
    expect(() => restoreTarget({ RESTORE_TARGET_ADMIN_URL: `${local}?sslmode=disable` })).toThrow(
      /no query/,
    );
    expect(() =>
      restoreTarget({ RESTORE_TARGET_ADMIN_URL: 'postgresql://postgres@127.0.0.1/postgres' }),
    ).toThrow(/login and its password/);
    try {
      restoreTarget({ RESTORE_TARGET_ADMIN_URL: 'mysql://u:hunter2-not-secret@127.0.0.1/x' });
    } catch (error) {
      expect(String(error)).not.toContain('hunter2');
    }
  });
});

describe('rolesInSchemaSql', () => {
  it('finds owners, grantees, policy roles and default privilege roles, and no built in role', () => {
    const sql = [
      'ALTER SCHEMA ujira OWNER TO ujira_owner;',
      'ALTER TABLE public.ujira_migrations OWNER TO "Render User";',
      'GRANT SELECT ON TABLE ujira.chains TO ujira_app;',
      'GRANT SELECT(id,expires_at),DELETE ON TABLE ujira.embed_sessions TO ujira_fn_embed_prune;',
      'REVOKE ALL ON FUNCTION ujira.touch() FROM PUBLIC;',
      'GRANT ALL ON SCHEMA public TO pg_database_owner;',
      'GRANT USAGE ON SCHEMA ujira_jobs TO ujira_app WITH GRANT OPTION;',
      'CREATE POLICY tenant_read ON ujira.payouts FOR SELECT TO ujira_app, ujira_worker, ujira_reader USING ((principal_id = ujira.current_principal_id()));',
      'CREATE POLICY backup_read ON ujira.payouts FOR SELECT TO ujira_backup USING (true);',
      'CREATE POLICY tenant_insert ON ujira.payouts FOR INSERT TO ujira_app WITH CHECK (true);',
      'ALTER DEFAULT PRIVILEGES FOR ROLE ujira_worker IN SCHEMA graphile_worker GRANT SELECT ON TABLES TO ujira_backup;',
    ].join('\n');
    expect(rolesInSchemaSql(sql)).toEqual([
      'Render User',
      'ujira_app',
      'ujira_backup',
      'ujira_fn_embed_prune',
      'ujira_owner',
      'ujira_reader',
      'ujira_worker',
    ]);
  });
});

describe('migrationStatus', () => {
  const files = ['1800000000000_a.sql', '1800000000001_b.sql', '1800000000049_backup_role.sql'];

  it('names the latest, the ones the backup predates, and the ones this checkout lacks', () => {
    expect(migrationStatus(['1800000000000_a', '1800000000001_b'], files)).toEqual({
      latest: '1800000000001_b',
      applied: 2,
      pending: ['1800000000049_backup_role'],
      unknown: [],
    });
    expect(migrationStatus(['1800000000000_a', '1800000000050_new'], files).unknown).toEqual([
      '1800000000050_new',
    ]);
  });
});

describe('compareCounts', () => {
  it('reports every table that differs, and leaves the queue jobs and the backup record out', () => {
    expect(
      compareCounts(
        {
          'ujira.payouts': 3,
          'ujira.receipts': 2,
          'graphile_worker._private_jobs': 5,
          'graphile_worker.migrations': 19,
          // Written by the backup after its dump, so always one ahead.
          'ops.backup_completions': 1,
        },
        {
          'ujira.payouts': 3,
          'ujira.receipts': 1,
          'graphile_worker._private_jobs': 0,
          'graphile_worker.migrations': 19,
          'ujira.extra': 0,
          'ops.backup_completions': 0,
        },
      ),
    ).toEqual([
      'ujira.extra: absent in the source, 0 restored',
      'ujira.receipts: 2 in the source, 1 restored',
    ]);
  });
});

describe('report', () => {
  it('passes only when every check passes, and shows each phase in milliseconds', () => {
    const base = {
      key: 'postgres/ujira-20261204T031700Z.dump.age',
      bytes: '1234',
      database: 'ujira_restore_20261204',
      timings: [
        ['download', 120],
        ['total', 4000],
      ] as [string, number][],
    };
    const good = report({
      ...base,
      checks: [
        { name: 'migrations', pass: true, detail: '49 applied' },
        { name: 'row counts', pass: true, detail: '2 tables', lines: ['ujira.a 1', 'ujira.b 2'] },
      ],
    });
    expect(good.pass).toBe(true);
    expect(good.text).toContain('  download    120');
    expect(good.text).toContain('      ujira.b 2');
    expect(good.text.trimEnd().endsWith('RESULT: PASS')).toBe(true);
    const bad = report({
      ...base,
      checks: [
        { name: 'tenant integrity', pass: false, detail: '1 table', lines: ['ujira.x: 2 row(s)'] },
      ],
    });
    expect(bad.pass).toBe(false);
    expect(bad.text).toContain('FAIL');
    expect(bad.text).toContain('ujira.x: 2 row(s)');
    expect(bad.text.trimEnd().endsWith('RESULT: FAIL')).toBe(true);
    expect(report({ ...base, checks: [] }).pass).toBe(false);
  });
});

describe('stripColumnOptions', () => {
  const statement = (options: string) =>
    `ALTER TABLE ONLY graphile_worker._private_jobs ALTER COLUMN id SET (${options});`;

  it('leaves out an option a standard Postgres does not know, and names it', () => {
    expect(stripColumnOptions(statement('pg_attver=16242142472'))).toEqual({
      line: null,
      leftOut: ['pg_attver=16242142472 of graphile_worker._private_jobs.id'],
    });
  });

  it('keeps the options every Postgres knows, beside one it leaves out', () => {
    expect(stripColumnOptions(statement('n_distinct=-0.5, pg_attver=16242142472'))).toEqual({
      line: statement('n_distinct=-0.5'),
      leftOut: ['pg_attver=16242142472 of graphile_worker._private_jobs.id'],
    });
    const known = statement('n_distinct=100, n_distinct_inherited=-1');
    expect(stripColumnOptions(known)).toEqual({ line: known, leftOut: [] });
  });

  it('reads quoted names and quoted values as pg_dump writes them', () => {
    const quoted =
      'ALTER TABLE ONLY "Odd schema"."my table" ALTER COLUMN "Some Col" SET (pg_attver=\'1, 2\', n_distinct=3);';
    expect(stripColumnOptions(quoted)).toEqual({
      line: 'ALTER TABLE ONLY "Odd schema"."my table" ALTER COLUMN "Some Col" SET (n_distinct=3);',
      leftOut: ['pg_attver=\'1, 2\' of "Odd schema"."my table"."Some Col"'],
    });
  });

  it('passes every other line through untouched, so any other error still stops the restore', () => {
    for (const line of [
      'CREATE TABLE graphile_worker._private_jobs (',
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN id SET DEFAULT gen_random_uuid();',
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN id SET STATISTICS 500;',
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN note SET STORAGE EXTERNAL;',
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN id RESET (n_distinct);',
      'ALTER TABLE ujira.payouts SET (fillfactor=70);',
      // Not the shape pg_dump writes, so it is not ours to change: the
      // server says what is wrong with it.
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN id SET (pg_attver);',
      'ALTER TABLE ONLY ujira.payouts ALTER COLUMN id SET (pg_attver=1) ; -- trailing',
      '',
      '-- ALTER TABLE ONLY x ALTER COLUMN y SET (pg_attver=1);',
    ]) {
      expect(stripColumnOptions(line), line).toEqual({ line, leftOut: [] });
    }
  });
});
