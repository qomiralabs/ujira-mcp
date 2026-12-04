// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Members, invitations and step up on /v1 in memory: inviting a wallet,
// accepting once, roles nobody may hand out above their own, the last owner,
// the fresh wallet signature every change asks for, other tenants' ids, and
// the limits on inviting and accepting. The database's side of the same rules
// is in members-routes.db.test.ts.

import { randomUUID } from 'node:crypto';

import type { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { STEP_UP_WINDOW_SECONDS } from '../src/auth/step-up.js';
import { invitationTokenHash, newInvitationToken } from '../src/tenancy/invitation-token.js';
import { INVITATION_TTL_SECONDS } from '../src/tenancy/members.js';
import { membersHarness, stepUpWith, type MembersHarness } from './members-helpers.js';
import {
  errorCode,
  ORIGIN,
  signBase64,
  signInWith,
  wallet,
  type Answer,
} from './sign-in-helpers.js';

interface Person {
  readonly kp: Keypair;
  readonly cookie: string;
  readonly memberId: string;
}

interface Org {
  readonly principalId: string;
  readonly first: string;
  readonly second: string;
}

async function person(h: MembersHarness, kp: Keypair = wallet()): Promise<Person> {
  const { answer, token } = await signInWith(h.call, kp, { client: `client-${randomUUID()}` });
  expect(answer.status).toBe(200);
  if (token === undefined) throw new Error('no session cookie');
  return { kp, cookie: token, memberId: (answer.json?.['member'] as { id: string }).id };
}

async function organisation(h: MembersHarness, owner: Person, name = 'Acme'): Promise<Org> {
  const made = await h.call('POST', '/v1/principals', { cookie: owner.cookie, body: { name } });
  expect(made.status).toBe(201);
  const principalId = (made.json?.['principal'] as { id: string }).id;
  const first = (made.json?.['project'] as { id: string }).id;
  const added = await h.call('POST', '/v1/projects', {
    cookie: owner.cookie,
    body: { principalId, name: `${name} two` },
  });
  expect(added.status).toBe(201);
  return { principalId, first, second: (added.json?.['project'] as { id: string }).id };
}

async function steppedUp(h: MembersHarness, who: Person): Promise<void> {
  const answer = await stepUpWith(h.call, who.kp, who.cookie);
  expect(answer.status).toBe(200);
}

async function invite(
  h: MembersHarness,
  who: Person,
  project: string,
  body: { address: string; role: string; projectIds?: string[] },
): Promise<Answer> {
  return h.call('POST', '/v1/invitations', { cookie: who.cookie, project, body });
}

async function invited(
  h: MembersHarness,
  who: Person,
  project: string,
  body: { address: string; role: string; projectIds?: string[] },
): Promise<{ token: string; id: string }> {
  const answer = await invite(h, who, project, body);
  expect(answer.status, JSON.stringify(answer.json)).toBe(201);
  return {
    token: String(answer.json?.['token']),
    id: (answer.json?.['invitation'] as { id: string }).id,
  };
}

async function accept(h: MembersHarness, who: Person, token: string): Promise<Answer> {
  return h.call('POST', '/v1/invitations/accept', { cookie: who.cookie, body: { token } });
}

function reasonOf(answer: Answer): unknown {
  return (answer.json?.['error'] as { reason?: unknown } | undefined)?.reason;
}

async function projectsOf(h: MembersHarness, who: Person): Promise<string[]> {
  const answer = await h.call('GET', '/v1/projects', { cookie: who.cookie });
  return ((answer.json?.['projects'] ?? []) as { id: string }[]).map((p) => p.id).sort();
}

/**
 * An owner with an organisation and a second person who joined it with
 * `role`; below admin, with the first project or with none.
 */
async function team(h: MembersHarness, role: string, access?: 'first' | 'none') {
  const owner = await person(h);
  const org = await organisation(h, owner);
  await steppedUp(h, owner);
  const joiner = await person(h);
  const { token } = await invited(h, owner, org.first, {
    address: joiner.kp.publicKey(),
    role,
    ...(access === undefined ? {} : { projectIds: access === 'first' ? [org.first] : [] }),
  });
  expect((await accept(h, joiner, token)).status).toBe(200);
  return { owner, org, joiner };
}

describe('inviting a wallet', () => {
  it('lets the invited wallet join once and see only the projects granted to it', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const dev = await person(h);
    const created = await invite(h, owner, org.first, {
      address: dev.kp.publicKey(),
      role: 'developer',
      projectIds: [org.first],
    });
    expect(created.status).toBe(201);
    const token = String(created.json?.['token']);
    expect(token).toMatch(/^ujinv_[A-Za-z0-9_-]{43}$/);
    expect(created.json?.['link']).toBe(`${ORIGIN}/app/team#invite=${token}`);
    expect(created.json?.['invitation']).toMatchObject({
      address: dev.kp.publicKey(),
      role: 'developer',
      projectIds: [org.first],
      invitedBy: owner.memberId,
      expired: false,
    });
    // Only the hash is kept.
    const stored = h.store.invitations[0];
    expect(stored?.tokenHex).toBe(invitationTokenHash(token)?.toString('hex'));
    expect(JSON.stringify(h.store.invitations)).not.toContain(token.slice(6));

    expect(await projectsOf(h, dev)).toEqual([]);
    const joined = await accept(h, dev, token);
    expect(joined.status).toBe(200);
    expect(joined.json).toEqual({
      principal: { id: org.principalId, name: 'Acme', role: 'developer' },
    });
    expect(await projectsOf(h, dev)).toEqual([org.first]);
    expect(
      (await h.call('GET', '/v1/projects', { cookie: owner.cookie })).json?.['projects'],
    ).toHaveLength(2);

    const again = await accept(h, dev, token);
    expect(again.status).toBe(422);
    expect(errorCode(again)).toBe('INVITATION_INVALID');
    expect(reasonOf(again)).toBe('USED');
    expect(h.store.auditActions).toEqual(['member.invited', 'member.added']);
  });

  it('refuses a link for another wallet and leaves it for the right one', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const dev = await person(h);
    const { token } = await invited(h, owner, org.first, {
      address: dev.kp.publicKey(),
      role: 'viewer',
      projectIds: [org.second],
    });
    const stranger = await person(h);
    const refused = await accept(h, stranger, token);
    expect(errorCode(refused)).toBe('INVITATION_INVALID');
    expect(reasonOf(refused)).toBe('WALLET_MISMATCH');
    expect(await projectsOf(h, stranger)).toEqual([]);
    expect((await accept(h, dev, token)).status).toBe(200);
    expect(await projectsOf(h, dev)).toEqual([org.second]);
  });

  it('refuses a lapsed link, an unknown one and one that is not a token at all', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const dev = await person(h);
    const { token } = await invited(h, owner, org.first, {
      address: dev.kp.publicKey(),
      role: 'developer',
      projectIds: [org.first],
    });
    const unknown = await accept(h, dev, newInvitationToken());
    expect(reasonOf(unknown)).toBe('UNKNOWN');
    const junk = await accept(h, dev, 'not-a-token');
    expect(reasonOf(junk)).toBe('UNKNOWN');
    h.clock.now += INVITATION_TTL_SECONDS * 1000;
    const lapsed = await accept(h, dev, token);
    expect(reasonOf(lapsed)).toBe('EXPIRED');
    expect(await projectsOf(h, dev)).toEqual([]);
  });

  it('withdraws the open invitation when the same wallet is invited again, or on request', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const dev = await person(h);
    const address = dev.kp.publicKey();
    const first = await invited(h, owner, org.first, { address, role: 'viewer', projectIds: [] });
    const second = await invited(h, owner, org.first, { address, role: 'viewer', projectIds: [] });
    expect(reasonOf(await accept(h, dev, first.token))).toBe('REVOKED');
    const withdrawn = await h.call('DELETE', `/v1/invitations/${second.id}`, {
      cookie: owner.cookie,
      project: org.first,
    });
    expect(withdrawn.json).toEqual({ revoked: true });
    expect(
      errorCode(
        await h.call('DELETE', `/v1/invitations/${second.id}`, {
          cookie: owner.cookie,
          project: org.first,
        }),
      ),
    ).toBe('NOT_FOUND');
    expect(reasonOf(await accept(h, dev, second.token))).toBe('REVOKED');
  });

  it('dies with the rights of whoever sent it', async () => {
    const h = membersHarness();
    const { owner, org, joiner: admin } = await team(h, 'admin');
    await steppedUp(h, admin);
    const dev = await person(h);
    const { token } = await invited(h, admin, org.first, {
      address: dev.kp.publicKey(),
      role: 'developer',
      projectIds: [org.first],
    });
    const demoted = await h.call('PATCH', `/v1/members/${admin.memberId}`, {
      cookie: owner.cookie,
      project: org.first,
      body: { role: 'developer', projectIds: [org.first] },
    });
    expect(demoted.status).toBe(200);
    expect(reasonOf(await accept(h, dev, token))).toBe('REVOKED');
  });

  it('refuses a wallet already in, a bad address, and projects for an owner or an admin', async () => {
    const h = membersHarness();
    const { owner, org, joiner } = await team(h, 'developer', 'none');
    const exists = await invite(h, owner, org.first, {
      address: joiner.kp.publicKey(),
      role: 'viewer',
    });
    expect(errorCode(exists)).toBe('MEMBER_EXISTS');
    const bad = await invite(h, owner, org.first, { address: 'GNOTANADDRESS', role: 'viewer' });
    expect(errorCode(bad)).toBe('INVALID_REQUEST');
    expect(bad.json?.['error']).toMatchObject({
      details: [{ path: 'body.address', issue: 'invalid_address' }],
    });
    const narrowed = await invite(h, owner, org.first, {
      address: wallet().publicKey(),
      role: 'admin',
      projectIds: [org.first],
    });
    expect(narrowed.json?.['error']).toMatchObject({
      code: 'INVALID_REQUEST',
      details: [{ path: 'body.projectIds', issue: 'invalid_projects' }],
    });
    const unknownRole = await invite(h, owner, org.first, {
      address: wallet().publicKey(),
      role: 'superuser',
    });
    expect(errorCode(unknownRole)).toBe('INVALID_REQUEST');
  });

  it('never shows the secret again, nor in a log, nor an address in a log', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const dev = await person(h);
    const { token } = await invited(h, owner, org.first, {
      address: dev.kp.publicKey(),
      role: 'viewer',
      projectIds: [org.first],
    });
    const listed = await h.call('GET', '/v1/members', { cookie: owner.cookie, project: org.first });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.json)).not.toContain(token);
    expect(listed.json?.['invitations']).toHaveLength(1);
    await accept(h, dev, token);
    expect(h.lines.some((line) => line.includes('event=invitation_accepted'))).toBe(true);
    for (const line of h.lines) {
      expect(line).not.toContain(token.slice(6));
      expect(line).not.toMatch(/G[A-Z2-7]{55}/);
    }
  });
});

