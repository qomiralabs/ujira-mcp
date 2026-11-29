// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How many principals one wallet may own and how many projects one principal
// may have, on /v1 with the memory store. A free wallet can sign in, so
// without these one person could fan out into any number of fee allowances.
// The same caps on Postgres, with racing creates, are in
// tenancy-limits.db.test.ts.

import { randomUUID } from 'node:crypto';

import { Validator } from '@seriousme/openapi-schema-validator';
import type { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { EngineError } from '../src/errors.js';
import {
  DEFAULT_TENANCY_LIMITS,
  loadTenancyLimits,
  type TenancyLimits,
} from '../src/tenancy/tenancy.js';
import { errorCode, signInWith, wallet, type Answer } from './sign-in-helpers.js';
import { tenancyHarness, type TenancyHarness } from './tenancy-helpers.js';

async function signedIn(h: TenancyHarness, kp: Keypair = wallet()): Promise<string> {
  const { token } = await signInWith(h.call, kp, { client: randomUUID() });
  if (token === undefined) throw new Error('no session cookie');
  return token;
}

function messageOf(answer: Answer): string {
  return String((answer.json?.['error'] as { message?: unknown } | undefined)?.message);
}

async function newPrincipal(h: TenancyHarness, cookie: string, name: string): Promise<Answer> {
  return h.call('POST', '/v1/principals', { cookie, body: { name } });
}

async function newProject(
  h: TenancyHarness,
  cookie: string,
  principalId: string,
  name: string,
): Promise<Answer> {
  return h.call('POST', '/v1/projects', { cookie, body: { principalId, name } });
}

function harness(limits: Partial<TenancyLimits> = {}): TenancyHarness {
  return tenancyHarness({ limits: { ...DEFAULT_TENANCY_LIMITS, ...limits } });
}

describe('principals per wallet', () => {
  it('lets a wallet own up to the limit, then refuses in plain words and writes nothing', async () => {
    const h = harness({ principalsPerMember: 2 });
    const cookie = await signedIn(h);
    expect((await newPrincipal(h, cookie, 'One')).status).toBe(201);
    expect((await newPrincipal(h, cookie, 'Two')).status).toBe(201);
    const projectsBefore = h.store.projectRows.size;
    const auditBefore = h.store.audit.length;

    const over = await newPrincipal(h, cookie, 'Three');
    expect(over.status).toBe(409);
    expect(errorCode(over)).toBe('PRINCIPAL_LIMIT_REACHED');
    expect(messageOf(over)).toBe('You already own the most organisations one wallet can (2)');
    expect(h.store.projectRows.size).toBe(projectsBefore);
    expect(h.store.audit.length).toBe(auditBefore);
    const me = await h.call('GET', '/v1/me', { cookie });
    expect((me.json?.['principals'] as unknown[]).length).toBe(2);
  });

  it('counts each wallet on its own', async () => {
    const h = harness({ principalsPerMember: 1 });
    const alice = await signedIn(h);
    const bob = await signedIn(h);
    expect((await newPrincipal(h, alice, 'Acme')).status).toBe(201);
    expect(errorCode(await newPrincipal(h, alice, 'Acme two'))).toBe('PRINCIPAL_LIMIT_REACHED');
    expect((await newPrincipal(h, bob, 'Globex')).status).toBe(201);
  });

  it('counts only the principals a wallet owns, not the ones it was added to', async () => {
    const h = harness({ principalsPerMember: 1 });
    const ownerKey = wallet();
    const owner = await signedIn(h, ownerKey);
    const made = await newPrincipal(h, owner, 'Acme');
    const principalId = (made.json?.['principal'] as { id: string }).id;
    const guestKey = wallet();
    const guest = await signedIn(h, guestKey);
    h.store.addMember(guestKey.publicKey(), principalId, 'admin');
    expect((await newPrincipal(h, guest, 'Their own')).status).toBe(201);
  });

  it('allows three by default', async () => {
    const h = tenancyHarness();
    const cookie = await signedIn(h);
    for (const name of ['One', 'Two', 'Three']) {
      expect((await newPrincipal(h, cookie, name)).status).toBe(201);
    }
    expect(errorCode(await newPrincipal(h, cookie, 'Four'))).toBe('PRINCIPAL_LIMIT_REACHED');
  });

  it('logs the refusal with ids and the limit, never a name or an address', async () => {
    const h = harness({ principalsPerMember: 1 });
    const kp = wallet();
    const cookie = await signedIn(h, kp);
    await newPrincipal(h, cookie, 'Acme Holdings');
    await newPrincipal(h, cookie, 'Acme Secret');
    const refused = h.lines.filter((l) => l.startsWith('event=principal_limit_reached '));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain('limit=1');
    expect(refused[0]).toMatch(/member=[0-9a-f-]{36}/);
    for (const line of h.lines) {
      expect(line).not.toContain('Acme');
      expect(line).not.toContain(kp.publicKey());
    }
  });
});

describe('projects per principal', () => {
  async function principal(h: TenancyHarness, cookie: string): Promise<string> {
    const made = await newPrincipal(h, cookie, 'Acme');
    expect(made.status).toBe(201);
    return (made.json?.['principal'] as { id: string }).id;
  }

  it('counts the first project, refuses past the limit in plain words and writes nothing', async () => {
    const h = harness({ projectsPerPrincipal: 2 });
    const cookie = await signedIn(h);
    const principalId = await principal(h, cookie);
    expect((await newProject(h, cookie, principalId, 'Payroll')).status).toBe(201);
    const before = h.store.projectRows.size;
    const auditBefore = h.store.audit.length;

    const over = await newProject(h, cookie, principalId, 'Bonuses');
    expect(over.status).toBe(409);
    expect(errorCode(over)).toBe('PROJECT_LIMIT_REACHED');
    expect(messageOf(over)).toBe('This organisation already has the most projects it can (2)');
    expect(h.store.projectRows.size).toBe(before);
    expect(h.store.audit.length).toBe(auditBefore);
    const refused = h.lines.filter((l) => l.startsWith('event=project_limit_reached '));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(`principal=${principalId}`);
  });

  it('holds each principal to its own count', async () => {
    const h = harness({ projectsPerPrincipal: 1 });
    const cookie = await signedIn(h);
    const first = await principal(h, cookie);
    const second = await principal(h, cookie);
    expect(errorCode(await newProject(h, cookie, first, 'More'))).toBe('PROJECT_LIMIT_REACHED');
    expect(errorCode(await newProject(h, cookie, second, 'More'))).toBe('PROJECT_LIMIT_REACHED');
    const other = await signedIn(h);
    const theirs = await principal(h, other);
    expect(theirs).not.toBe(first);
    expect(h.store.projectRows.size).toBe(3);
  });

  it('allows ten by default, Main included', async () => {
    const h = tenancyHarness();
    const cookie = await signedIn(h);
    const principalId = await principal(h, cookie);
    for (let n = 2; n <= 10; n += 1) {
      expect((await newProject(h, cookie, principalId, `Project ${String(n)}`)).status).toBe(201);
    }
    expect(errorCode(await newProject(h, cookie, principalId, 'Eleven'))).toBe(
      'PROJECT_LIMIT_REACHED',
    );
  });

  it('answers a role or a stranger as before, without counting', async () => {
    const h = harness({ projectsPerPrincipal: 1 });
    const cookie = await signedIn(h);
    const stranger = await signedIn(h);
    const principalId = await principal(h, cookie);
    expect(errorCode(await newProject(h, stranger, principalId, 'Inside'))).toBe('NOT_FOUND');
    expect(h.lines.some((l) => l.startsWith('event=project_limit_reached '))).toBe(false);
  });
});

describe('settings', () => {
  it('reads both limits, with the testnet defaults', () => {
    expect(loadTenancyLimits({})).toEqual({ principalsPerMember: 3, projectsPerPrincipal: 10 });
    expect(
      loadTenancyLimits({
        UJIRA_MAX_PRINCIPALS_PER_MEMBER: '5',
        UJIRA_MAX_PROJECTS_PER_PRINCIPAL: '',
      }),
    ).toEqual({ principalsPerMember: 5, projectsPerPrincipal: 10 });
    expect(loadTenancyLimits({ UJIRA_MAX_PROJECTS_PER_PRINCIPAL: '25' })).toEqual({
      principalsPerMember: 3,
      projectsPerPrincipal: 25,
    });
  });

  it('refuses anything but a whole number from 1 to 10000, naming the key', () => {
    for (const bad of ['0', '-1', '2.5', '1e3', 'many', '10001', '123456']) {
      expect(() => loadTenancyLimits({ UJIRA_MAX_PRINCIPALS_PER_MEMBER: bad })).toThrow(
        EngineError,
      );
    }
    expect(() => loadTenancyLimits({ UJIRA_MAX_PROJECTS_PER_PRINCIPAL: 'x' })).toThrow(
      /UJIRA_MAX_PROJECTS_PER_PRINCIPAL/,
    );
  });
});

describe('the OpenAPI document', () => {
  it('lists each refusal on its route, and stays valid', async () => {
    const h = tenancyHarness();
    const res = await h.call('GET', '/v1/openapi.json');
    expect((await new Validator().validate(res.json ?? {})).errors).toBeUndefined();
    const paths = (res.json?.['paths'] ?? {}) as Record<
      string,
      Record<string, { responses: Record<string, { description: string }> }>
    >;
    expect(paths['/v1/principals']?.['post']?.responses['409']?.description).toContain(
      'PRINCIPAL_LIMIT_REACHED',
    );
    expect(paths['/v1/projects']?.['post']?.responses['409']?.description).toContain(
      'PROJECT_LIMIT_REACHED',
    );
  });
});
