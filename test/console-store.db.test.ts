// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Postgres registry and receipt log, logged in as the service roles so
// the policies apply as in production: the shared store contracts first, then
// what only Postgres adds. Each console wallet gets a principal of its own, a
// tenant cannot read or write another's console rows, and the web role serves
// the console from Postgres when UJIRA_STORE=postgres.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StrKey } from '@stellar/stellar-sdk';
import { afterAll, afterEach, describe, expect, inject, it } from 'vitest';

import { postgresSignInStore } from '../src/auth/postgres-store.js';
import { newSessionToken, sessionTokenHash } from '../src/auth/session-token.js';
import { loadSettings } from '../src/config.js';
import { PostgresRegistry } from '../src/console/postgres-registry.js';
import {
  consoleMandates,
  entryPoints,
  mandates,
  members,
  principals,
  projects,
  receiptLog,
  type AccountParser,
  type Database,
  type ProjectContext,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  roleUrl,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { PostgresReceiptStore } from '../src/receipts/postgres-store.js';
import { postgresStores } from '../src/server/stores.js';
import { startWeb } from '../src/server/web.js';
import { ConsoleTenants, PUBLIC_DEMO_PRINCIPAL } from '../src/tenancy/console-tenants.js';
import { keypair } from './console-helpers.js';
import { MANDATE } from './fake-rpc.js';
import { freePort } from './server-helpers.js';
import {
  account,
  at,
  contract,
  hash,
  receipt,
  receiptStoreContract,
  registryStoreContract,
} from './store-contracts.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const TESTNET = 'stellar:testnet';
const AGENT = account();

const accounts: AccountParser = {
  parseAccount: (raw) => {
    if (!StrKey.isValidEd25519PublicKey(raw)) throw new Error('not an account address');
    return raw;
  },
};

let database: TestDatabase | undefined;
let db: Database | undefined;

async function freshDatabase(): Promise<Database> {
  await db?.close();
  await database?.drop();
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  return db;
}

function current(): Database {
  if (db === undefined) throw new Error('no database yet');
  return db;
}

function tenantsOn(on: Database): ConsoleTenants {
  return new ConsoleTenants({ db: on, accounts, network: TESTNET, asset: 'USDC', scale: 7 });
}

function registryOn(on: Database, limits?: { mandates?: number; faucetClaims?: number }) {
  return PostgresRegistry.open({
    db: on,
    tenants: tenantsOn(on),
    agent: AGENT,
    ...(limits === undefined ? {} : { limits }),
  });
}

afterAll(async () => {
  await db?.close();
  await database?.drop();
});

registryStoreContract('postgres', {
  fresh: async (limits) => registryOn(await freshDatabase(), limits),
  // A new tenant cache too, as a restarted process would have.
  reopen: (limits) => registryOn(current(), limits),
});

const receiptMandates = [contract(), contract()] as const;
receiptStoreContract('postgres', {
  mandates: receiptMandates,
  fresh: async () =>
    new PostgresReceiptStore({
      db: await freshDatabase(),
      tenants: tenantsOn(current()),
      publicDemo: () => true,
    }),
  reopen: () =>
    Promise.resolve(
      new PostgresReceiptStore({
        db: current(),
        tenants: tenantsOn(current()),
        publicDemo: () => true,
      }),
    ),
});

async function owners(on: Database, context: ProjectContext): Promise<string[]> {
  const page = await on.tenant(context).transaction((tx) => members.list(tx, { limit: 10 }));
  return page.items.filter((m) => m.role === 'owner').map((m) => m.walletAddress);
}

describe('postgres console store', () => {
  it("puts each wallet's mandates under a principal it owns, made once", async () => {
    const on = await freshDatabase();
    const registry = await registryOn(on);
    const [alice, bob] = [account(), account()];
    const first = { id: contract(), principal: alice, createdAt: at(1), createTx: hash() };
    const second = { id: contract(), principal: alice, createdAt: at(2), createTx: hash() };
    const theirs = { id: contract(), principal: bob, createdAt: at(3), createTx: hash() };
    for (const m of [first, second, theirs]) await registry.addMandate(m);

    // A second process asking for the same wallets finds the same principals.
    const elsewhere = tenantsOn(on);
    const aliceTenant = await elsewhere.tenant({ kind: 'wallet', wallet: alice });
    const bobTenant = await elsewhere.tenant({ kind: 'wallet', wallet: bob });
    expect(aliceTenant.principalId).not.toBe(bobTenant.principalId);
    expect(await elsewhere.ofMandate(first.id)).toMatchObject(aliceTenant);
    expect(await elsewhere.ofMandate(second.id)).toMatchObject(aliceTenant);
    expect(await elsewhere.ofMandate(theirs.id)).toMatchObject(bobTenant);

    expect(await owners(on, aliceTenant)).toEqual([alice]);
    expect(await owners(on, bobTenant)).toEqual([bob]);
    const principal = await on.tenant(aliceTenant).transaction((tx) => principals.current(tx));
    expect(principal?.name).toBe(`Console ${alice}`);
    const project = await on
      .tenant(aliceTenant)
      .transaction((tx) => projects.get(tx, aliceTenant.projectId));
    expect(project?.name).toBe('Main');

    // The mandate row is a real one, as /v1 reads it: the shared agent, no
    // project key, and the creation the console saw.
    const row = await on
      .tenant(aliceTenant)
      .transaction((tx) => mandates.findByContract(tx, TESTNET, first.id));
    expect(row).toMatchObject({
      contractAddress: first.id,
      principalWallet: alice,
      agentAddress: AGENT,
      agentKeyId: null,
      asset: 'USDC',
      scale: 7,
      createdTxHash: first.createTx,
      name: `Mandate ${first.id.slice(-4)}`,
    });
    expect(row?.createdAt.toISOString()).toBe(first.createdAt);
  });

  it('makes one principal per wallet when two processes ask at once', async () => {
    const on = await freshDatabase();
    const wallet = account();
    const found = await Promise.all(
      Array.from({ length: 4 }, () => tenantsOn(on).tenant({ kind: 'wallet', wallet })),
    );
    expect(new Set(found.map((t) => t.principalId)).size).toBe(1);
  });

  it("keeps one tenant's console rows out of another's reach", async () => {
    const on = await freshDatabase();
    const tenants = tenantsOn(on);
    const store = new PostgresReceiptStore({ db: on, tenants, publicDemo: () => false });
    const alice = account();
    const mine = await tenants.register(
      { kind: 'wallet', wallet: alice },
      { contract: contract(), principalWallet: alice, agent: AGENT, createdTxHash: hash() },
      'registry',
    );
    const contractOfMine = (
      await on.tenant(mine).transaction((tx) => mandates.get(tx, mine.mandateId))
    )?.contractAddress;
    if (contractOfMine === undefined) throw new Error('the mandate was not made');
    await store.upsert(receipt(contractOfMine, 'task-1'));

    const bob = account();
    const other = await tenants.tenant({ kind: 'wallet', wallet: bob });
    const asOther = on.tenant(other);
    expect(
      await asOther.transaction((tx) => consoleMandates.get(tx, mine.mandateId)),
    ).toBeUndefined();
    expect(
      await asOther.transaction((tx) => receiptLog.find(tx, mine.mandateId, 'task-1')),
    ).toBeUndefined();
    expect(await asOther.transaction((tx) => receiptLog.list(tx, mine.mandateId))).toEqual([]);
    expect(await asOther.transaction((tx) => receiptLog.count(tx))).toBe(0);
    expect(
      await asOther.transaction((tx) =>
        consoleMandates.setRecipients(tx, mine.mandateId, [{ label: 'x' }]),
      ),
    ).toBe(false);
    await expect(
      asOther.transaction((tx) =>
        receiptLog.upsert(tx, mine.mandateId, {
          taskId: 'task-1',
          principalWallet: bob,
          agent: AGENT,
          network: 'testnet',
          recipient: 'x',
          destination: bob,
          amount: 1n,
          asset: 'USDC',
          rail: 'stellar.wallet',
          outcome: 'paid',
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      asOther.transaction((tx) =>
        consoleMandates.register(tx, { mandateId: mine.mandateId, kind: 'registry' }),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    // Registering again as the owner changes nothing.
    await on
      .tenant(mine)
      .transaction((tx) =>
        consoleMandates.register(tx, { mandateId: mine.mandateId, kind: 'registry' }),
      );
    expect(
      (await on.tenant(mine).transaction((tx) => consoleMandates.get(tx, mine.mandateId)))?.kind,
    ).toBe('registry');
    // The owner still reads exactly what it wrote.
    const ownView = await on.tenant(mine).transaction((tx) => receiptLog.list(tx, mine.mandateId));
    expect(ownView.map((e) => e.taskId)).toEqual(['task-1']);
  });

  it("files the public demo's receipts under the demo principal, and refuses unknown mandates", async () => {
    const on = await freshDatabase();
    const tenants = tenantsOn(on);
    const demo = contract();
    const store = new PostgresReceiptStore({ db: on, tenants, publicDemo: (c) => c === demo });
    const r = receipt(demo, 'demo-1');
    await store.upsert(r);
    expect(await store.find(demo, 'demo-1')).toEqual(r);
    const ref = await tenants.ofMandate(demo);
    if (ref === undefined) throw new Error('the demo mandate was not registered');
    const principal = await on.tenant(ref).transaction((tx) => principals.current(tx));
    expect(principal?.name).toBe(PUBLIC_DEMO_PRINCIPAL);
    expect(await owners(on, ref)).toEqual([r.principal]);
    // The demo mandate is not one of the registry's.
    expect((await registryOn(on)).all()).toEqual([]);

    await expect(store.upsert(receipt(contract(), 'stray'))).rejects.toThrow(
      'a receipt names a mandate this store does not hold',
    );
  });

  it('leaves memory as it was when the database refuses a write', async () => {
    const on = await freshDatabase();
    const registry = await registryOn(on);
    // Another project holds the contract already, as an import through /v1 would.
    const taken = contract();
    const someone = await on.unscoped((tx) =>
      entryPoints.createPrincipal(tx, {
        name: 'Other',
        projectName: 'Main',
        ownerWallet: account(),
      }),
    );
    await on.tenant(someone).transaction((tx) =>
      mandates.create(
        tx,
        {
          name: 'Theirs',
          network: TESTNET,
          contractAddress: taken,
          asset: 'USDC',
          scale: 7,
          agent: { address: AGENT },
          principalWallet: account(),
        },
        accounts,
      ),
    );
    await expect(
      registry.addMandate({ id: taken, principal: account(), createdAt: at(1), createTx: hash() }),
    ).rejects.toMatchObject({ code: '23505' });
    expect(registry.mandate(taken)).toBeUndefined();
    expect(registry.all()).toEqual([]);
    // A /v1 mandate is not the console's, so the receipt log does not take it either.
    expect(await tenantsOn(on).ofMandate(taken)).toBeUndefined();
  });

  it('builds the receipt log before the registry, sharing one tenant cache', async () => {
    const on = await freshDatabase();
    const settings = loadSettings({
      UJIRA_MANDATE_ID: MANDATE,
      UJIRA_AGENT_SECRET: keypair('stores-agent').secret(),
    });
    const stores = postgresStores({ db: on, settings });
    await expect(stores.registry()).rejects.toThrow('the receipt log is built before the registry');
    const receipts = stores.receipts({ network: TESTNET, parseAccount: accounts.parseAccount });
    const registry = await stores.registry();
    const owner = account();
    const m = { id: contract(), principal: owner, createdAt: at(1), createTx: hash() };
    await registry.addMandate(m);
    // The registry registered the mandate, so the receipt log takes its receipts.
    const r = receipt(m.id, 'task-1', { principal: owner });
    await receipts.upsert(r);
    expect(await receipts.list(m.id)).toEqual([r]);
  });
});

describe('the web role with UJIRA_STORE=postgres', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("serves the console's mandates from Postgres", async () => {
    const on = await freshDatabase();
    if (database === undefined) throw new Error('no database');
    const owner = account();
    const m = { id: contract(), principal: owner, createdAt: at(1), createTx: hash() };
    const agent = keypair('postgres-store-agent');
    await (
      await PostgresRegistry.open({
        db: on,
        tenants: tenantsOn(on),
        agent: agent.publicKey(),
      })
    ).addMandate(m);

    const d = mkdtempSync(join(tmpdir(), 'ujira-pg-web-'));
    dirs.push(d);
    const port = await freePort();
    const lines: string[] = [];
    const web = await startWeb(
      {
        UJIRA_MANDATE_ID: MANDATE,
        UJIRA_AGENT_SECRET: agent.secret(),
        UJIRA_DATA_DIR: d,
        UJIRA_CONSOLE_DIR: join(d, 'console'),
        UJIRA_SITE_DIR: join(d, 'site'),
        UJIRA_HTTP_HOST: '127.0.0.1',
        UJIRA_KEEPALIVE: 'off',
        PORT: String(port),
        UJIRA_STORE: 'postgres',
        UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
        UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
        UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', database.name),
        UJIRA_DB_MIGRATOR_URL: database.url,
        UJIRA_DB_TLS: 'off',
      },
      (line) => lines.push(line),
      1_000,
    );
    try {
      expect(lines).toContain('store: postgres');
      const answer = await fetch(
        `http://127.0.0.1:${String(port)}/api/mandates?principal=${owner}`,
      );
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({
        mandates: [{ id: m.id, createdAt: m.createdAt, createTx: m.createTx }],
      });
    } finally {
      await web.stop();
    }
  });

  it('starts and serves with no data directory, and writes nothing to a read only one', async () => {
    const on = await freshDatabase();
    if (database === undefined) throw new Error('no database');
    const owner = account();
    const m = { id: contract(), principal: owner, createdAt: at(1), createTx: hash() };
    const agent = keypair('postgres-store-agent');
    await (
      await PostgresRegistry.open({ db: on, tenants: tenantsOn(on), agent: agent.publicKey() })
    ).addMandate(m);

    const d = mkdtempSync(join(tmpdir(), 'ujira-pg-web-'));
    dirs.push(d);
    // The image keeps the files under /data; with no volume there is nothing there.
    const missing = join(d, 'data');
    // A volume left behind, mounted read only.
    const readOnly = join(d, 'read-only');
    mkdirSync(readOnly, { mode: 0o555 });
    const base = {
      UJIRA_MANDATE_ID: MANDATE,
      UJIRA_AGENT_SECRET: agent.secret(),
      UJIRA_RECEIPTS_FILE: join(missing, 'receipts.json'),
      UJIRA_CONSOLE_DIR: join(d, 'console'),
      UJIRA_SITE_DIR: join(d, 'site'),
      UJIRA_HTTP_HOST: '127.0.0.1',
      UJIRA_KEEPALIVE: 'off',
      // The demo with a treasury, as ujira.co runs it, keeps test wallets.
      UJIRA_NETWORK: 'testnet',
      UJIRA_DEMO_FEATURES: 'on',
      UJIRA_TREASURY_SECRET: keypair('postgres-store-treasury').secret(),
      UJIRA_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      UJIRA_STORE: 'postgres',
      // The logins the live service holds: no reader, and no migrator, which
      // the image's entrypoint takes away before the server starts.
      UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
      UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
      UJIRA_DB_TLS: 'off',
    };
    for (const dataDir of [{}, { UJIRA_DATA_DIR: readOnly }]) {
      const port = await freePort();
      const lines: string[] = [];
      const web = await startWeb(
        { ...base, ...dataDir, PORT: String(port) },
        (line) => lines.push(line),
        1_000,
      );
      try {
        expect(lines).toEqual(
          expect.arrayContaining([
            'store: postgres',
            expect.stringMatching(/^demo on: faucet on,/),
          ]),
        );
        expect((await fetch(`http://127.0.0.1:${String(port)}/healthz`)).status).toBe(200);
        const answer = await fetch(
          `http://127.0.0.1:${String(port)}/api/mandates?principal=${owner}`,
        );
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({
          mandates: [{ id: m.id, createdAt: m.createdAt, createTx: m.createTx }],
        });
      } finally {
        await web.stop();
      }
    }
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(readOnly)).toEqual([]);
  });

  it('with sign in on, lists and pays only for sessions that may act for the mandate', async () => {
    const on = await freshDatabase();
    if (database === undefined) throw new Error('no database');
    const owner = account();
    const m = { id: contract(), principal: owner, createdAt: at(1), createTx: hash() };
    const agent = keypair('postgres-store-agent');
    const tenants = tenantsOn(on);
    await (
      await PostgresRegistry.open({ db: on, tenants, agent: agent.publicKey() })
    ).addMandate(m);
    // A teammate the owner let in to read, and a wallet nobody let in.
    const teammate = account();
    const stranger = account();
    const tenant = await tenants.tenant({ kind: 'wallet', wallet: owner });
    await on
      .tenant(tenant)
      .transaction((tx) => members.add(tx, { walletAddress: teammate, role: 'viewer' }));
    const signIns = postgresSignInStore(on);
    async function sessionFor(wallet: string): Promise<string> {
      const token = newSessionToken();
      const tokenSha256 = sessionTokenHash(token);
      if (tokenSha256 === undefined) throw new Error('a new token did not hash');
      await signIns.createSession({
        tokenSha256,
        walletAddress: wallet,
        idleSeconds: 3_600,
        absoluteSeconds: 86_400,
      });
      return token;
    }

    const d = mkdtempSync(join(tmpdir(), 'ujira-pg-web-'));
    dirs.push(d);
    const port = await freePort();
    const web = await startWeb(
      {
        UJIRA_MANDATE_ID: MANDATE,
        UJIRA_AGENT_SECRET: agent.secret(),
        UJIRA_DATA_DIR: d,
        UJIRA_CONSOLE_DIR: join(d, 'console'),
        UJIRA_SITE_DIR: join(d, 'site'),
        UJIRA_HTTP_HOST: '127.0.0.1',
        UJIRA_KEEPALIVE: 'off',
        PORT: String(port),
        UJIRA_STORE: 'postgres',
        UJIRA_SIGN_IN: 'on',
        UJIRA_PUBLIC_ORIGIN: 'http://127.0.0.1',
        UJIRA_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        UJIRA_LABEL_HASH_KEY: `1:${randomBytes(32).toString('base64')}`,
        UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
        UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
        UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', database.name),
        UJIRA_DB_MIGRATOR_URL: database.url,
        UJIRA_DB_TLS: 'off',
      },
      () => undefined,
      1_000,
    );
    const base = `http://127.0.0.1:${String(port)}`;
    const cookieOf = (token: string) => ({ cookie: `ujira_session=${token}` });
    const list = async (headers: Record<string, string> = {}) => {
      const answer = await fetch(`${base}/api/mandates?principal=${owner}`, { headers });
      return ((await answer.json()) as { mandates: { id: string }[] }).mandates.map((x) => x.id);
    };
    const pay = (headers: Record<string, string> = {}) =>
      fetch(`${base}/api/mandates/${m.id}/agent/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ recipient: owner, amount: '1', rail: 'usdc', taskId: 't-1' }),
      });
    try {
      expect(await list()).toEqual([]);
      expect(await list(cookieOf(await sessionFor(stranger)))).toEqual([]);
      expect(await list(cookieOf(await sessionFor(owner)))).toEqual([m.id]);
      // Found through the principal the store filed the mandate under.
      const viewer = cookieOf(await sessionFor(teammate));
      expect(await list(viewer)).toEqual([m.id]);
      expect((await pay()).status).toBe(403);
      // A viewer may read and never pay.
      expect((await pay(viewer)).status).toBe(403);
    } finally {
      await web.stop();
    }
  });
});