describe('step up', () => {
  it('is asked for by every change, and lapses after five minutes', async () => {
    const h = membersHarness();
    const { owner, org, joiner } = await team(h, 'developer', 'first');
    h.clock.now += (STEP_UP_WINDOW_SECONDS + 1) * 1000;
    const tries: [string, string, unknown][] = [
      ['POST', '/v1/invitations', { address: wallet().publicKey(), role: 'viewer' }],
      ['PATCH', `/v1/members/${joiner.memberId}`, { role: 'viewer' }],
      ['DELETE', `/v1/members/${joiner.memberId}`, undefined],
      ['DELETE', `/v1/invitations/${randomUUID()}`, undefined],
    ];
    for (const [method, path, body] of tries) {
      const answer = await h.call(method, path, {
        cookie: owner.cookie,
        project: org.first,
        ...(body === undefined ? {} : { body }),
      });
      expect(answer.status, path).toBe(403);
      expect(errorCode(answer), path).toBe('STEP_UP_REQUIRED');
    }
    await steppedUp(h, owner);
    const changed = await h.call('PATCH', `/v1/members/${joiner.memberId}`, {
      cookie: owner.cookie,
      project: org.first,
      body: { role: 'viewer' },
    });
    expect(changed.status).toBe(200);
  });

  it('refuses a sign in signature, a reused challenge and another key', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    // A sign in challenge for the same wallet, signed properly.
    const signIn = await h.call('POST', '/v1/auth/challenge', {
      body: { address: owner.kp.publicKey() },
    });
    const forged = await h.call('POST', '/v1/auth/step-up', {
      cookie: owner.cookie,
      body: {
        challengeId: String(signIn.json?.['challengeId']),
        signature: signBase64(owner.kp, String(signIn.json?.['message'])),
      },
    });
    expect(errorCode(forged)).toBe('STEP_UP_FAILED');

    const challenge = await h.call('POST', '/v1/auth/step-up/challenge', { cookie: owner.cookie });
    expect(challenge.status).toBe(201);
    const message = String(challenge.json?.['message']);
    expect(message).toContain('asks you to confirm a sensitive change with your wallet.');
    expect(message).toContain(`Address: ${owner.kp.publicKey()}`);
    const wrongKey = await h.call('POST', '/v1/auth/step-up', {
      cookie: owner.cookie,
      body: {
        challengeId: String(challenge.json?.['challengeId']),
        signature: signBase64(wallet(), message),
      },
    });
    expect(errorCode(wrongKey)).toBe('STEP_UP_FAILED');
    expect(h.store.events).toContain('mfa_failed');
    // Spent by the failed try, so the right key cannot use it either.
    const reused = await h.call('POST', '/v1/auth/step-up', {
      cookie: owner.cookie,
      body: {
        challengeId: String(challenge.json?.['challengeId']),
        signature: signBase64(owner.kp, message),
      },
    });
    expect(errorCode(reused)).toBe('STEP_UP_FAILED');
    const still = await invite(h, owner, org.first, {
      address: wallet().publicKey(),
      role: 'viewer',
    });
    expect(errorCode(still)).toBe('STEP_UP_REQUIRED');
  });

  it('needs a session, and a write from the app origin', async () => {
    const h = membersHarness();
    expect(errorCode(await h.call('POST', '/v1/auth/step-up/challenge'))).toBe('SESSION_INVALID');
    const owner = await person(h);
    const forged = await h.call('POST', '/v1/auth/step-up/challenge', {
      cookie: owner.cookie,
      origin: 'https://evil.example',
    });
    expect(errorCode(forged)).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('limits how often a person asks', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const answers: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      answers.push(
        (await h.call('POST', '/v1/auth/step-up/challenge', { cookie: owner.cookie })).status,
      );
    }
    expect(answers).toEqual([201, 201, 201, 201, 201, 429]);
  });
});

