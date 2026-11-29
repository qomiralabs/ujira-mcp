// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The import of the console's JSON files into a test database, logged in as
// the service roles so the policies apply as in production, from made up
// files that hold every kind of record. It checks the counts side by side, a
// second run that writes nothing, the test wallets' keys stored only as
// ciphertext that opens to the right key, mandates the chain does not vouch
// for kept out, and an output that never carries a record's value.

import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, describe, expect, inject, it } from 'vitest';

import { loadSettings } from '../src/config.js';
import { PostgresRegistry } from '../src/console/postgres-registry.js';
import { databaseHostKind, type Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  roleUrl,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { ChainError } from '../src/chain/adapter.js';
import { testWalletSealContext, type MandateReader } from '../src/import/file-stores.js';
import { createSealer } from '../src/keys/sealer.js';
import { runImport } from '../src/server/import-file-stores.js';
import { stellarAccounts } from '../src/server/db-reset.js';
import { consoleNetwork, consoleTenantsFor } from '../src/server/stores.js';
import { keypair } from './console-helpers.js';
import { MANDATE } from './fake-rpc.js';
import {
  ABSENT,
  fakeChain,
  strangerWallet,
  writeFixture,
  type Fixture,
} from './import-fixtures.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const KEK = randomBytes(32).toString('base64');

let database: TestDatabase | undefined;
const fixtures: Fixture[] = [];

afterEach(() => {
  for (const f of fixtures.splice(0)) f.remove();
});

afterAll(async () => {
  await database?.drop();
});

async function fresh(): Promise<TestDatabase> {
  await database?.drop();
  database = await createTestDatabase(adminUrl, import.meta.url);
  return database;
}

async function fixture(): Promise<Fixture> {
  const f = await writeFixture();
  fixtures.push(f);
  return f;
}

function envFor(d: TestDatabase, over: Record<string, string> = {}): Record<string, string> {
  return {
    UJIRA_MANDATE_ID: MANDATE,
    UJIRA_AGENT_SECRET: keypair('import-agent').secret(),
    UJIRA_KEY_ENCRYPTION_KEY: KEK,
    UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', d.name),
    UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', d.name),
    UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', d.name),
    UJIRA_DB_MIGRATOR_URL: d.url,
    UJIRA_DB_TLS: 'off',
    ...over,
  };
}

// The container may be reached through a host that is not loopback; the
// command then needs to be told that on purpose, as it would for Render.
const remote =
  databaseHostKind(new URL(adminUrl).hostname) === 'loopback' ? [] : ['--allow-remote-database'];

async function run(
  f: Fixture,
  d: TestDatabase,
  extra: readonly string[] = [],
  env = envFor(d),
  chain: MandateReader = fakeChain(f),
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runImport(
    ['--data-dir', f.dir, ...remote, ...extra],
    env,
    {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    },
    { chain: () => chain },
  );
  return { code, out, err, all: [...out, ...err].join('\n') };
}

/** A row of the printed table, as numbers: files, database, inserted, updated, unchanged. */
function row(lines: readonly string[], table: string): number[] {
  const line = lines.find((l) => l.startsWith(`${table} `));
  if (line === undefined) throw new Error(`no row for ${table}`);
  return line
    .slice(table.length)
    .trim()
    .split(/\s+/)
    .map((v) => (v === '-' ? Number.NaN : Number(v)));
}

async function tableCounts(d: TestDatabase): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const t of [
    'ujira.console_tenants',
    'ujira.console_mandates',
    'ujira.receipt_log',
    'demo.faucet_claims',
    'demo.test_wallets',
  ]) {
    const [r] = await ownerQuery<{ n: string }>(d, `select count(*)::text as n from ${t}`);
    counts[t] = Number(r?.n);
  }
  return counts;
}

function withoutKey(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'UJIRA_KEY_ENCRYPTION_KEY'));
}

