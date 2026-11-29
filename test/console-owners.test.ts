// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The old console with sign in on: a registry mandate answers in full only to
// a session that may act for it. Anyone else gets no payouts, no recipient
// names and masked addresses, and the public demo mandate stays as open as it
// always was. The sessions are resolved by a stand in for the sign in
// service, through the same owner check the server wires to the real one.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { scValToNative } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { SignInError, type ActiveSession } from '../src/auth/sign-in.js';
import { SESSION_COOKIE, newSessionToken } from '../src/auth/session-token.js';
import { sessionOwners } from '../src/console/owners.js';
import { defaultRecipientRef } from '../src/ids.js';
import {
  api,
  consoleSettings,
  errorCode,
  keypair,
  owner,
  startConsole,
  stop,
  type World,
} from './console-helpers.js';
import { MANDATE, UNIT } from './fake-rpc.js';
import { alice, bob } from './helpers.js';

const APP_ORIGIN = 'https://ujira.co';
const PROJECT = '0b6f8a52-7a4e-4c39-9d1e-2f0c5f3b9a11';
const PRINCIPAL = '5d2c1e0f-3b4a-4f6e-8a9b-1c2d3e4f5a6b';
const DISTRIBUTION = keypair('sdp-distribution').publicKey();
const usdc = (n: bigint) => (n * UNIT).toString();

/** Sessions by cookie value, answered as the sign in service answers them. */
class FakeSessions {
  private readonly byToken = new Map<
    string,
    { wallet: string; projects: ReadonlyMap<string, string> }
  >();

  /** A live session for the wallet, a member of each project named with its role. */
  add(wallet: string, projects: Readonly<Record<string, string>> = {}): string {
    const token = newSessionToken();
    this.byToken.set(token, { wallet, projects: new Map(Object.entries(projects)) });
    return token;
  }

  resolve(token: string | undefined, projectId: string | null): Promise<ActiveSession> {
    const found = token === undefined ? undefined : this.byToken.get(token);
    if (found === undefined) {
      return Promise.reject(new SignInError('SESSION_INVALID', 'not a session'));
    }
    const role = projectId === null ? undefined : found.projects.get(projectId);
    return Promise.resolve({
      sessionId: 'session',
      memberId: `member:${found.wallet}`,
      walletAddress: found.wallet,
      idleExpiresAt: new Date('2030-01-01T00:00:00Z'),
      absoluteExpiresAt: new Date('2030-01-01T00:00:00Z'),
      access:
        role === undefined || projectId === null
          ? null
          : { principalId: PRINCIPAL, projectId, role },
      tokenSha256: Buffer.alloc(32),
    });
  }
}

const open: World[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => stop(w.server)));
});

interface Started extends World {
  sessions: FakeSessions;
  /** The owner wallet's own session cookie. */
  ownerCookie: Record<string, string>;
}

async function start(
  o: { publicDemo?: string; sdp?: boolean; payoutsPerHour?: number; filed?: boolean } = {},
): Promise<Started> {
  const sessions = new FakeSessions();
  const w = await startConsole({
    settings: consoleSettings({ signIn: true }, { mandatePayoutsPerHour: o.payoutsPerHour ?? 20 }),
    owners: sessionOwners({
      signIn: sessions,
      origin: APP_ORIGIN,
      // The mandate is filed under one project, as the Postgres store files it.
      ...(o.filed === false
        ? {}
        : {
            tenantOf: (contract: string) =>
              Promise.resolve(contract === MANDATE ? { projectId: PROJECT } : undefined),
          }),
    }),
    ...(o.publicDemo === undefined ? {} : { publicDemo: o.publicDemo }),
    ...(o.sdp === true
      ? {
          sdp: {
            client: {} as never,
            distributionAccount: DISTRIBUTION,
            assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
          },
        }
      : {}),
  });
  open.push(w);
  await w.registry.upsertRecipients(MANDATE, [
    { label: 'alice', address: alice, recipientRef: defaultRecipientRef(alice) },
    { label: 'bob', address: bob, recipientRef: defaultRecipientRef(bob) },
  ]);
  return { ...w, sessions, ownerCookie: cookie(sessions.add(owner.publicKey())) };
}

function cookie(token: string): Record<string, string> {
  return { cookie: `other=1; ${SESSION_COOKIE}=${token}` };
}

const payout = (taskId: string) => ({
  recipient: alice,
  amount: usdc(1n),
  rail: 'usdc',
  taskId,
});

async function receiptCount(w: World): Promise<number> {
  const { json } = await api(w.base, `/api/mandates/${MANDATE}/receipts`);
  return (json['receipts'] as unknown[]).length;
}

