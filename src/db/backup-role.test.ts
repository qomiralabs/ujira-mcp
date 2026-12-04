// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The nightly backup's login, ujira_backup. A dump is only as complete as
// what its login can read, and row level security hides rows without an
// error, so these hold it to every row of every table, and to nothing but
// reading. A new table that the backup could not read in full fails here,
// at migration time, rather than in the nightly job.

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { insertTenant } from './testing/admin-tenants.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');

let database: TestDatabase;
let client: pg.Client;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
});

afterAll(async () => {
  await client.end();
  await database.drop();
});

// Every table and sequence outside the system schemas.
const RELATIONS = `
  select c.oid, n.oid as schema_oid, n.nspname as schema,
         format('%I.%I', n.nspname, c.relname) as name, c.relkind::text as kind,
         c.relrowsecurity as rls
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p', 'S')
     and n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'
`;

describe('the backup login', () => {
  it('can read every table and sequence in the database', async () => {
    const { rows } = await client.query<{ name: string }>(
      `select name from (${RELATIONS}) as r
        where not has_schema_privilege('ujira_backup', r.schema_oid, 'USAGE')
           or not has_table_privilege('ujira_backup', r.oid, 'SELECT')
        order by 1`,
    );
    expect(rows).toEqual([]);
    // Not vacuous: the tenant tables, the ledger and the queue are all there.
    const counted = await client.query<{ schemas: string[] }>(
      `select array_agg(distinct schema::text order by schema::text) as schemas from (${RELATIONS}) as r`,
    );
    expect(counted.rows[0]?.schemas).toEqual(
      expect.arrayContaining(['graphile_worker', 'ops', 'public', 'ujira']),
    );
  });

  it('has a read policy on every table with row level security, apart from the job queue', async () => {
    // The queue's tables allow their owner alone; the backup copies their
    // definitions and not their jobs, and says so when it runs.
    const { rows } = await client.query<{ name: string }>(
      `select name from (${RELATIONS}) as r
        where r.rls and r.kind in ('r', 'p') and r.schema <> 'graphile_worker'
          and not exists (
            select from pg_policy p
             where p.polrelid = r.oid and p.polpermissive and p.polcmd in ('r', '*')
               and 'ujira_backup'::regrole = any(p.polroles)
               and pg_get_expr(p.polqual, p.polrelid) = 'true'
          )
        order by 1`,
    );
    expect(rows).toEqual([]);
    const restrictive = await client.query<{ policy: string }>(
      `select format('%s %s', p.polrelid::regclass, p.polname) as policy
         from pg_policy p
        where not p.polpermissive
          and ('ujira_backup'::regrole = any(p.polroles) or 0::oid = any(p.polroles))`,
    );
    expect(restrictive.rows).toEqual([]);
  });

  it('holds no right but reading tables, using their schemas and recording a stored backup', async () => {
    const { rows } = await client.query<{ grant: string }>(
      `with acls (object, acl) as (
         select format('relation %s', c.oid::regclass), c.relacl from pg_class c
         union all
         select format('schema %I', n.nspname), n.nspacl from pg_namespace n
         union all
         select format('function %s', p.oid::regprocedure), p.proacl from pg_proc p
         union all
         select format('type %s', t.oid::regtype), t.typacl from pg_type t
         union all
         select format('database %I', d.datname), d.datacl from pg_database d
         union all
         select format('default privileges of %s', pg_get_userbyid(d.defaclrole)), d.defaclacl
           from pg_default_acl d
       )
       select format('%s %s', a.object, x.privilege_type) as grant
         from acls a, aclexplode(a.acl) x
        where x.grantee = 'ujira_backup'::regrole
          and not (x.privilege_type = 'SELECT' and a.object not like 'schema %')
          and not (x.privilege_type = 'USAGE' and a.object like 'schema %')
        order by 1`,
    );
    // The one exception: the function that adds a row, timed by the server,
    // telling the service a backup was stored. It writes no table the login
    // holds a right on.
    expect(rows).toEqual([{ grant: 'function ops.record_backup_completion(bigint) EXECUTE' }]);
    const columns = await client.query<{ grant: string }>(
      `select format('%s.%s %s', table_name, column_name, privilege_type) as grant
         from information_schema.column_privileges
        where grantee = 'ujira_backup' and privilege_type <> 'SELECT'`,
    );
    expect(columns.rows).toEqual([]);
  });

  it('is a login of its own: no membership, no bypass, no admin rights, read only by default', async () => {
    const role = await client.query(
      `select rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb,
              rolreplication, rolconnlimit
         from pg_roles where rolname = 'ujira_backup'`,
    );
    expect(role.rows).toEqual([
      {
        rolcanlogin: true,
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolconnlimit: 3,
      },
    ]);
    const memberships = await client.query(
      `select pg_get_userbyid(roleid) as role from pg_auth_members
        where member = 'ujira_backup'::regrole`,
    );
    expect(memberships.rows).toEqual([]);
    const settings = await client.query<{ setting: string }>(
      `select unnest(setconfig) as setting from pg_db_role_setting
        where setrole = 'ujira_backup'::regrole and setdatabase = 0`,
    );
    expect(settings.rows.map((row) => row.setting)).toEqual(['default_transaction_read_only=on']);
  });

  it('reads the rows of every tenant and can write none', async () => {
    await insertTenant(client, 'backup tenant one');
    await insertTenant(client, 'backup tenant two');
    const all = await client.query<{ n: number }>('select count(*)::int as n from ujira.projects');
    await client.query('begin');
    try {
      await client.query('set local role ujira_backup');
      await client.query('set local row_security = on');
      const seen = await client.query<{ n: number }>(
        'select count(*)::int as n from ujira.projects',
      );
      expect(seen.rows[0]?.n).toBe(all.rows[0]?.n);
      expect(all.rows[0]?.n).toBeGreaterThanOrEqual(2);
      const refused = await client
        .query(`insert into ujira.principals (name) values ('not allowed')`)
        .then(
          () => 'written',
          (error: unknown) => (error as { code?: string }).code,
        );
      expect(refused).toBe('42501');
    } finally {
      await client.query('rollback');
    }
  });

  it('is given the read policy and the grant on a table made from the tenant template', async () => {
    await client.query('begin');
    try {
      await client.query('set local role ujira_owner');
      await client.query(
        'create table ujira.backup_probe (id uuid primary key, principal_id uuid not null, project_id uuid not null)',
      );
      await client.query(`select ujira.apply_tenant_policies('ujira.backup_probe')`);
      const policies = await client.query<{ name: string }>(
        `select polname as name from pg_policy
          where polrelid = 'ujira.backup_probe'::regclass order by 1`,
      );
      expect(policies.rows.map((row) => row.name)).toEqual([
        'backup_read',
        'owner_all',
        'tenant_insert',
        'tenant_read',
        'tenant_update',
      ]);
      const can = await client.query<{ can: boolean }>(
        `select has_table_privilege('ujira_backup', 'ujira.backup_probe', 'SELECT') as can`,
      );
      expect(can.rows).toEqual([{ can: true }]);
    } finally {
      await client.query('rollback');
    }
  });
});