describe('roles', () => {
  it('never lets anyone hand out or touch a role above their own', async () => {
    const h = membersHarness();
    const { owner, org, joiner: admin } = await team(h, 'admin');
    await steppedUp(h, admin);
    const asAdmin = (method: string, path: string, body?: unknown) =>
      h.call(method, path, {
        cookie: admin.cookie,
        project: org.first,
        ...(body === undefined ? {} : { body }),
      });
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
      errorCode(await asAdmin('PATCH', `/v1/members/${admin.memberId}`, { role: 'owner' })),
    ).toBe('FORBIDDEN');
    const ok = await asAdmin('POST', '/v1/invitations', {
      address: wallet().publicKey(),
      role: 'developer',
      projectIds: [org.second],
    });
    expect(ok.status).toBe(201);
  });

  it('keeps members below admin out of member management', async () => {
    const h = membersHarness();
    const { org, joiner: dev } = await team(h, 'developer', 'none');
    await steppedUp(h, dev);
    // No project is listed for them, so the project itself is not found.
    const listed = await h.call('GET', '/v1/members', { cookie: dev.cookie, project: org.first });
    expect(errorCode(listed)).toBe('NOT_FOUND');
  });

  it('refuses a viewer or a developer who can open the project', async () => {
    for (const role of ['viewer', 'developer']) {
      const h = membersHarness();
      const { org, joiner } = await team(h, role, 'first');
      await steppedUp(h, joiner);
      const asJoiner = (method: string, path: string, body?: unknown) =>
        h.call(method, path, {
          cookie: joiner.cookie,
          project: org.first,
          ...(body === undefined ? {} : { body }),
        });
      expect(errorCode(await asJoiner('GET', '/v1/members')), role).toBe('FORBIDDEN');
      const tried = await asJoiner('POST', '/v1/invitations', {
        address: wallet().publicKey(),
        role: 'viewer',
      });
      expect(errorCode(tried), role).toBe('FORBIDDEN');
      expect(
        errorCode(await asJoiner('PATCH', `/v1/members/${joiner.memberId}`, { role: 'admin' })),
        role,
      ).toBe('FORBIDDEN');
    }
  });

  it('keeps the last owner', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const self = `/v1/members/${owner.memberId}`;
    const demote = await h.call('PATCH', self, {
      cookie: owner.cookie,
      project: org.first,
      body: { role: 'admin' },
    });
    expect(demote.status).toBe(409);
    expect(errorCode(demote)).toBe('LAST_OWNER');
    expect(
      errorCode(await h.call('DELETE', self, { cookie: owner.cookie, project: org.first })),
    ).toBe('LAST_OWNER');

    const second = await person(h);
    const { token } = await invited(h, owner, org.first, {
      address: second.kp.publicKey(),
      role: 'owner',
    });
    expect((await accept(h, second, token)).status).toBe(200);
    const stepDown = await h.call('PATCH', self, {
      cookie: owner.cookie,
      project: org.first,
      body: { role: 'admin' },
    });
    expect(stepDown.json?.['member']).toMatchObject({ role: 'admin', projectIds: null });
  });

  it('ends access on the next request when someone is demoted or removed', async () => {
    const h = membersHarness();
    const { owner, org, joiner: admin } = await team(h, 'admin');
    expect(await projectsOf(h, admin)).toEqual([org.first, org.second].sort());
    const changed = await h.call('PATCH', `/v1/members/${admin.memberId}`, {
      cookie: owner.cookie,
      project: org.first,
      body: { role: 'viewer', projectIds: [org.second] },
    });
    expect(changed.json?.['member']).toMatchObject({ role: 'viewer', projectIds: [org.second] });
    expect(await projectsOf(h, admin)).toEqual([org.second]);
    expect(
      errorCode(await h.call('GET', '/v1/members', { cookie: admin.cookie, project: org.second })),
    ).toBe('FORBIDDEN');

    const listed = await h.call('GET', '/v1/members', { cookie: owner.cookie, project: org.first });
    const members = listed.json?.['members'] as { id: string; role: string; projectIds: unknown }[];
    expect(members.find((m) => m.id === owner.memberId)).toMatchObject({
      role: 'owner',
      projectIds: null,
    });

    const removed = await h.call('DELETE', `/v1/members/${admin.memberId}`, {
      cookie: owner.cookie,
      project: org.first,
    });
    expect(removed.json).toEqual({ removed: true });
    expect(await projectsOf(h, admin)).toEqual([]);
    expect(
      errorCode(
        await h.call('DELETE', `/v1/members/${admin.memberId}`, {
          cookie: owner.cookie,
          project: org.first,
        }),
      ),
    ).toBe('NOT_FOUND');
    expect(h.store.auditActions).toContain('member.removed');
  });

  it('lets a removed member come back only through a new invitation', async () => {
    const h = membersHarness();
    const { owner, org, joiner } = await team(h, 'developer', 'first');
    await h.call('DELETE', `/v1/members/${joiner.memberId}`, {
      cookie: owner.cookie,
      project: org.first,
    });
    const { token } = await invited(h, owner, org.first, {
      address: joiner.kp.publicKey(),
      role: 'viewer',
      projectIds: [org.second],
    });
    expect((await accept(h, joiner, token)).status).toBe(200);
    expect(await projectsOf(h, joiner)).toEqual([org.second]);
  });
});

