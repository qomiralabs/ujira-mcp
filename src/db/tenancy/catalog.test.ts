// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The catalog test. Every table in schema ujira is a tenant table unless it is
// listed as reference data or sealed, and a tenant table must have its tenant
// columns, forced row level security, the tenant policies and the composite
// tenant key. The migrated schema must pass. Each rule is then broken on its
// own by a fixture table, and a fixture migration adds a tenant table without
// policies through the real migration runner, to show the check fails the
// way a careless migration would make it fail.

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { MIGRATIONS_DIR, runMigrations } from '../migrate.js';
import { insertTenant } from '../testing/admin-tenants.js';
import {
  CATALOG_EXCEPTIONS,
  catalogProblems,
  SEALED_TABLES,
  TENANT_COLUMNS,
} from '../testing/catalog.js';
import { createTestDatabase, roleUrl, type TestDatabase } from '../testing/harness.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let migrated: TestDatabase;
let fixtures: TestDatabase;
let fixtureClient: pg.Client;
let fixtureProblems: string[];

// The fixtures that belong to a whole principal, named the way the real ones
// are in TENANT_COLUMNS.
const ROOTS = {
  ...TENANT_COLUMNS,
  'ujira.fixture_wide': { principal: 'principal_id', project: null },
  'ujira.fixture_wide_open': { principal: 'principal_id', project: null },
};

const TO_PROJECT =
  'foreign key (principal_id, project_id) references ujira.projects (principal_id, id)';

// Tenant tables built the way every migration builds one: as the owner, with
// a key to their parent, the policy template applied and the app granted what
// it needs.
const COMPLIANT = `
  set role ujira_owner;
  create table ujira.fixture_parent (
    principal_id uuid not null,
    project_id uuid not null,
    id bigint generated always as identity,
    primary key (principal_id, project_id, id),
    ${TO_PROJECT}
  );
  select ujira.apply_tenant_policies('ujira.fixture_parent');
  grant select, insert, update on ujira.fixture_parent to ujira_app;
  grant select on ujira.fixture_parent to ujira_reader;
  create table ujira.fixture_child (
    principal_id uuid not null,
    project_id uuid not null,
    parent_id bigint not null,
    foreign key (principal_id, project_id, parent_id)
      references ujira.fixture_parent (principal_id, project_id, id)
  );
  select ujira.apply_tenant_policies('ujira.fixture_child');
  create table ujira.fixture_narrowed (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_narrowed');
  create policy narrow on ujira.fixture_narrowed as restrictive for select to ujira_app using (true);
  create table ujira.fixture_wide (
    principal_id uuid not null references ujira.principals (id),
    day date not null,
    primary key (principal_id, day)
  );
  alter table ujira.fixture_wide enable row level security;
  alter table ujira.fixture_wide force row level security;
  create policy tenant_read on ujira.fixture_wide for select to ujira_app, ujira_reader
    using (principal_id = ujira.current_principal_id());
  create policy tenant_insert on ujira.fixture_wide for insert to ujira_app
    with check (principal_id = ujira.current_principal_id() and ujira.current_project_id() is not null);
  create policy tenant_update on ujira.fixture_wide for update to ujira_app
    using (principal_id = ujira.current_principal_id())
    with check (principal_id = ujira.current_principal_id() and not ujira.project_scope_all());
  grant select, insert, update on ujira.fixture_wide to ujira_app;
  reset role;
`;