describe('importing the console files', () => {
  it('lands every record, says so side by side, and writes nothing the second time', async () => {
    const d = await fresh();
    const f = await fixture();
    const first = await run(f, d);
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    const c = f.counts;
    expect(row(first.out, 'principals')).toEqual([c.principals, c.principals, 0, 0, 0]);
    expect(row(first.out, 'console mandates')).toEqual([3, 3, 3, 0, 0]);
    expect(row(first.out, 'public demo mandates')).toEqual([1, 1, 1, 0, 0]);
    expect(row(first.out, 'recipient names')).toEqual([2, 2, 2, 0, 0]);
    expect(row(first.out, 'receipts')).toEqual([5, 5, 5, 0, 0]);
    expect(row(first.out, 'faucet claims')).toEqual([2, 2, 2, 0, 0]);
    expect(row(first.out, 'test wallets')).toEqual([2, 2, 2, 0, 0]);
    expect(first.out.at(-1)).toBe(
      'import: verified, the database holds exactly what the files hold',
    );
    const digests = first.out.filter((l) => l.startsWith('import: digest'));
    expect(digests).toHaveLength(2);
    const [files, db] = digests.map((l) => l.split(' ').at(-1));
    expect(files).toBe(db);

    const stored = await tableCounts(d);
    expect(stored).toEqual({
      'ujira.console_tenants': 3,
      'ujira.console_mandates': 4,
      'ujira.receipt_log': 5,
      'demo.faucet_claims': 2,
      'demo.test_wallets': 2,
    });

    const second = await run(f, d);
    expect(second.code).toBe(0);
    for (const table of [
      'console mandates',
      'public demo mandates',
      'receipts',
      'faucet claims',
      'test wallets',
    ]) {
      const [filesN, dbN, inserted, updated, unchanged] = row(second.out, table);
      expect([inserted, updated], table).toEqual([0, 0]);
      expect(unchanged, table).toBe(filesN);
      expect(dbN, table).toBe(filesN);
    }
    expect(row(second.out, 'recipient names')).toEqual([2, 2, 0, 0, 2]);
    expect(second.out.filter((l) => l.startsWith('import: digest'))).toEqual(digests);
    expect(await tableCounts(d)).toEqual(stored);

    for (const v of [...f.values, ...f.secrets]) {
      expect(first.all).not.toContain(v);
      expect(second.all).not.toContain(v);
    }
  });

  it('keeps each test wallet key only as ciphertext that opens to that key, on its own row', async () => {
    const d = await fresh();
    const f = await fixture();
    expect((await run(f, d)).code).toBe(0);
    const rows = await ownerQuery<{
      address: string;
      secret_ciphertext: Buffer;
      secret_nonce: Buffer;
      text: string;
    }>(
      d,
      'select address, secret_ciphertext, secret_nonce, t::text as text from demo.test_wallets t order by created_at',
    );
    expect(rows).toHaveLength(2);
    const sealer = createSealer(KEK);
    rows.forEach((r, i) => {
      const secret = f.secrets[i] ?? '';
      expect(r.text).not.toContain(secret);
      expect(r.secret_ciphertext.includes(Buffer.from(secret))).toBe(false);
      const sealed = { ciphertext: r.secret_ciphertext, nonce: r.secret_nonce };
      expect(sealer.open(sealed, testWalletSealContext(r.address)).toString()).toBe(secret);
      // Moved to another wallet's row, it does not open.
      const other = rows[1 - i]?.address ?? '';
      expect(() => sealer.open(sealed, testWalletSealContext(other))).toThrow();
    });
    // Under another key encryption key nothing opens, so the check fails, in counts.
    const otherKey = await run(
      f,
      d,
      [],
      envFor(d, { UJIRA_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64') }),
    );
    expect(otherKey.code).toBe(1);
    expect(otherKey.err).toContain(
      'import: 2 test wallet(s) do not open to the key the file holds',
    );
  });

  it('serves the imported registry as the server would read it, under each wallet as owner', async () => {
    const d = await fresh();
    const f = await fixture();
    expect((await run(f, d)).code).toBe(0);
    const db: Database = databaseAsServiceRoles(roleUrls, d);
    try {
      const settings = loadSettings(envFor(d));
      const tenants = consoleTenantsFor({
        db,
        settings,
        accounts: stellarAccounts,
        network: consoleNetwork(settings),
      });
      const registry = await PostgresRegistry.open({
        db,
        tenants,
        agent: settings.agent.publicKey,
      });
      expect(registry.all()).toHaveLength(3);
      const owners = new Set(registry.all().map((m) => m.principal));
      expect(owners.size).toBe(2);
      for (const m of registry.all()) {
        const ref = await tenants.ofMandate(m.id);
        expect(ref).toBeDefined();
      }
    } finally {
      await db.close();
    }
  });

  it('finishes a run cut short, and repairs a receipt that went missing', async () => {
    const d = await fresh();
    const f = await fixture();
    expect((await run(f, d)).code).toBe(0);
    await ownerQuery(d, "delete from ujira.receipt_log where task_id = 'invoice-1'");
    await ownerQuery(
      d,
      'delete from demo.faucet_claims where claimed_at = (select min(claimed_at) from demo.faucet_claims)',
    );
    const again = await run(f, d);
    expect(again.code).toBe(0);
    expect(row(again.out, 'receipts')).toEqual([5, 5, 1, 0, 4]);
    expect(row(again.out, 'faucet claims')).toEqual([2, 2, 1, 0, 1]);
  });

  it('fails the check when the database holds a mandate the files do not', async () => {
    const d = await fresh();
    const f = await fixture();
    expect((await run(f, d)).code).toBe(0);
    const db = databaseAsServiceRoles(roleUrls, d);
    try {
      const settings = loadSettings(envFor(d));
      const tenants = consoleTenantsFor({
        db,
        settings,
        accounts: stellarAccounts,
        network: consoleNetwork(settings),
      });
      const registry = await PostgresRegistry.open({
        db,
        tenants,
        agent: settings.agent.publicKey,
      });
      const stray = {
        id: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
        principal: keypair('stray').publicKey(),
        createdAt: new Date().toISOString(),
        createTx: 'c'.repeat(64),
      };
      await registry.addMandate(stray);
    } finally {
      await db.close();
    }
    const checked = await run(f, d);
    expect(checked.code).toBe(1);
    expect(checked.err).toContain('import: console mandates: the files hold 3, the database 4');
    expect(checked.err).toContain('import: the digests of the files and the database differ');
    expect(checked.err.at(-1)).toBe(
      'import: the database does not hold exactly what the files hold',
    );
  });

  it('writes nothing on a dry run, or when the key to seal the test wallets is missing', async () => {
    const d = await fresh();
    const f = await fixture();
    const empty = await tableCounts(d);
    const dry = await run(f, d, ['--dry-run']);
    expect(dry.code).toBe(0);
    const noKey = withoutKey(envFor(d));
    const refused = await run(f, d, [], noKey);
    expect(refused.code).toBe(1);
    expect(await tableCounts(d)).toEqual(empty);
    const without = await run(f, d, ['--without-test-wallets'], noKey);
    expect(without.code).toBe(0);
    expect((await tableCounts(d))['demo.test_wallets']).toBe(0);
  });
});

describe('checking each console mandate against the chain', () => {
  it('writes nothing when the chain gives a mandate to another wallet, unless skips are allowed', async () => {
    const d = await fresh();
    const f = await fixture();
    const [, bea] = f.mandates;
    if (bea === undefined) throw new Error('the fixture is missing mandates');
    const tampered = () => fakeChain(f, { [bea.id]: strangerWallet() });
    const empty = await tableCounts(d);

    const refused = await run(f, d, [], envFor(d), tampered());
    expect(refused.code).toBe(1);
    expect(refused.err).toEqual([
      'import: 1 console mandate(s) skipped: the chain names another principal than the registry; 1 receipt(s) of the skipped mandates left out with them; nothing was imported, pass --allow-skips to import the rest',
    ]);
    expect(await tableCounts(d)).toEqual(empty);

    const allowed = await run(f, d, ['--allow-skips'], envFor(d), tampered());
    expect(allowed.err).toEqual([]);
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain(
      'import: 1 console mandate(s) skipped: the chain names another principal than the registry',
    );
    expect(row(allowed.out, 'principals')).toEqual([2, 2, 0, 0, 0]);
    expect(row(allowed.out, 'console mandates')).toEqual([2, 2, 2, 0, 0]);
    expect(row(allowed.out, 'public demo mandates')).toEqual([1, 1, 1, 0, 0]);
    expect(row(allowed.out, 'receipts')).toEqual([4, 4, 4, 0, 0]);
    expect(allowed.out.at(-1)).toBe(
      'import: verified, the database holds exactly what the files hold',
    );
    // The wallet the file named never became a principal, and the skipped
    // mandate's receipt went nowhere, the public demo included.
    expect(await tableCounts(d)).toMatchObject({
      'ujira.console_tenants': 2,
      'ujira.console_mandates': 3,
      'ujira.receipt_log': 4,
    });
    const [held] = await ownerQuery<{ n: string }>(
      d,
      "select count(*)::text as n from ujira.receipt_log where task_id = 'payroll-1'",
    );
    expect(held?.n).toBe('0');
    for (const v of [...f.values, ...f.secrets]) expect(allowed.all).not.toContain(v);
  });

  it('skips a mandate the chain does not hold, and lands it once the chain holds it', async () => {
    const d = await fresh();
    const f = await fixture();
    const [, , last] = f.mandates;
    if (last === undefined) throw new Error('the fixture is missing mandates');
    const first = await run(
      f,
      d,
      ['--allow-skips'],
      envFor(d),
      fakeChain(f, { [last.id]: ABSENT }),
    );
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      'import: 1 console mandate(s) skipped: the chain holds no such mandate',
    );
    expect(row(first.out, 'console mandates')).toEqual([2, 2, 2, 0, 0]);
    const second = await run(f, d);
    expect(second.code).toBe(0);
    expect(row(second.out, 'console mandates')).toEqual([3, 3, 1, 0, 2]);
  });

  it('writes nothing when the chain does not answer, skips allowed or not', async () => {
    const d = await fresh();
    const f = await fixture();
    const [, , last] = f.mandates;
    if (last === undefined) throw new Error('the fixture is missing mandates');
    const empty = await tableCounts(d);
    const down = fakeChain(f, { [last.id]: new ChainError('TIMEOUT', 'read timed out') });
    const r = await run(f, d, ['--allow-skips'], envFor(d), down);
    expect(r.code).toBe(1);
    expect(r.err).toEqual([
      'import: the chain did not answer a mandate read (TIMEOUT); nothing was imported, run the import again once the chain answers',
    ]);
    expect(await tableCounts(d)).toEqual(empty);
  });
});