async function connect(base: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/m/${MANDATE}/mcp`), {
    requestInit: { headers },
  });
  await client.connect(transport as Transport);
  return client;
}

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { text: string }[])[0]?.text ?? '';
}

describe('console with sign in on: payout requests on a registry mandate', () => {
  it('refuses a request without a session with 403 in the console error shape', async () => {
    const w = await start();
    const res = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'));
    expect(res.status).toBe(403);
    expect(res.json).toEqual({
      error: {
        code: 'not_owner',
        message: 'Only the owner of this mandate, signed in, can request payouts on it',
      },
    });
    expect(await receiptCount(w)).toBe(0);
  });

  it("refuses a session that is not the owner's, and a cookie that is not a session", async () => {
    const w = await start();
    const stranger = cookie(w.sessions.add(keypair('stranger').publicKey()));
    const other = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'), {
      ...stranger,
    });
    expect(other.status).toBe(403);
    const forged = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-2'), {
      ...cookie(newSessionToken()),
    });
    expect(forged.status).toBe(403);
    expect(await receiptCount(w)).toBe(0);
  });

  it("pays for the owner's own session", async () => {
    const w = await start();
    const res = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'), {
      ...w.ownerCookie,
      origin: APP_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ outcome: 'paid', destination: alice });
  });

  it('pays for a member of the project the mandate is filed under whose role may write', async () => {
    const w = await start();
    const developer = cookie(
      w.sessions.add(keypair('developer').publicKey(), { [PROJECT]: 'developer' }),
    );
    const viewer = cookie(w.sessions.add(keypair('viewer').publicKey(), { [PROJECT]: 'viewer' }));
    const paid = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'), {
      ...developer,
    });
    expect(paid.json['outcome']).toBe('paid');
    const refused = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-2'), {
      ...viewer,
    });
    expect(refused.status).toBe(403);
    // A viewer may still read the mandate in full.
    const view = await api(w.base, `/api/mandates/${MANDATE}`, undefined, viewer);
    expect(view.json['recipients']).toEqual([
      { label: 'alice', address: alice, recipientRef: defaultRecipientRef(alice) },
      { label: 'bob', address: bob, recipientRef: defaultRecipientRef(bob) },
    ]);
  });

  it("refuses the owner's session on a write sent from another site", async () => {
    const w = await start();
    const res = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'), {
      ...w.ownerCookie,
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
    expect(await receiptCount(w)).toBe(0);
  });

  it("does not let refused requests use up the mandate's hourly payouts", async () => {
    const w = await start({ payoutsPerHour: 1 });
    for (const task of ['a', 'b', 'c']) {
      const refused = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout(task));
      expect(refused.status).toBe(403);
    }
    const paid = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('d'), {
      ...w.ownerCookie,
    });
    expect(paid.json['outcome']).toBe('paid');
  });

  it('refuses request_payout over the mandate MCP without the session, and pays with it', async () => {
    const w = await start();
    const anyone = await connect(w.base);
    const refused = await anyone.callTool({
      name: 'request_payout',
      arguments: { recipient: alice, amount: usdc(1n), task_id: 'over-mcp' },
    });
    expect(refused.isError).toBe(true);
    expect(toolText(refused)).toMatch(/^forbidden: /);
    // Reading stays open.
    const listed = await anyone.callTool({ name: 'list_receipts', arguments: {} });
    expect(listed.isError).not.toBe(true);
    await anyone.close();
    expect(await receiptCount(w)).toBe(0);

    const mine = await connect(w.base, w.ownerCookie);
    const paid = await mine.callTool({
      name: 'request_payout',
      arguments: { recipient: 'alice', amount: usdc(1n), task_id: 'over-mcp' },
    });
    expect(JSON.parse(toolText(paid))).toMatchObject({ outcome: 'paid', destination: alice });
    await mine.close();
  });
});

describe('console with sign in on: recipient names and addresses', () => {
  const masked = (address: string) => `${address.slice(0, 4)}...${address.slice(-4)}`;

  it('shows a registry mandate to anyone else with masked addresses and no names', async () => {
    const w = await start();
    const { status, json } = await api(w.base, `/api/mandates/${MANDATE}`);
    expect(status).toBe(200);
    expect(json['recipients']).toEqual([{ address: masked(alice) }, { address: masked(bob) }]);
    const text = JSON.stringify(json);
    expect(text).not.toContain(alice);
    expect(text).not.toContain(bob);
    expect(text).not.toContain('"alice"');
    // The rules and state are on chain for anyone to read, so they stay.
    expect(json).toMatchObject({ id: MANDATE, state: { balance: usdc(500n) } });
  });

  it("shows the owner's session every name and full address", async () => {
    const w = await start();
    const { json } = await api(w.base, `/api/mandates/${MANDATE}`, undefined, w.ownerCookie);
    expect(json['recipients']).toEqual([
      { label: 'alice', address: alice, recipientRef: defaultRecipientRef(alice) },
      { label: 'bob', address: bob, recipientRef: defaultRecipientRef(bob) },
    ]);
  });

  it('masks payouts for anyone else, and resolves names only for the owner', async () => {
    const w = await start();
    await api(w.base, `/api/mandates/${MANDATE}/agent/request`, payout('t-1'), w.ownerCookie);
    const theirs = await api(w.base, `/api/mandates/${MANDATE}/payouts`);
    const row = (theirs.json['payouts'] as Record<string, unknown>[])[0];
    expect(row).toMatchObject({ taskId: 't-1', recipient: masked(alice), recipientLabel: null });
    const mine = await api(w.base, `/api/mandates/${MANDATE}/payouts`, undefined, w.ownerCookie);
    expect((mine.json['payouts'] as Record<string, unknown>[])[0]).toMatchObject({
      recipient: alice,
      recipientLabel: 'alice',
    });

    const quote = { recipient: 'alice', amount: usdc(1n), rail: 'usdc' };
    const guessed = await api(w.base, `/api/mandates/${MANDATE}/agent/quote`, quote);
    expect(errorCode(guessed.json)).toBe('input_invalid');
    const owned = await api(w.base, `/api/mandates/${MANDATE}/agent/quote`, quote, w.ownerCookie);
    expect(owned.json).toMatchObject({ decision: 'allowed', destination: alice });
  });

  it('keeps names and addresses out of the mandate MCP for anyone else', async () => {
    const w = await start();
    const anyone = await connect(w.base);
    const instructions = anyone.getInstructions() ?? '';
    const tools = JSON.stringify((await anyone.listTools()).tools);
    for (const text of [instructions, tools]) {
      expect(text).not.toContain(alice);
      expect(text).not.toContain(bob);
      expect(text).not.toContain('alice (');
    }
    expect(instructions).toContain('2 recipients');
    expect(instructions).toContain(MANDATE);
    await anyone.close();

    const mine = await connect(w.base, w.ownerCookie);
    expect(mine.getInstructions()).toContain(`alice (${alice})`);
    await mine.close();
  });
});

describe('console with sign in on: listing mandates', () => {
  it("lists a wallet's mandates only to a session that may act for them", async () => {
    const w = await start({ filed: false });
    const path = `/api/mandates?principal=${owner.publicKey()}`;
    expect((await api(w.base, path)).json).toEqual({ mandates: [] });
    const stranger = cookie(w.sessions.add(keypair('stranger').publicKey()));
    expect((await api(w.base, path, undefined, stranger)).json).toEqual({ mandates: [] });
    const mine = await api(w.base, path, undefined, w.ownerCookie);
    expect(mine.json).toEqual({
      mandates: [{ id: MANDATE, createdAt: '2026-11-13T10:00:00.000Z', createTx: 'a'.repeat(64) }],
    });
  });
});

describe('console allowlists: shared demo destinations', () => {
  async function allowCarol(w: Started): Promise<string[]> {
    const carol = keypair('carol').publicKey();
    const built = await api(w.base, '/api/tx/build', {
      action: 'allow_recipients',
      source: owner.publicKey(),
      params: { mandate: MANDATE, recipients: [{ label: 'carol', address: carol }] },
    });
    expect(built.status).toBe(200);
    const op = w.chain.prepared.at(-1)?.operations[0];
    if (op?.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('expected a contract call');
    }
    const [arg] = op.func.invokeContract.args;
    if (arg === undefined) throw new Error('expected the allow entries');
    return (scValToNative(arg) as { destination: string }[]).map((e) => e.destination);
  }

  it('never allowlists the SDP distribution account on a registry mandate', async () => {
    const w = await start({ sdp: true });
    expect(await allowCarol(w)).toEqual([keypair('carol').publicKey()]);
    const view = await api(w.base, `/api/mandates/${MANDATE}`, undefined, w.ownerCookie);
    expect(view.json['sdpAvailable']).toBe(false);
    const sdp = await api(
      w.base,
      `/api/mandates/${MANDATE}/agent/quote`,
      { recipient: 'alice', amount: usdc(1n), rail: 'sdp' },
      w.ownerCookie,
    );
    expect(errorCode(sdp.json)).toBe('rail_unavailable');
  });

  it('still allowlists it next to each person on the public demo mandate', async () => {
    const w = await start({ sdp: true, publicDemo: MANDATE });
    expect(await allowCarol(w)).toEqual([keypair('carol').publicKey(), DISTRIBUTION]);
    expect((await api(w.base, `/api/mandates/${MANDATE}`)).json['sdpAvailable']).toBe(true);
  });
});

describe('console with sign in on: the public demo mandate', () => {
  it('stays open to everyone, names and payouts included', async () => {
    const w = await start({ publicDemo: MANDATE });
    const view = await api(w.base, `/api/mandates/${MANDATE}`);
    expect(view.json['recipients']).toEqual([
      { label: 'alice', address: alice, recipientRef: defaultRecipientRef(alice) },
      { label: 'bob', address: bob, recipientRef: defaultRecipientRef(bob) },
    ]);
    const paid = await api(w.base, `/api/mandates/${MANDATE}/agent/request`, {
      ...payout('t-1'),
      recipient: 'alice',
    });
    expect(paid.json['outcome']).toBe('paid');
    const client = await connect(w.base);
    expect(client.getInstructions()).toContain(`alice (${alice})`);
    const viaMcp = await client.callTool({
      name: 'request_payout',
      arguments: { recipient: 'bob', amount: usdc(1n), task_id: 'demo-mcp' },
    });
    expect(JSON.parse(toolText(viaMcp))).toMatchObject({ outcome: 'paid', destination: bob });
    await client.close();
  });
});