// One table per rule, each breaking only that rule.
const BROKEN = `
  set role ujira_owner;
  create table ujira.fixture_no_rls (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_no_rls');
  alter table ujira.fixture_no_rls no force row level security;
  alter table ujira.fixture_no_rls disable row level security;
  create table ujira.fixture_not_forced (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_not_forced');
  alter table ujira.fixture_not_forced no force row level security;
  create table ujira.fixture_nullable (principal_id uuid, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_nullable');
  create table ujira.fixture_untenanted (id bigint);
  alter table ujira.fixture_untenanted enable row level security;
  alter table ujira.fixture_untenanted force row level security;
  create table ujira.fixture_delete (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_delete');
  grant delete on ujira.fixture_delete to ujira_app;
  create table ujira.fixture_loose_child (
    principal_id uuid not null,
    project_id uuid not null,
    parent_principal uuid not null,
    parent_project uuid not null,
    parent_id bigint not null,
    ${TO_PROJECT},
    constraint fixture_loose_child_parent foreign key (parent_principal, parent_project, parent_id)
      references ujira.fixture_parent (principal_id, project_id, id)
  );
  select ujira.apply_tenant_policies('ujira.fixture_loose_child');

  -- No policies at all, so every read and write matches nothing, silently.
  create table ujira.fixture_no_policies (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  alter table ujira.fixture_no_policies enable row level security;
  alter table ujira.fixture_no_policies force row level security;
  -- A permissive policy that ignores the tenant opens the table to everyone.
  create table ujira.fixture_open_read (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_open_read');
  create policy leak on ujira.fixture_open_read for select to ujira_reader using (true);
  -- A tenant test ORed with anything else is no tenant test.
  create table ujira.fixture_or_read (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_or_read');
  create policy either on ujira.fixture_or_read for select to ujira_app
    using (principal_id = ujira.current_principal_id() or project_id = ujira.current_project_id());
  -- The right principal, any of its projects, under project scope.
  create table ujira.fixture_project_leak (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_project_leak');
  create policy wide_read on ujira.fixture_project_leak for select to ujira_app
    using (principal_id = ujira.current_principal_id());
  -- A policy for PUBLIC reaches the service roles too.
  create table ujira.fixture_public (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_public');
  create policy everyone on ujira.fixture_public for select
    using (principal_id = ujira.current_principal_id());
  -- A write that may land in another project of the principal.
  create table ujira.fixture_loose_insert (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_loose_insert');
  create policy loose_insert on ujira.fixture_loose_insert for insert to ujira_app
    with check (principal_id = ujira.current_principal_id());
  -- The read form of the project test, which scope all passes, on a write.
  create table ujira.fixture_loose_update (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_loose_update');
  create policy loose_update on ujira.fixture_loose_update for update to ujira_worker
    using (
      principal_id = ujira.current_principal_id()
      and (ujira.project_scope_all() or project_id = ujira.current_project_id())
    );
  -- A principal wide table whose writes scope all can make.
  create table ujira.fixture_wide_open (
    principal_id uuid not null references ujira.principals (id),
    day date not null
  );
  alter table ujira.fixture_wide_open enable row level security;
  alter table ujira.fixture_wide_open force row level security;
  create policy tenant_read on ujira.fixture_wide_open for select to ujira_app
    using (principal_id = ujira.current_principal_id());
  create policy tenant_insert on ujira.fixture_wide_open for insert to ujira_app
    with check (principal_id = ujira.current_principal_id());
  create policy tenant_update on ujira.fixture_wide_open for update to ujira_app
    using (principal_id = ujira.current_principal_id());

  -- The composite tenant key: no key to a parent at all.
  create table ujira.fixture_unanchored (
    principal_id uuid not null,
    project_id uuid not null,
    id bigint generated always as identity,
    primary key (principal_id, project_id, id)
  );
  select ujira.apply_tenant_policies('ujira.fixture_unanchored');
  -- A key to its principal only, so its project can be another principal's.
  create table ujira.fixture_principal_anchor (
    principal_id uuid not null references ujira.principals (id),
    project_id uuid not null
  );
  select ujira.apply_tenant_policies('ujira.fixture_principal_anchor');
  -- A good key, to a parent that is itself tied to nothing.
  create table ujira.fixture_orphan_child (
    principal_id uuid not null,
    project_id uuid not null,
    parent_id bigint not null,
    foreign key (principal_id, project_id, parent_id)
      references ujira.fixture_unanchored (principal_id, project_id, id)
  );
  select ujira.apply_tenant_policies('ujira.fixture_orphan_child');
  -- A key only to its own rows.
  create table ujira.fixture_self (
    principal_id uuid not null,
    project_id uuid not null,
    id bigint generated always as identity,
    parent_id bigint,
    primary key (principal_id, project_id, id),
    foreign key (principal_id, project_id, parent_id)
      references ujira.fixture_self (principal_id, project_id, id)
  );
  select ujira.apply_tenant_policies('ujira.fixture_self');
  reset role;

  create table ujira.fixture_wrong_owner (principal_id uuid not null, project_id uuid not null, ${TO_PROJECT});
  select ujira.apply_tenant_policies('ujira.fixture_wrong_owner');
`;

