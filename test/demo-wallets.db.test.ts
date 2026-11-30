// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The demo's test wallets in demo.test_wallets, as UJIRA_STORE=postgres keeps
// them, logged in as the service roles so the grants apply as in production.
// The recycler sweeps rows sealed the way the import seals test-wallets.json,
// opening only the key that signs; the faucet's wallets land sealed and the
// oldest are forgotten past the cap; and no key is in a row or a log line in
// the clear.

import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, describe, expect, inject, it, vi } from 'vitest';

import { testWallets, type Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { Recycler } from '../src/demo/recycler.js';
import { postgresTestWallets } from '../src/demo/sealed-wallets.js';
import { testWalletSealContext } from '../src/import/file-stores.js';
import { createSealer, type Sealer } from '../src/keys/sealer.js';
import { FakeChain, keypair, treasury } from './console-helpers.js';
import { UNIT } from './fake-rpc.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const USDC = {
  code: 'USDC',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
};
const SECRET = /S[A-Z2-7]{55}/;

let database: TestDatabase | undefined;
let db: Database | undefined;

async function fresh(): Promise<{ d: TestDatabase; db: Database }> {
  await db?.close();
  await database?.drop();
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  return { d: database, db };
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db?.close();
  await database?.drop();
});

const at = (n: number) => new Date(Date.UTC(2026, 10, 14, 10, 0, n));

/** Writes a wallet's row exactly as the import of test-wallets.json does. */
async function imported(
  on: Database,
  sealer: Sealer,
  k: ReturnType<typeof keypair>,
  n: number,
): Promise<void> {
  const plain = Buffer.from(k.secret(), 'utf8');
  const sealed = sealer.seal(plain, testWalletSealContext(k.publicKey()));
  await on.unscoped((tx) =>
    testWallets.add(tx, {
      address: k.publicKey(),
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
      createdAt: at(n),
    }),
  );
}

function recyclerOn(wallets: ReturnType<typeof postgresTestWallets>) {
  const chain = new FakeChain();
  const lines: string[] = [];
  const recycler = new Recycler({
    wallets,
    chain,
    usdc: USDC,
    treasury: treasury.publicKey,
    log: (l) => lines.push(l),
  });
  return { chain, lines, recycler };
}

describe('test wallets in Postgres', () => {
  it('recycles wallets the import sealed, opening only the key that signs', async () => {
    const { d, db: on } = await fresh();
    const sealer = createSealer(randomBytes(32).toString('base64'));
    const paid = keypair('pg-paid');
    const idle = keypair('pg-idle');
    await imported(on, sealer, paid, 0);
    await imported(on, sealer, idle, 1);
    const opens = vi.spyOn(sealer, 'open');
    const { chain, lines, recycler } = recyclerOn(postgresTestWallets({ db: on, sealer }));
    chain.accounts.set(paid.publicKey(), { exists: true, xlm: '9999', usdc: 3n * UNIT });
    chain.accounts.set(idle.publicKey(), { exists: true, xlm: '9999', usdc: 0n });

    const round = await recycler.runOnce();
    expect(round).toMatchObject({ checked: 2, failed: 0 });
    expect(round.swept.map((s) => [s.address, s.amount])).toEqual([[paid.publicKey(), 3n * UNIT]]);
    const [tx] = chain.submitted;
    expect(tx?.source).toBe(paid.publicKey());
    expect(tx?.signatures).toHaveLength(1);
    const envelope = Buffer.from(tx?.toXdr() ?? '', 'base64');
    expect(envelope.includes(Buffer.from(paid.sign(tx?.hash() ?? Buffer.alloc(32))))).toBe(true);
    // Only the wallet that had something to send was opened.
    expect(opens).toHaveBeenCalledTimes(1);

    const rows = await ownerQuery<{ text: string }>(
      d,
      'select t::text as text from demo.test_wallets t',
    );
    expect(rows).toHaveLength(2);
    for (const { text } of rows) {
      expect(text).not.toContain(paid.secret());
      expect(text).not.toContain(idle.secret());
    }
    for (const l of lines) expect(l).not.toMatch(SECRET);
  });

  it("keeps the faucet's wallets sealed, once each, and forgets the oldest past the cap", async () => {
    const { d, db: on } = await fresh();
    const sealer = createSealer(randomBytes(32).toString('base64'));
    const wallets = postgresTestWallets({ db: on, sealer, max: 2 });
    const keys = ['pg-k1', 'pg-k2', 'pg-k3'].map((s) => keypair(s));
    for (const [i, k] of keys.entries()) await wallets.add(k, at(i).toISOString());
    const [, second, third] = keys;
    if (second === undefined || third === undefined) throw new Error('keys');
    await wallets.add(second, at(9).toISOString());

    expect(await wallets.list()).toEqual([
      { address: second.publicKey(), createdAt: at(1).toISOString() },
      { address: third.publicKey(), createdAt: at(2).toISOString() },
    ]);
    const rows = await ownerQuery<{
      address: string;
      secret_ciphertext: Buffer;
      secret_nonce: Buffer;
    }>(
      d,
      'select address, secret_ciphertext, secret_nonce from demo.test_wallets order by created_at',
    );
    for (const [i, row] of rows.entries()) {
      const k = [second, third][i];
      if (k === undefined) throw new Error('row');
      expect(row.address).toBe(k.publicKey());
      expect(row.secret_ciphertext.includes(Buffer.from(k.secret()))).toBe(false);
      const opened = sealer.open(
        { ciphertext: row.secret_ciphertext, nonce: row.secret_nonce },
        testWalletSealContext(row.address),
      );
      expect(opened.toString('utf8')).toBe(k.secret());
    }
  });

  it('sweeps nothing under another key encryption key, and says so by code', async () => {
    const { db: on } = await fresh();
    const k = keypair('pg-other-key');
    await imported(on, createSealer(randomBytes(32).toString('base64')), k, 0);
    const other = createSealer(randomBytes(32).toString('base64'));
    const { chain, lines, recycler } = recyclerOn(postgresTestWallets({ db: on, sealer: other }));
    chain.accounts.set(k.publicKey(), { exists: true, xlm: '1', usdc: UNIT });
    const round = await recycler.runOnce();
    expect(round.failed).toBe(1);
    expect(chain.submitted).toEqual([]);
    expect(lines).toEqual([`recycle of test wallet ${k.publicKey()} failed (key_not_opened)`]);
  });

  it('lets the app add, read and forget test wallets, and never rewrite a sealed key', async () => {
    const { d } = await fresh();
    const privileges = await ownerQuery<{ kind: string; granted: boolean }>(
      d,
      `select kind, has_table_privilege('ujira_app', 'demo.test_wallets', kind) as granted
         from unnest(array['SELECT', 'INSERT', 'DELETE', 'UPDATE', 'TRUNCATE']) as kind`,
    );
    expect(Object.fromEntries(privileges.map((p) => [p.kind, p.granted]))).toEqual({
      SELECT: true,
      INSERT: true,
      DELETE: true,
      UPDATE: false,
      TRUNCATE: false,
    });
  });
});
