// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import type { IncomingMessage } from 'node:http';

import { describe, expect, it } from 'vitest';

import { SignInError, type ActiveSession } from '../auth/sign-in.js';
import { sessionCookie, sessionOwners } from './owners.js';

const ORIGIN = 'https://ujira.co';
const OWNER = 'GBT7ITQKEX3Z2YWIYLPRQ5W3JLA2TJ3JTABB765ZYNG7VLX5YYUPI3DT';
const MEMBER = 'GBCLDPSCSUMI63SESVZ62DS5O6OPDZIHTHPMURENCPJQLECT2H3CHCKL';
const CONTRACT = 'CDEEDQ64YS6XHBTWC3QLS5JWOLI3LSO46VDDZE66FW6CZGHZNRDV4GZW';
const PROJECT = '0b6f8a52-7a4e-4c39-9d1e-2f0c5f3b9a11';
const TOKEN = 'a'.repeat(43);
const mandate = { id: CONTRACT, principal: OWNER };

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function session(wallet: string, role?: string, projectId: string | null = null): ActiveSession {
  return {
    sessionId: 's',
    memberId: 'm',
    walletAddress: wallet,
    idleExpiresAt: new Date(0),
    absoluteExpiresAt: new Date(0),
    access: role === undefined || projectId === null ? null : { principalId: 'p', projectId, role },
    tokenSha256: Buffer.alloc(32),
  };
}

/** A sign in service where TOKEN is the wallet's session, with a role in PROJECT if given. */
function signInAs(wallet: string, role?: string) {
  const seen: (string | null)[] = [];
  return {
    seen,
    resolve(token: string | undefined, projectId: string | null): Promise<ActiveSession> {
      seen.push(projectId);
      if (token !== TOKEN) return Promise.reject(new SignInError('SESSION_INVALID', 'no'));
      return Promise.resolve(session(wallet, role, projectId === PROJECT ? projectId : null));
    },
  };
}

const filed = (contract: string) =>
  Promise.resolve(contract === CONTRACT ? { projectId: PROJECT } : undefined);

describe('sessionCookie', () => {
  it('reads the session cookie among others, and nothing else', () => {
    expect(sessionCookie(undefined)).toBeUndefined();
    expect(sessionCookie('')).toBeUndefined();
    expect(sessionCookie('other=1')).toBeUndefined();
    expect(sessionCookie(`other=1; ujira_session=${TOKEN}; x=2`)).toBe(TOKEN);
    expect(sessionCookie(`ujira_session=${TOKEN}`)).toBe(TOKEN);
    expect(sessionCookie('ujira_session=')).toBeUndefined();
    expect(sessionCookie('ujira_sessionx=1; noequals')).toBeUndefined();
    // The first one wins, as the /v1 cookie reader takes it.
    expect(sessionCookie(`ujira_session=${TOKEN}; ujira_session=b`)).toBe(TOKEN);
  });
});

describe('sessionOwners', () => {
  it('finds no session without the cookie, and never asks the sign in service', async () => {
    const signIn = signInAs(OWNER);
    const owners = sessionOwners({ signIn, origin: ORIGIN });
    expect(await owners.sessionOf(request({}))).toBeUndefined();
    expect(await owners.sessionOf(request({ cookie: 'other=1' }))).toBeUndefined();
    expect(signIn.seen).toEqual([]);
  });

  it('finds no session for a cookie the sign in service refuses', async () => {
    const owners = sessionOwners({ signIn: signInAs(OWNER), origin: ORIGIN });
    expect(await owners.sessionOf(request({ cookie: 'ujira_session=nope' }))).toBeUndefined();
  });

  it('lets a failure that is not a refusal through', async () => {
    const owners = sessionOwners({
      signIn: { resolve: () => Promise.reject(new Error('database down')) },
      origin: ORIGIN,
    });
    await expect(owners.sessionOf(request({ cookie: `ujira_session=${TOKEN}` }))).rejects.toThrow(
      'database down',
    );
  });

  it("recognises the mandate's own wallet for reads and writes", async () => {
    const owners = sessionOwners({ signIn: signInAs(OWNER), origin: ORIGIN });
    const s = await owners.sessionOf(request({ cookie: `ujira_session=${TOKEN}` }));
    expect(await s?.mayAct(mandate, 'read')).toBe(true);
    expect(await s?.mayAct(mandate, 'write')).toBe(true);
    expect(await s?.mayAct({ id: CONTRACT, principal: MEMBER }, 'read')).toBe(false);
  });

  it('recognises a member of the project the mandate is filed under, by role', async () => {
    const cookie = { cookie: `ujira_session=${TOKEN}` };
    const developer = sessionOwners({
      signIn: signInAs(MEMBER, 'developer'),
      origin: ORIGIN,
      tenantOf: filed,
    });
    const dev = await developer.sessionOf(request(cookie));
    expect(await dev?.mayAct(mandate, 'write')).toBe(true);
    const viewer = sessionOwners({
      signIn: signInAs(MEMBER, 'viewer'),
      origin: ORIGIN,
      tenantOf: filed,
    });
    const view = await viewer.sessionOf(request(cookie));
    expect(await view?.mayAct(mandate, 'read')).toBe(true);
    expect(await view?.mayAct(mandate, 'write')).toBe(false);
    // A contract the store never filed has no members to find.
    expect(await view?.mayAct({ id: 'CUNFILED', principal: OWNER }, 'read')).toBe(false);
  });

  it('knows only the wallet when the store keeps no tenants', async () => {
    const signIn = signInAs(MEMBER, 'owner');
    const owners = sessionOwners({ signIn, origin: ORIGIN });
    const s = await owners.sessionOf(request({ cookie: `ujira_session=${TOKEN}` }));
    expect(await s?.mayAct(mandate, 'read')).toBe(false);
    expect(signIn.seen).toEqual([null]);
  });

  it('never takes a write sent from another site, even from the owner', async () => {
    const owners = sessionOwners({ signIn: signInAs(OWNER), origin: ORIGIN });
    const cookie = `ujira_session=${TOKEN}`;
    const elsewhere = await owners.sessionOf(request({ cookie, origin: 'https://evil.example' }));
    expect(await elsewhere?.mayAct(mandate, 'read')).toBe(true);
    expect(await elsewhere?.mayAct(mandate, 'write')).toBe(false);
    const app = await owners.sessionOf(request({ cookie, origin: ORIGIN }));
    expect(await app?.mayAct(mandate, 'write')).toBe(true);
  });
});