const unanchored = (table: string): string =>
  `ujira.${table}: no chain of composite foreign keys ties its tenant columns to ujira.projects`;

// Each broken fixture and exactly what the check says about it.
const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  fixture_no_rls: [
    'ujira.fixture_no_rls: row level security is not enabled',
    'ujira.fixture_no_rls: row level security is not forced',
  ],
  fixture_not_forced: ['ujira.fixture_not_forced: row level security is not forced'],
  fixture_nullable: ['ujira.fixture_nullable: principal_id is nullable'],
  fixture_untenanted: [
    'ujira.fixture_untenanted: has no principal_id',
    'ujira.fixture_untenanted: has no project_id',
    'ujira.fixture_untenanted: has no tenant read policy for the service roles',
    unanchored('fixture_untenanted'),
  ],
  fixture_delete: ['ujira.fixture_delete: ujira_app is granted DELETE with no policy for it'],
  fixture_loose_child: [
    'ujira.fixture_loose_child: foreign key fixture_loose_child_parent to ujira.fixture_parent does not carry its tenant columns',
  ],
  fixture_no_policies: [
    'ujira.fixture_no_policies: has no tenant read policy for the service roles',
  ],
  fixture_open_read: [
    'ujira.fixture_open_read: policy leak (SELECT) USING does not bind principal_id to the principal',
    'ujira.fixture_open_read: policy leak (SELECT) USING does not bind project_id to the project',
  ],
  fixture_or_read: [
    'ujira.fixture_or_read: policy either (SELECT) USING does not bind principal_id to the principal',
    'ujira.fixture_or_read: policy either (SELECT) USING does not bind project_id to the project',
  ],
  fixture_project_leak: [
    'ujira.fixture_project_leak: policy wide_read (SELECT) USING does not bind project_id to the project',
  ],
  fixture_public: [
    'ujira.fixture_public: policy everyone (SELECT) USING does not bind project_id to the project',
  ],
  fixture_loose_insert: [
    'ujira.fixture_loose_insert: policy loose_insert (INSERT) WITH CHECK does not bind project_id to the project',
  ],
  fixture_loose_update: [
    'ujira.fixture_loose_update: policy loose_update (UPDATE) USING does not bind project_id to the project',
  ],
  fixture_wide_open: [
    'ujira.fixture_wide_open: policy tenant_insert (INSERT) WITH CHECK does not refuse a write under scope all',
    'ujira.fixture_wide_open: policy tenant_update (UPDATE) USING does not refuse a write under scope all',
  ],
  fixture_unanchored: [unanchored('fixture_unanchored')],
  fixture_principal_anchor: [unanchored('fixture_principal_anchor')],
  fixture_orphan_child: [unanchored('fixture_orphan_child')],
  fixture_self: [unanchored('fixture_self')],
};

beforeAll(async () => {
  migrated = await createTestDatabase(adminUrl, import.meta.url);
  fixtures = await createTestDatabase(adminUrl, `${import.meta.url}#fixtures`);
  fixtureClient = new pg.Client({ connectionString: fixtures.url });
  await fixtureClient.connect();
  await fixtureClient.query(COMPLIANT);
  await fixtureClient.query(BROKEN);
  fixtureProblems = await catalogProblems(
    fixtureClient,
    CATALOG_EXCEPTIONS,
    Object.keys(SEALED_TABLES),
    ROOTS,
  );
});

afterAll(async () => {
  await fixtureClient.end();
  await fixtures.drop();
  await migrated.drop();
});

function problemsOf(table: string): string[] {
  return fixtureProblems.filter((problem) => problem.startsWith(`ujira.${table}:`)).sort();
}

