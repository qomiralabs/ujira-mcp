// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The memberships matrix. Two principals with two projects each, a developer
// in each who may open both projects, and an open invitation in each. Every
// project access and invitation method runs as A's first project against B's
// rows, and must find nothing, refuse the write, or change nothing.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { entryPoints } from '../repositories/entry-points.js';
import { memberAccess, memberInvitations } from '../repositories/memberships.js';
import { members, projects } from '../repositories/tenancy.js';
import type { Schema } from '../schema.js';
import { testAccount } from '../testing/accounts.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.memberships;

interface Tenant {
  readonly first: ProjectContext;
  readonly second: ProjectContext;
  readonly ownerMemberId: string;
  readonly developerId: string;
  readonly invitationId: string;
  readonly invitedWallet: string;
}

let database: TestDatabase;
let db: Database;
let admin: pg.Client;
let a: Tenant;
let b: Tenant;

const tokenHash = (): Buffer => createHash('sha256').update(randomBytes(32)).digest();

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function tenant(name: string): Promise<Tenant> {
  const created = await db.unscoped(async (tx) =>
    entryPoints.createPrincipal(tx, {
      name,
      projectName: `${name} one`,
      ownerWallet: testAccount(),
    }),
  );
  const first = { principalId: created.principalId, projectId: created.projectId };
  const secondId = await db
    .tenant(first)
    .transaction(async (tx) => projects.create(tx, { name: `${name} two` }));
  const second = { principalId: created.principalId, projectId: secondId };
  const invitedWallet = testAccount();
  const made = await db.tenant(first).transaction(async (tx) => {
    const developer = await members.add(tx, { walletAddress: testAccount(), role: 'developer' });
    await memberAccess.replace(tx, {
      memberId: developer.memberId,
      projectIds: [first.projectId, secondId],
      grantedBy: created.memberId,
    });
    const invitation = await memberInvitations.create(tx, {
      walletAddress: invitedWallet,
      role: 'viewer',
      projectIds: [secondId],
      tokenSha256: tokenHash(),
      invitedBy: created.memberId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return { developerId: developer.memberId, invitationId: invitation.id };
  });
  return { first, second, ownerMemberId: created.memberId, invitedWallet, ...made };
}

async function asA<T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> {
  return db.tenant(a.first).transaction(work);
}

async function grantsOf(tenant: Tenant): Promise<string[]> {
  const result = await admin.query<{ grant: string }>(
    `select member_id || '/' || project_id as grant
       from ujira.member_projects where principal_id = $1 order by 1`,
    [tenant.first.principalId],
  );
  return result.rows.map((row) => row.grant);
}

async function invitationOf(
  id: string,
): Promise<{ principal_id: string; revoked_at: Date | null }> {
  const result = await admin.query<{ principal_id: string; revoked_at: Date | null }>(
    'select principal_id, revoked_at from ujira.member_invitations where id = $1',
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('no such invitation');
  return row;
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  a = await tenant('alpha');
  b = await tenant('bravo');
});

afterAll(async () => {
  await admin.end();
  await db.close();
  await database.drop();
});

const cases: Record<string, () => Promise<void>> = {
  'memberAccess.list': async () => {
    const found = await asA(async (tx) => memberAccess.list(tx));
    // Under one project, that project's grants alone: not A's other one, none of B's.
    expect(found.map((g) => `${g.memberId}/${g.projectId}`)).toEqual([
      `${a.developerId}/${a.first.projectId}`,
    ]);
    const across = await db.principal(a.first).transaction(async (tx) => memberAccess.list(tx));
    expect(across.map((g) => g.projectId).sort()).toEqual(
      [a.first.projectId, a.second.projectId].sort(),
    );
  },
  'memberAccess.replace': async () => {
    const before = { a: await grantsOf(a), b: await grantsOf(b) };
    // B's member is no member of A.
    expect(
      await codeOf(
        asA(async (tx) =>
          memberAccess.replace(tx, {
            memberId: b.developerId,
            projectIds: [],
            grantedBy: a.ownerMemberId,
          }),
        ),
      ),
    ).toBe('UJ016');
    // B's project is no project of A, and nothing of A's list changes either.
    expect(
      await codeOf(
        asA(async (tx) =>
          memberAccess.replace(tx, {
            memberId: a.developerId,
            projectIds: [b.first.projectId],
            grantedBy: a.ownerMemberId,
          }),
        ),
      ),
    ).toBe('UJ016');
    expect({ a: await grantsOf(a), b: await grantsOf(b) }).toEqual(before);
  },
  'memberInvitations.lockWallet': async () => {
    await expect(
      asA(async (tx) => memberInvitations.lockWallet(tx, b.invitedWallet)),
    ).resolves.toBeUndefined();
  },
  'memberInvitations.create': async () => {
    // Sent by B's owner, who is no member of A: refused by the key.
    expect(
      await codeOf(
        asA(async (tx) =>
          memberInvitations.create(tx, {
            walletAddress: testAccount(),
            role: 'viewer',
            projectIds: [],
            tokenSha256: tokenHash(),
            invitedBy: b.ownerMemberId,
            expiresAt: new Date(Date.now() + 3_600_000),
          }),
        ),
      ),
    ).toBe('23503');
    // Whatever the caller means, the row lands in A, in A's first project.
    const made = await asA(async (tx) =>
      memberInvitations.create(tx, {
        walletAddress: testAccount(),
        role: 'viewer',
        projectIds: [],
        tokenSha256: tokenHash(),
        invitedBy: a.ownerMemberId,
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );
    expect(made.principalId).toBe(a.first.principalId);
    expect(made.projectId).toBe(a.first.projectId);
  },
  'memberInvitations.get': async () => {
    expect(await asA(async (tx) => memberInvitations.get(tx, b.invitationId))).toBeUndefined();
    expect(await asA(async (tx) => memberInvitations.get(tx, a.invitationId))).toBeDefined();
  },
  'memberInvitations.listOpen': async () => {
    const ids = (await asA(async (tx) => memberInvitations.listOpen(tx))).map((i) => i.id);
    expect(ids).toContain(a.invitationId);
    expect(ids).not.toContain(b.invitationId);
  },
  'memberInvitations.revokeOpenFor': async () => {
    expect(await asA(async (tx) => memberInvitations.revokeOpenFor(tx, b.invitedWallet))).toBe(0n);
    expect((await invitationOf(b.invitationId)).revoked_at).toBeNull();
  },
  'memberInvitations.revoke': async () => {
    expect(await asA(async (tx) => memberInvitations.revoke(tx, b.invitationId))).toBe(false);
    expect((await invitationOf(b.invitationId)).revoked_at).toBeNull();
    expect((await invitationOf(b.invitationId)).principal_id).toBe(b.first.principalId);
  },
};

describe('memberships across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });

  it('never lets the app read an invitation secret hash', async () => {
    const code = await codeOf(
      asA(async (tx) => tx.selectFrom('ujira.member_invitations').select('token_sha256').execute()),
    );
    expect(code).toBe('42501');
  });

  it('keeps a revoked invitation revoked', async () => {
    const id = randomUUID();
    await admin.query(
      `insert into ujira.member_invitations
         (principal_id, id, project_id, wallet_address, role, token_sha256, invited_by, expires_at, revoked_at)
       values ($1, $2, $3, $4, 'viewer', $5, $6, now() + interval '1 hour', now())`,
      [a.first.principalId, id, a.first.projectId, testAccount(), tokenHash(), a.ownerMemberId],
    );
    const code = await codeOf(
      admin.query('update ujira.member_invitations set revoked_at = null where id = $1', [id]),
    );
    expect(code).toBe('UJ006');
  });
});
