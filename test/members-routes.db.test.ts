// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Members, invitations and step up against a real database, logged in as the
// app is in production, with wallets made in the test signing every SEP-53
// message. An invited wallet signs in and opens only the projects granted to
// it; a link is single use, lapses, works for its own wallet alone and is
// kept only as a hash; nobody hands out a role above their own; the last
// owner stays, even when two owners demote each other at once; a step up
// lapses by the database clock; and another tenant's ids reach nothing.

import { createHash, randomUUID } from 'node:crypto';

import type { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { authRoutes } from '../src/api/routes/auth.js';
import { memberRoutes } from '../src/api/routes/members.js';
import { tenancyRoutes } from '../src/api/routes/tenancy.js';
import { postgresSignInStore, postgresStepUpStore } from '../src/auth/postgres-store.js';
import { SignIn } from '../src/auth/sign-in.js';
import { StepUp } from '../src/auth/step-up.js';
import { audit, members, type Database, type ProjectContext } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { invitationTokenHash } from '../src/tenancy/invitation-token.js';
import { Members } from '../src/tenancy/members.js';
import { postgresMembersStore } from '../src/tenancy/members-postgres-store.js';
import { postgresTenancyStore } from '../src/tenancy/postgres-store.js';
import { Tenancy } from '../src/tenancy/tenancy.js';
import {
  clientFor,
  errorCode,
  ORIGIN,
  signBase64,
  signInWith,
  verifier,
  wallet,
  type Answer,
  type Call,
} from './sign-in-helpers.js';
import { probeRoutes } from './tenancy-helpers.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let db: Database;
let call: Call;
const lines: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  const log = (line: string) => {
    lines.push(line);
  };
  const signIn = new SignIn({ store: postgresSignInStore(db), verifier, origin: ORIGIN, log });
  const stepUp = new StepUp({ store: postgresStepUpStore(db), verifier, origin: ORIGIN, log });
  const tenancy = new Tenancy({ store: postgresTenancyStore(db), log });
  const team = new Members({ store: postgresMembersStore(db), stepUp, accounts: verifier, log });
  const session = { signIn, origin: ORIGIN };
  call = clientFor(
    createV1App({
      routes: [
        ...authRoutes(session),
        ...tenancyRoutes({ ...session, tenancy }),
        ...memberRoutes({ ...session, members: team, stepUp }),
        ...probeRoutes(session),
      ],
      log,
    }).app,
  );
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

interface Person {
  readonly kp: Keypair;
  readonly cookie: string;
  readonly memberId: string;
  readonly client: string;
}

interface Org {
  readonly principalId: string;
  readonly first: ProjectContext;
  readonly second: ProjectContext;
}

// Each person from their own client address, so no test spends another's buckets.
async function person(kp: Keypair = wallet()): Promise<Person> {
  const client = `client-${randomUUID()}`;
  const { answer, token } = await signInWith(call, kp, { client });
  expect(answer.status).toBe(200);
  if (token === undefined) throw new Error('no session cookie');
  return { kp, cookie: token, client, memberId: (answer.json?.['member'] as { id: string }).id };
}

async function organisation(owner: Person, name: string): Promise<Org> {
  const made = await call('POST', '/v1/principals', {
    cookie: owner.cookie,
    client: owner.client,
    body: { name },
  });
  expect(made.status).toBe(201);
  const principalId = (made.json?.['principal'] as { id: string }).id;
  const first = (made.json?.['project'] as { id: string }).id;
  const added = await call('POST', '/v1/projects', {
    cookie: owner.cookie,
    client: owner.client,
    body: { principalId, name: `${name} two` },
  });
  expect(added.status).toBe(201);
  const second = (added.json?.['project'] as { id: string }).id;
  return {
    principalId,
    first: { principalId, projectId: first },
    second: { principalId, projectId: second },
  };
}

async function stepUp(who: Person): Promise<void> {
  const challenge = await call('POST', '/v1/auth/step-up/challenge', {
    cookie: who.cookie,
    client: who.client,
  });
  expect(challenge.status).toBe(201);
  const confirmed = await call('POST', '/v1/auth/step-up', {
    cookie: who.cookie,
    client: who.client,
    body: {
      challengeId: String(challenge.json?.['challengeId']),
      signature: signBase64(who.kp, String(challenge.json?.['message'])),
    },
  });
  expect(confirmed.status).toBe(200);
}

function as(who: Person, project: ProjectContext) {
  return (method: string, path: string, body?: unknown): Promise<Answer> =>
    call(method, path, {
      cookie: who.cookie,
      client: who.client,
      project: project.projectId,
      ...(body === undefined ? {} : { body }),
    });
}

async function invite(
  who: Person,
  org: Org,
  body: { address: string; role: string; projectIds?: string[] },
): Promise<{ token: string; id: string }> {
  const answer = await as(who, org.first)('POST', '/v1/invitations', body);
  expect(answer.status, JSON.stringify(answer.json)).toBe(201);
  return {
    token: String(answer.json?.['token']),
    id: (answer.json?.['invitation'] as { id: string }).id,
  };
}

async function accept(who: Person, token: string): Promise<Answer> {
  return call('POST', '/v1/invitations/accept', {
    cookie: who.cookie,
    client: who.client,
    body: { token },
  });
}

function reasonOf(answer: Answer): unknown {
  return (answer.json?.['error'] as { reason?: unknown } | undefined)?.reason;
}

async function projectIdsOf(who: Person): Promise<string[]> {
  const answer = await call('GET', '/v1/projects', { cookie: who.cookie, client: who.client });
  return ((answer.json?.['projects'] ?? []) as { id: string }[]).map((p) => p.id).sort();
}

async function joined(owner: Person, org: Org, role: string, projectIds?: string[]) {
  const someone = await person();
  const { token } = await invite(owner, org, {
    address: someone.kp.publicKey(),
    role,
    ...(projectIds === undefined ? {} : { projectIds }),
  });
  expect((await accept(someone, token)).status).toBe(200);
  return someone;
}

async function auditActions(context: ProjectContext): Promise<string[]> {
  const page = await db.principal(context).transaction((tx) => audit.list(tx, { limit: 100 }));
  return page.items.map((entry) => entry.action);
}

describe('an invited wallet on Postgres', () => {
  it('signs in and sees only its granted projects', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Acme');
    await stepUp(owner);
    const dev = await person();
    const { token, id } = await invite(owner, org, {
      address: dev.kp.publicKey(),
      role: 'developer',
      projectIds: [org.first.projectId],
    });
    expect(await projectIdsOf(dev)).toEqual([]);

    const answer = await accept(dev, token);
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({
      principal: { id: org.principalId, name: 'Acme', role: 'developer' },
    });
    expect(await projectIdsOf(dev)).toEqual([org.first.projectId]);
    expect((await as(dev, org.first)('GET', '/v1/probe')).status).toBe(200);
    expect((await as(dev, org.first)('POST', '/v1/probe/write')).status).toBe(200);
    expect(errorCode(await as(dev, org.second)('GET', '/v1/probe'))).toBe('NOT_FOUND');
    expect(errorCode(await as(dev, org.first)('GET', '/v1/members'))).toBe('FORBIDDEN');

    // The owner still opens both.
    expect(await projectIdsOf(owner)).toEqual([org.first.projectId, org.second.projectId].sort());
    const row = {
      rows: await ownerQuery<{ accepted_member_id: string; accepted_at: Date | null }>(
        database,
        'select accepted_member_id, accepted_at from ujira.member_invitations where id = $1',
        [id],
      ),
    };
    expect(row.rows[0]?.accepted_member_id).toBe(dev.memberId);
    expect(await auditActions(org.first)).toEqual(
      expect.arrayContaining(['principal.created', 'member.invited', 'member.added']),
    );
  });

  it('keeps only the hash of the secret, and the link works once', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Globex');
    await stepUp(owner);
    const dev = await person();
    const { token, id } = await invite(owner, org, {
      address: dev.kp.publicKey(),
      role: 'viewer',
      projectIds: [org.second.projectId],
    });
    const stored = {
      rows: await ownerQuery<{ token_sha256: Buffer; whole: string }>(
        database,
        'select token_sha256, i::text as whole from ujira.member_invitations i where id = $1',
        [id],
      ),
    };
    expect(stored.rows[0]?.token_sha256.equals(invitationTokenHash(token) ?? Buffer.alloc(0))).toBe(
      true,
    );
    expect(stored.rows[0]?.whole).not.toContain(token.slice('ujinv_'.length));
    const raw = Buffer.from(token.slice('ujinv_'.length), 'base64url');
    expect(stored.rows[0]?.token_sha256.equals(createHash('sha256').update(raw).digest())).toBe(
      true,
    );

    expect((await accept(dev, token)).status).toBe(200);
    const again = await accept(dev, token);
    expect(errorCode(again)).toBe('INVITATION_INVALID');
    expect(reasonOf(again)).toBe('USED');
    const stranger = await person();
    expect(reasonOf(await accept(stranger, token))).toBe('USED');
  });

  it('refuses another wallet without spending the link, and a lapsed or withdrawn one', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Initech');
    await stepUp(owner);
    const dev = await person();
    const stranger = await person();
    const { token } = await invite(owner, org, {
      address: dev.kp.publicKey(),
      role: 'viewer',
      projectIds: [org.first.projectId],
    });
    expect(reasonOf(await accept(stranger, token))).toBe('WALLET_MISMATCH');
    expect(await projectIdsOf(stranger)).toEqual([]);

    const late = await person();
    const lapsing = await invite(owner, org, {
      address: late.kp.publicKey(),
      role: 'viewer',
      projectIds: [],
    });
    await ownerQuery(
      database,
      `update ujira.member_invitations
        set created_at = now() - interval '4 days', expires_at = now() - interval '1 day'
      where id = $1`,
      [lapsing.id],
    );
    expect(reasonOf(await accept(late, lapsing.token))).toBe('EXPIRED');

    const withdrawn = await as(owner, org.first)('DELETE', `/v1/invitations/${lapsing.id}`);
    // Lapsed but still open, so it can be withdrawn.
    expect(withdrawn.status).toBe(200);
    expect(reasonOf(await accept(late, lapsing.token))).toBe('REVOKED');
    expect((await accept(dev, token)).status).toBe(200);
  });
});

