// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the migration that lists the projects a member below admin may open
// makes of members who exist before it. Nobody loses access the day it runs:
// a developer or a viewer who could open every project of their principal
// still can, an owner or an admin needs no list, and someone removed gets
// none.

import { readdirSync } from 'node:fs';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { MIGRATIONS_DIR, runMigrations } from './migrate.js';
import { insertMember, insertProject, insertTenant } from './testing/admin-tenants.js';
import { createTestDatabase, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');

const MIGRATION = '1800000000050_member_invitations_project_access_step_up.sql';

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

async function grants(principalId: string): Promise<string[]> {
  const rows = await admin.query<{ grant: string }>(
    `select member_id || '/' || project_id as grant
       from ujira.member_projects where principal_id = $1 order by 1`,
    [principalId],
  );
  return rows.rows.map((row) => row.grant);
}

describe('the member project access migration', () => {
  it('keeps every member below admin on every project they could open', async () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    const before = files.indexOf(MIGRATION);
    expect(before).toBeGreaterThan(0);
    await runMigrations({ databaseUrl: database.url, direction: 'up', count: before });

    const tenant = await insertTenant(admin, 'Acme');
    const second = await insertProject(admin, tenant.principalId, 'Acme two');
    await insertMember(admin, tenant.principalId, { role: 'owner' });
    await insertMember(admin, tenant.principalId, { role: 'admin' });
    const developer = await insertMember(admin, tenant.principalId, { role: 'developer' });
    const viewer = await insertMember(admin, tenant.principalId, {
      role: 'viewer',
      status: 'suspended',
    });
    await insertMember(admin, tenant.principalId, { role: 'developer', status: 'removed' });

    await runMigrations({ databaseUrl: database.url, direction: 'up' });

    const expected = [developer.memberId, viewer.memberId]
      .flatMap((member) => [tenant.projectId, second].map((project) => `${member}/${project}`))
      .sort();
    expect(await grants(tenant.principalId)).toEqual(expected);
  }, 300_000);
});