describe('other tenants', () => {
  it('cannot be reached by their ids or projects', async () => {
    const h = membersHarness();
    const a = await team(h, 'developer', 'none');
    const b = await team(h, 'developer', 'none');
    const { id: theirInvitation } = await invited(h, b.owner, b.org.first, {
      address: wallet().publicKey(),
      role: 'viewer',
    });
    const asA = (method: string, path: string, project: string, body?: unknown) =>
      h.call(method, path, {
        cookie: a.owner.cookie,
        project,
        ...(body === undefined ? {} : { body }),
      });
    expect(errorCode(await asA('GET', '/v1/members', b.org.first))).toBe('NOT_FOUND');
    expect(
      errorCode(
        await asA('PATCH', `/v1/members/${b.joiner.memberId}`, a.org.first, { role: 'viewer' }),
      ),
    ).toBe('NOT_FOUND');
    expect(errorCode(await asA('DELETE', `/v1/members/${b.owner.memberId}`, a.org.first))).toBe(
      'NOT_FOUND',
    );
    expect(errorCode(await asA('DELETE', `/v1/invitations/${theirInvitation}`, a.org.first))).toBe(
      'NOT_FOUND',
    );
    const leaked = await asA('POST', '/v1/invitations', a.org.first, {
      address: wallet().publicKey(),
      role: 'viewer',
      projectIds: [b.org.first],
    });
    expect(errorCode(leaked)).toBe('INVALID_REQUEST');
    const listed = await asA('GET', '/v1/members', a.org.first);
    const ids = (listed.json?.['members'] as { id: string }[]).map((m) => m.id);
    expect(ids).not.toContain(b.owner.memberId);
    expect(ids).not.toContain(b.joiner.memberId);
    expect(listed.json?.['invitations']).toEqual([]);
  });
});

