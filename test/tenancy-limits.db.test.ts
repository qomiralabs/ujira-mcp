// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The principal and project caps on a real database, logged in as the app is
// in production. Creates sent all at once are counted one after another, so
// no burst can slip past a cap, and a refusal writes nothing.

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { authRoutes } from '../src/api/routes/auth.js';
import { tenancyRoutes } from '../src/api/routes/tenancy.js';
import { postgresSignInStore } from '../src/auth/postgres-store.js';
import { SignIn } from '../src/auth/sign-in.js';
import type { Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { postgresTenancyStore } from '../src/tenancy/postgres-store.js';
import { Tenancy } from '../src/tenancy/tenancy.js';
import {
  clientFor,
  errorCode,
  ORIGIN,
  signInWith,
  verifier,
  wallet,
  type Call,
} from './sign-in-helpers.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const PRINCIPALS_PER_MEMBER = 2;
const PROJECTS_PER_PRINCIPAL = 3;

let database: TestDatabase;
let db: Database;
let call: Call;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database, 6);
  const signIn = new SignIn({ store: postgresSignInStore(db), verifier, origin: ORIGIN });
  const tenancy = new Tenancy({
    store: postgresTenancyStore(db),
    limits: {
      principalsPerMember: PRINCIPALS_PER_MEMBER,
      projectsPerPrincipal: PROJECTS_PER_PRINCIPAL,
    },
  });
  const session = { signIn, origin: ORIGIN };
  call = clientFor(
    createV1App({ routes: [...authRoutes(session), ...tenancyRoutes({ ...session, tenancy })] })
      .app,
  );
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

async function signedIn(): Promise<{ cookie: string; address: string }> {
  const kp = wallet();
  const { token } = await signInWith(call, kp, { client: `client-${randomUUID()}` });
  if (token === undefined) throw new Error('no session cookie');
  return { cookie: token, address: kp.publicKey() };
}

async function ownedBy(address: string): Promise<number> {
  const found = await ownerQuery<{ n: number }>(
    database,

    `select count(*)::integer as n from ujira.principal_members
      where wallet_address = $1 and role = 'owner'`,
    [address],
  );
  return found[0]?.n ?? 0;
}

async function projectsOf(principalId: string): Promise<number> {
  const found = await ownerQuery<{ n: number }>(
    database,

    'select count(*)::integer as n from ujira.projects where principal_id = $1',
    [principalId],
  );
  return found[0]?.n ?? 0;
}

describe('principals per wallet on Postgres', () => {
  it('lets a burst of creates from one wallet make exactly as many as the cap', async () => {
    const { cookie, address } = await signedIn();
    const answers = await Promise.all(
      Array.from({ length: 6 }, async (_unused, i) =>
        call('POST', '/v1/principals', { cookie, body: { name: `Burst ${String(i)}` } }),
      ),
    );
    expect(answers.filter((a) => a.status === 201)).toHaveLength(PRINCIPALS_PER_MEMBER);
    const refused = answers.filter((a) => a.status !== 201);
    expect(refused.map((a) => [a.status, errorCode(a)])).toEqual(
      Array.from({ length: 6 - PRINCIPALS_PER_MEMBER }, () => [409, 'PRINCIPAL_LIMIT_REACHED']),
    );
    expect(await ownedBy(address)).toBe(PRINCIPALS_PER_MEMBER);
  });

  it('counts only what a wallet owns, so another wallet is untouched', async () => {
    const first = await signedIn();
    const second = await signedIn();
    for (let i = 0; i < PRINCIPALS_PER_MEMBER; i += 1) {
      expect(
        (await call('POST', '/v1/principals', { cookie: first.cookie, body: { name: 'Own' } }))
          .status,
      ).toBe(201);
    }
    const over = await call('POST', '/v1/principals', {
      cookie: first.cookie,
      body: { name: 'X' },
    });
    expect(errorCode(over)).toBe('PRINCIPAL_LIMIT_REACHED');
    const theirs = await call('POST', '/v1/principals', {
      cookie: second.cookie,
      body: { name: 'Theirs' },
    });
    expect(theirs.status).toBe(201);
  });
});

describe('projects per principal on Postgres', () => {
  it('lets a burst of creates in one principal make exactly as many as the cap, Main included', async () => {
    const { cookie } = await signedIn();
    const made = await call('POST', '/v1/principals', { cookie, body: { name: 'Acme' } });
    expect(made.status).toBe(201);
    const principalId = (made.json?.['principal'] as { id: string }).id;
    const answers = await Promise.all(
      Array.from({ length: 8 }, async (_unused, i) =>
        call('POST', '/v1/projects', {
          cookie,
          body: { principalId, name: `Project ${String(i)}` },
        }),
      ),
    );
    expect(answers.filter((a) => a.status === 201)).toHaveLength(PROJECTS_PER_PRINCIPAL - 1);
    expect(
      answers.filter((a) => a.status === 409 && errorCode(a) === 'PROJECT_LIMIT_REACHED'),
    ).toHaveLength(8 - (PROJECTS_PER_PRINCIPAL - 1));
    expect(await projectsOf(principalId)).toBe(PROJECTS_PER_PRINCIPAL);
    // One audit row per project made, and none for a refusal.
    const audited = await ownerQuery<{ n: number }>(
      database,

      `select count(*)::integer as n from ujira.audit_log
        where principal_id = $1 and action = 'project.created'`,
      [principalId],
    );
    expect(audited[0]?.n).toBe(PROJECTS_PER_PRINCIPAL - 1);
  });

  it('holds each principal to its own count, whoever else is full', async () => {
    const { cookie } = await signedIn();
    const ids: string[] = [];
    for (const name of ['Full', 'Empty']) {
      const made = await call('POST', '/v1/principals', { cookie, body: { name } });
      ids.push((made.json?.['principal'] as { id: string }).id);
    }
    const [full, empty] = ids;
    if (full === undefined || empty === undefined) throw new Error('two principals');
    for (let i = 1; i < PROJECTS_PER_PRINCIPAL; i += 1) {
      await call('POST', '/v1/projects', { cookie, body: { principalId: full, name: 'More' } });
    }
    expect(
      errorCode(
        await call('POST', '/v1/projects', { cookie, body: { principalId: full, name: 'Over' } }),
      ),
    ).toBe('PROJECT_LIMIT_REACHED');
    const other = await call('POST', '/v1/projects', {
      cookie,
      body: { principalId: empty, name: 'Fine' },
    });
    expect(other.status).toBe(201);
  });
});
