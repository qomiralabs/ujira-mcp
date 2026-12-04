// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The channel accounts against a real database: only the worker login reaches
// them, a key is stored only sealed and opens only on its own row, a channel
// moves pending to active to retired and never back, and the table holds to
// the terms of schema ops.

import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { StellarChannelAccounts } from '../../chain/stellar/channel-accounts.js';
import { openChannelKey, sealChannelKey } from '../../keys/channel-keys.js';
import { createSealer, SealError } from '../../keys/sealer.js';
import type { Database } from '../database.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { opsCatalogProblems } from '../testing/ops-catalog.js';
import { channelAccounts } from './channel-accounts.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const TESTNET = 'stellar:testnet';
const sealer = createSealer(randomBytes(32).toString('base64'));
const accounts = new StellarChannelAccounts({
  network: TESTNET,
  chain: {
    account: () => Promise.reject(new Error('unused')),
    loadAccount: () => Promise.reject(new Error('unused')),
    submit: () => Promise.reject(new Error('unused')),
  },
});

let database: TestDatabase;
let admin: pg.Client;
let db: Database;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 2);
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function addOne() {
  const key = accounts.generate();
  const publicKey = key.publicKey;
  const row = await db.unscoped(
    async (tx) => channelAccounts.add(tx, sealChannelKey(sealer, TESTNET, key)),
    'worker',
  );
  return { row, publicKey };
}

describe('channel accounts', () => {
  it('stores a key sealed and pending, and opens it to a signer for its own account', async () => {
    const { row, publicKey } = await addOne();
    expect(row).toMatchObject({ status: 'pending', publicKey, balanceStroops: null });
    const sealed = await db.unscoped(async (tx) => channelAccounts.sealed(tx, row.id), 'worker');
    if (sealed === undefined) throw new Error('missing');
    expect(openChannelKey(sealer, accounts, sealed).publicKey).toBe(publicKey);
  });

  it('lists the channels that are not retired, and hands out only the active ones with keys', async () => {
    const pending = await addOne();
    const active = await addOne();
    const retired = await addOne();
    await db.unscoped(async (tx) => {
      await channelAccounts.move(tx, active.row.id, 'pending', 'active');
      await channelAccounts.move(tx, retired.row.id, 'pending', 'active');
      await channelAccounts.move(tx, retired.row.id, 'active', 'retired');
    }, 'worker');
    const listed = await db.unscoped(async (tx) => channelAccounts.list(tx, TESTNET), 'worker');
    const ids = listed.map((c) => c.id);
    expect(ids).toContain(pending.row.id);
    expect(ids).toContain(active.row.id);
    expect(ids).not.toContain(retired.row.id);
    const sending = await db.unscoped(
      async (tx) => channelAccounts.activeSealed(tx, TESTNET),
      'worker',
    );
    expect(sending.map((c) => c.id)).toContain(active.row.id);
    expect(sending.map((c) => c.id)).not.toContain(pending.row.id);
  });

  it('records a balance, and refuses one below zero', async () => {
    const { row } = await addOne();
    await db.unscoped(
      async (tx) => channelAccounts.recordBalance(tx, row.id, 50_000_000n),
      'worker',
    );
    const [found] = (
      await db.unscoped(async (tx) => channelAccounts.list(tx, TESTNET), 'worker')
    ).filter((c) => c.id === row.id);
    expect(found?.balanceStroops).toBe(50_000_000n);
    expect(found?.balanceCheckedAt).toBeInstanceOf(Date);
    await expect(
      db.unscoped(async (tx) => channelAccounts.recordBalance(tx, row.id, -1n), 'worker'),
    ).rejects.toThrow('stroops');
  });

  it('moves only from the status it names, and never out of retired or back to pending', async () => {
    const { row } = await addOne();
    expect(
      await db.unscoped(
        async (tx) => channelAccounts.move(tx, row.id, 'active', 'retired'),
        'worker',
      ),
    ).toBeUndefined();
    await db.unscoped(
      async (tx) => channelAccounts.move(tx, row.id, 'pending', 'active'),
      'worker',
    );
    expect(
      await codeOf(
        db.unscoped(async (tx) => channelAccounts.move(tx, row.id, 'active', 'pending'), 'worker'),
      ),
    ).toBe('UJ004');
    await db.unscoped(
      async (tx) => channelAccounts.move(tx, row.id, 'active', 'retired'),
      'worker',
    );
    expect(
      await codeOf(
        db.unscoped(async (tx) => channelAccounts.move(tx, row.id, 'retired', 'active'), 'worker'),
      ),
    ).toBe('UJ004');
  });

  it('holds one row per account on a network', async () => {
    const key = accounts.generate();
    const copy = { secret: Buffer.from(key.secret), publicKey: key.publicKey };
    await db.unscoped(
      async (tx) => channelAccounts.add(tx, sealChannelKey(sealer, TESTNET, key)),
      'worker',
    );
    expect(
      await codeOf(
        db.unscoped(
          async (tx) => channelAccounts.add(tx, sealChannelKey(sealer, TESTNET, copy)),
          'worker',
        ),
      ),
    ).toBe('23505');
  });

  it('does not open a ciphertext an administrator moved onto another row', async () => {
    const one = await addOne();
    const two = await addOne();
    await admin.query(
      `update ops.channel_accounts
          set secret_ciphertext = (select secret_ciphertext from ops.channel_accounts where id = $1),
              secret_nonce = (select secret_nonce from ops.channel_accounts where id = $1)
        where id = $2`,
      [one.row.id, two.row.id],
    );
    const moved = await db.unscoped(async (tx) => channelAccounts.sealed(tx, two.row.id), 'worker');
    if (moved === undefined) throw new Error('missing');
    expect(() => openChannelKey(sealer, accounts, moved)).toThrow(SealError);
  });

  it('is out of reach of the app login', async () => {
    expect(await codeOf(db.unscoped(async (tx) => channelAccounts.list(tx, TESTNET), 'app'))).toBe(
      '42501',
    );
  });

  it('lets the worker change only where a channel stands and what it holds', async () => {
    const columns = await admin.query<{ column_name: string }>(
      `select column_name from information_schema.column_privileges
        where table_schema = 'ops' and table_name = 'channel_accounts'
          and grantee = 'ujira_worker' and privilege_type = 'UPDATE'
        order by 1`,
    );
    expect(columns.rows.map((r) => r.column_name)).toEqual([
      'balance_checked_at',
      'balance_stroops',
      'status',
    ]);
  });

  it('keeps schema ops free of tenant columns and personal data', async () => {
    expect(await opsCatalogProblems(admin)).toEqual([]);
  });
});