describe('limits', () => {
  it('caps how many invitations one person sends in a burst', async () => {
    const h = membersHarness();
    const owner = await person(h);
    const org = await organisation(h, owner);
    await steppedUp(h, owner);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push(
        (await invite(h, owner, org.first, { address: wallet().publicKey(), role: 'viewer' }))
          .status,
      );
    }
    expect(statuses.slice(0, 10)).toEqual(Array<number>(10).fill(201));
    expect(statuses[10]).toBe(429);
  });

  it('caps how many links one person tries', async () => {
    const h = membersHarness();
    const someone = await person(h);
    const answers: unknown[] = [];
    for (let i = 0; i < 6; i += 1) {
      answers.push(errorCode(await accept(h, someone, newInvitationToken())));
    }
    expect(answers).toEqual([...Array<string>(5).fill('INVITATION_INVALID'), 'RATE_LIMITED']);
  });
});

describe('the OpenAPI document', () => {
  it('lists the member routes with the errors they answer', async () => {
    const h = membersHarness();
    const res = await h.call('GET', '/v1/openapi.json');
    const paths = res.json?.['paths'] as Record<string, Record<string, { responses: object }>>;
    expect(Object.keys(paths['/v1/members'] ?? {})).toEqual(['get']);
    expect(Object.keys(paths['/v1/members/{id}'] ?? {}).sort()).toEqual(['delete', 'patch']);
    expect(Object.keys(paths['/v1/invitations'] ?? {})).toEqual(['post']);
    expect(Object.keys(paths['/v1/invitations/accept'] ?? {})).toEqual(['post']);
    expect(Object.keys(paths['/v1/auth/step-up'] ?? {})).toEqual(['post']);
    expect(Object.keys(paths['/v1/members/{id}']?.['patch']?.responses ?? {})).toEqual(
      expect.arrayContaining(['403', '404', '409']),
    );
  });
});