describe('roles on Postgres', () => {
  it('never lets an admin hand out or touch the owner role', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Hooli');
    await stepUp(owner);
    const adm = await joined(owner, org, 'admin');
    await stepUp(adm);
    const asAdmin = as(adm, org.first);
    expect(
      errorCode(
        await asAdmin('POST', '/v1/invitations', { address: wallet().publicKey(), role: 'owner' }),
      ),
    ).toBe('FORBIDDEN');
    expect(
      errorCode(await asAdmin('PATCH', `/v1/members/${owner.memberId}`, { role: 'viewer' })),
    ).toBe('FORBIDDEN');
    expect(errorCode(await asAdmin('DELETE', `/v1/members/${owner.memberId}`))).toBe('FORBIDDEN');
    expect(
      errorCode(await asAdmin('PATCH', `/v1/members/${adm.memberId}`, { role: 'owner' })),
    ).toBe('FORBIDDEN');
    const role = {
      rows: await ownerQuery<{ role: string }>(
        database,
        'select role from ujira.principal_members where principal_id = $1 and member_id = $2',
        [org.principalId, owner.memberId],
      ),
    };
    expect(role.rows[0]?.role).toBe('owner');
  });

  it('keeps the last owner, through the routes and in the database itself', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Umbrella');
    await stepUp(owner);
    const self = `/v1/members/${owner.memberId}`;
    expect(errorCode(await as(owner, org.first)('PATCH', self, { role: 'admin' }))).toBe(
      'LAST_OWNER',
    );
    expect(errorCode(await as(owner, org.first)('DELETE', self))).toBe('LAST_OWNER');
    // Straight through the repository, with no service above it.
    let code: string | undefined;
    try {
      await db
        .tenant(org.first)
        .transaction((tx) => members.changeRole(tx, owner.memberId, 'admin'));
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('UJ015');
  });

  it('refuses one of two owners demoting each other at once', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Stark');
    await stepUp(owner);
    const other = await joined(owner, org, 'owner');
    await stepUp(other);
    const answers = await Promise.all([
      as(owner, org.first)('PATCH', `/v1/members/${other.memberId}`, { role: 'admin' }),
      as(other, org.first)('PATCH', `/v1/members/${owner.memberId}`, { role: 'admin' }),
    ]);
    // The loser is refused either way: by the trigger when both read the other
    // as an owner, or as no longer an owner itself when the winner committed
    // before its transaction read.
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses[0]).toBe(200);
    expect([403, 409]).toContain(statuses[1]);
    const owners = {
      rows: await ownerQuery<{ count: string }>(
        database,
        `select count(*)::text as count from ujira.principal_members
        where principal_id = $1 and role = 'owner' and status = 'active'`,
        [org.principalId],
      ),
    };
    expect(owners.rows[0]?.count).toBe('1');
  });

  it('ends access on the next request after a demotion or a removal', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Wayne');
    await stepUp(owner);
    const adm = await joined(owner, org, 'admin');
    expect(await projectIdsOf(adm)).toEqual([org.first.projectId, org.second.projectId].sort());
    const changed = await as(owner, org.first)('PATCH', `/v1/members/${adm.memberId}`, {
      role: 'viewer',
      projectIds: [org.second.projectId],
    });
    expect(changed.json?.['member']).toMatchObject({
      role: 'viewer',
      projectIds: [org.second.projectId],
    });
    expect(await projectIdsOf(adm)).toEqual([org.second.projectId]);
    expect(errorCode(await as(adm, org.first)('GET', '/v1/probe'))).toBe('NOT_FOUND');
    expect((await as(adm, org.second)('GET', '/v1/probe')).status).toBe(200);

    expect((await as(owner, org.first)('DELETE', `/v1/members/${adm.memberId}`)).status).toBe(200);
    expect(await projectIdsOf(adm)).toEqual([]);
    expect(errorCode(await as(adm, org.second)('GET', '/v1/probe'))).toBe('NOT_FOUND');
    expect(await auditActions(org.first)).toEqual(
      expect.arrayContaining(['member.role_changed', 'member.removed']),
    );
    const listed = await as(owner, org.first)('GET', '/v1/members');
    const ids = (listed.json?.['members'] as { id: string }[]).map((m) => m.id);
    expect(ids).toEqual([owner.memberId]);
  });
});