describe('catalog', () => {
  it('passes the migrated schema', async () => {
    const client = new pg.Client({ connectionString: migrated.url });
    await client.connect();
    try {
      expect(await catalogProblems(client)).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it('passes tenant tables built with the template, a composite key and a principal wide table', () => {
    for (const table of ['fixture_parent', 'fixture_child', 'fixture_narrowed', 'fixture_wide']) {
      expect(problemsOf(table), table).toEqual([]);
    }
  });

  it.each(Object.entries(EXPECTED))('fails %s for exactly its broken rule', (table, expected) => {
    expect(problemsOf(table)).toEqual([...expected].sort());
  });

  it('fails a table not owned by the owner role', () => {
    expect(problemsOf('fixture_wrong_owner')).toEqual([
      expect.stringMatching(/^ujira\.fixture_wrong_owner: owned by \S+, not ujira_owner$/),
    ]);
  });

  it('reports nothing beyond the broken fixtures', () => {
    const named = [...Object.keys(EXPECTED), 'fixture_wrong_owner'];
    expect(
      fixtureProblems.filter(
        (problem) => !named.some((table) => problem.startsWith(`ujira.${table}:`)),
      ),
    ).toEqual([]);
  });

  it('keeps an explicit allowlist of reference tables, each of which exists', async () => {
    const client = new pg.Client({ connectionString: migrated.url });
    await client.connect();
    try {
      const found = await client.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where format('%I.%I', n.nspname, c.relname) = any($1::text[]) and c.relkind in ('r', 'p')
          order by 1`,
        [[...CATALOG_EXCEPTIONS]],
      );
      expect(found.rows.map((row) => row.name)).toEqual([...CATALOG_EXCEPTIONS].sort());
    } finally {
      await client.end();
    }
  });
});

// A migration that adds a tenant table the way a hurried one might: owned by
// the owner, tenant columns, its key to the project, the app granted what it
// needs, and no row level security or policies.
const UNGUARDED_MIGRATION = `-- expand
-- Fixture: a tenant table with no policies.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local role ujira_owner;
create table ujira.fixture_unguarded (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  note text not null,
  ${TO_PROJECT}
);
grant select, insert, update on ujira.fixture_unguarded to ujira_app;
reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
drop table ujira.fixture_unguarded;
`;

// The fix: the template applied, as every tenant table has it.
const GUARDED_MIGRATION = `-- expand
-- Fixture: the tenant policies for the table above.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local role ujira_owner;
select ujira.apply_tenant_policies('ujira.fixture_unguarded');
reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
drop policy tenant_read on ujira.fixture_unguarded;
`;

// Run by the real runner over a copy of the committed migrations, on a clone
// of the migrated template, so it applies only the fixtures.
describe('a fixture migration that adds a tenant table without policies', () => {
  let database: TestDatabase;
  let client: pg.Client;
  let dir: string;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl, `${import.meta.url}#migration`);
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    dir = mkdtempSync(join(tmpdir(), 'ujira-catalog-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  });

  afterAll(async () => {
    await client.end();
    await database.drop();
    rmSync(dir, { recursive: true, force: true });
  });

  // As the app, under one tenant's context, every note it can read.
  async function notesSeenBy(tenant: { principalId: string; projectId: string }) {
    const app = new pg.Client({ connectionString: roleUrl(roleUrls, 'ujira_app', database.name) });
    await app.connect();
    try {
      await app.query('begin');
      await app.query(
        `select set_config('ujira.principal_id', $1, true), set_config('ujira.project_id', $2, true),
                set_config('ujira.scope', 'project', true),
                set_config('ujira.txid', txid_current()::text, true)`,
        [tenant.principalId, tenant.projectId],
      );
      const seen = await app.query<{ note: string }>('select note from ujira.fixture_unguarded');
      await app.query('rollback');
      return seen.rows.map((row) => row.note);
    } finally {
      await app.end();
    }
  }

  it('fails the catalog, then passes once the policies are applied', async () => {
    expect(await catalogProblems(client)).toEqual([]);

    writeFileSync(join(dir, '1899999999998_fixture_unguarded.sql'), UNGUARDED_MIGRATION);
    const added = await runMigrations({ databaseUrl: database.url, direction: 'up', dir });
    expect(added.names).toEqual(['1899999999998_fixture_unguarded']);
    expect((await catalogProblems(client)).sort()).toEqual(
      [
        'ujira.fixture_unguarded: row level security is not enabled',
        'ujira.fixture_unguarded: row level security is not forced',
        'ujira.fixture_unguarded: has no tenant read policy for the service roles',
        'ujira.fixture_unguarded: ujira_app is granted SELECT with no policy for it',
        'ujira.fixture_unguarded: ujira_app is granted INSERT with no policy for it',
        'ujira.fixture_unguarded: ujira_app is granted UPDATE with no policy for it',
      ].sort(),
    );

    // What the failure guards against: as one tenant, the app reads another's
    // row.
    const alpha = await insertTenant(client, 'alpha');
    const bravo = await insertTenant(client, 'bravo');
    await client.query(
      `insert into ujira.fixture_unguarded (principal_id, project_id, note) values ($1, $2, 'bravo')`,
      [bravo.principalId, bravo.projectId],
    );
    expect(await notesSeenBy(alpha)).toEqual(['bravo']);

    writeFileSync(join(dir, '1899999999999_fixture_guarded.sql'), GUARDED_MIGRATION);
    const fixed = await runMigrations({ databaseUrl: database.url, direction: 'up', dir });
    expect(fixed.names).toEqual(['1899999999999_fixture_guarded']);
    expect(await catalogProblems(client)).toEqual([]);
    expect(await notesSeenBy(alpha)).toEqual([]);
    expect(await notesSeenBy(bravo)).toEqual(['bravo']);
  });
});

// Built after the fixtures above were read, so the tenant rules never see them.
const SEALED = `
  set role ujira_owner;
  create table ujira.fixture_sealed (id bigint);
  alter table ujira.fixture_sealed enable row level security;
  alter table ujira.fixture_sealed force row level security;
  create table ujira.fixture_sealed_granted (id bigint);
  alter table ujira.fixture_sealed_granted enable row level security;
  alter table ujira.fixture_sealed_granted force row level security;
  grant select on ujira.fixture_sealed_granted to ujira_reader;
  create table ujira.fixture_sealed_column (id bigint);
  alter table ujira.fixture_sealed_column enable row level security;
  alter table ujira.fixture_sealed_column force row level security;
  grant update (id) on ujira.fixture_sealed_column to ujira_app;
  create table ujira.fixture_sealed_open (id bigint);
  reset role;
`;

describe('sealed tables', () => {
  let sealedProblems: string[];

  beforeAll(async () => {
    await fixtureClient.query(SEALED);
    sealedProblems = await catalogProblems(fixtureClient, CATALOG_EXCEPTIONS, [
      'ujira.fixture_sealed',
      'ujira.fixture_sealed_granted',
      'ujira.fixture_sealed_column',
      'ujira.fixture_sealed_open',
    ]);
  });

  function sealedProblemsOf(table: string): string[] {
    return sealedProblems.filter((problem) => problem.startsWith(`ujira.${table}:`));
  }

  it('passes a sealed table no service role can reach, with no tenant columns', () => {
    expect(sealedProblemsOf('fixture_sealed')).toEqual([]);
  });

  it('fails a sealed table that grants a service role anything, on the table or a column', () => {
    expect(sealedProblemsOf('fixture_sealed_granted')).toEqual([
      'ujira.fixture_sealed_granted: is sealed, and ujira_reader holds a right on it',
    ]);
    expect(sealedProblemsOf('fixture_sealed_column')).toEqual([
      'ujira.fixture_sealed_column: is sealed, and ujira_app holds a right on it',
    ]);
  });

  it('fails a sealed table without forced row level security', () => {
    expect(sealedProblemsOf('fixture_sealed_open')).toEqual([
      'ujira.fixture_sealed_open: row level security is not enabled',
      'ujira.fixture_sealed_open: row level security is not forced',
    ]);
  });

  it('gives every sealed table of the migrations a reason, and each one exists', async () => {
    const client = new pg.Client({ connectionString: migrated.url });
    await client.connect();
    try {
      const found = await client.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where format('%I.%I', n.nspname, c.relname) = any($1::text[]) and c.relkind in ('r', 'p')
          order by 1`,
        [Object.keys(SEALED_TABLES)],
      );
      expect(found.rows.map((row) => row.name)).toEqual(Object.keys(SEALED_TABLES).sort());
      for (const reason of Object.values(SEALED_TABLES)) expect(reason.length).toBeGreaterThan(0);
    } finally {
      await client.end();
    }
  });
});