describe('step up on Postgres', () => {
  it('lapses after five minutes by the database clock', async () => {
    const owner = await person();
    const org = await organisation(owner, 'Cyberdyne');
    const invitation = { address: wallet().publicKey(), role: 'viewer', projectIds: [] };
    expect(errorCode(await as(owner, org.first)('POST', '/v1/invitations', invitation))).toBe(
      'STEP_UP_REQUIRED',
    );
    await stepUp(owner);
    expect((await as(owner, org.first)('POST', '/v1/invitations', invitation)).status).toBe(201);
    await ownerQuery(
      database,
      `update ujira.sessions set stepped_up_at = now() - interval '301 seconds'
      where member_id = $1`,
      [owner.memberId],
    );
    expect(errorCode(await as(owner, org.first)('POST', '/v1/invitations', invitation))).toBe(
      'STEP_UP_REQUIRED',
    );
  });
});

describe('other tenants on Postgres', () => {
  it('cannot be reached by their member, invitation or project ids', async () => {
    const ownerA = await person();
    const a = await organisation(ownerA, 'Alpha');
    await stepUp(ownerA);
    const ownerB = await person();
    const b = await organisation(ownerB, 'Bravo');
    await stepUp(ownerB);
    const devB = await joined(ownerB, b, 'developer', [b.first.projectId]);
    const theirs = await invite(ownerB, b, { address: wallet().publicKey(), role: 'viewer' });

    const asA = as(ownerA, a.first);
    expect(errorCode(await as(ownerA, b.first)('GET', '/v1/members'))).toBe('NOT_FOUND');
    expect(errorCode(await asA('PATCH', `/v1/members/${devB.memberId}`, { role: 'viewer' }))).toBe(
      'NOT_FOUND',
    );
    expect(errorCode(await asA('DELETE', `/v1/members/${ownerB.memberId}`))).toBe('NOT_FOUND');
    expect(errorCode(await asA('DELETE', `/v1/invitations/${theirs.id}`))).toBe('NOT_FOUND');
    expect(
      errorCode(
        await asA('POST', '/v1/invitations', {
          address: wallet().publicKey(),
          role: 'viewer',
          projectIds: [b.first.projectId],
        }),
      ),
    ).toBe('INVALID_REQUEST');
    const listed = await asA('GET', '/v1/members');
    expect((listed.json?.['members'] as { id: string }[]).map((m) => m.id)).toEqual([
      ownerA.memberId,
    ]);
    expect(listed.json?.['invitations']).toEqual([]);

    // B's people and invitation are as they were.
    const state = {
      rows: await ownerQuery<{ role: string; status: string }>(
        database,
        'select role, status from ujira.principal_members where principal_id = $1 and member_id = $2',
        [b.principalId, devB.memberId],
      ),
    };
    expect(state.rows[0]).toEqual({ role: 'developer', status: 'active' });
    const open = {
      rows: await ownerQuery<{ revoked_at: Date | null }>(
        database,
        'select revoked_at from ujira.member_invitations where id = $1',
        [theirs.id],
      ),
    };
    expect(open.rows[0]?.revoked_at).toBeNull();
  });
});

describe('logs on Postgres', () => {
  it('never carry a token, an address or a name', () => {
    expect(lines.some((line) => line.includes('event=member_invited'))).toBe(true);
    for (const line of lines) {
      expect(line).not.toMatch(/G[A-Z2-7]{55}/);
      expect(line).not.toMatch(/ujinv_/);
      expect(line).not.toMatch(/Acme|Globex|Initech|Hooli|Umbrella|Stark|Wayne/);
    }
  });
});
