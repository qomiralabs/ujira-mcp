// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The account sponsorship store on a real database: what the service reads
// and writes, and a second account for the same wallet read as taken rather
// than as a failure.

import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, NewAccountOpening } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  queueFixture,
  testAccount,
  type QueueFixture,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { databaseAccountSponsorshipStore } from '../src/payouts/account-sponsorship.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const NOW = new Date('2026-12-04T10:00:00Z');
const DAY = '2026-12-04';

let database: TestDatabase;
let fixture: QueueFixture;
let db: Database;

function opening(account = testAccount()): NewAccountOpening {
  return {
    account,
    envelope: 'AAAAAgAAAAB=',
    txHash: createHash('sha256').update(randomUUID()).digest('hex'),
    expiresAt: new Date('2026-12-04T10:05:00Z'),
    day: DAY,
    reserve: 15_000_000n,
    maxFee: 40_000n,
  };
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  fixture = await queueFixture(database);
  db = databaseAsServiceRoles(roleUrls, database);
});

afterAll(async () => {
  await db.close();
  await fixture.close();
  await database.drop();
});

describe('the database account sponsorship store', () => {
  it('prepares, reserves, settles and releases a project opening', async () => {
    const store = databaseAccountSponsorshipStore(db);
    const t = await fixture.tenant('store');
    expect(await store.visible(t)).toBeUndefined();
    const prepared = await store.prepare(t, opening());
    expect(prepared.kind).toBe('prepared');
    const id = prepared.sponsorship.id;
    expect((await store.visible(t))?.id).toBe(id);
    const reserve = { id, day: DAY, globalDailyCap: 1n << 40n, now: NOW };
    expect(await store.reserve(t, reserve)).toEqual({ kind: 'reserved' });
    expect(await store.release(t, id)).toBe(true);
    expect((await store.prepare(t, opening())).kind).toBe('prepared');
    expect(await store.reserve(t, reserve)).toEqual({ kind: 'reserved' });
    expect(await store.settle(t, id)).toBe(true);
    expect((await store.visible(t))?.status).toBe('created');
  });

  it('reads a second account for the same wallet as taken', async () => {
    const store = databaseAccountSponsorshipStore(db);
    const wallet = testAccount();
    const one = await fixture.tenant('first');
    const two = await fixture.tenant('second');
    const mine = await store.prepare(one, opening(wallet));
    const theirs = await store.prepare(two, opening(wallet));
    const at = { day: DAY, globalDailyCap: 1n << 40n, now: NOW };
    expect(await store.reserve(one, { id: mine.sponsorship.id, ...at })).toEqual({
      kind: 'reserved',
    });
    expect(await store.reserve(two, { id: theirs.sponsorship.id, ...at })).toEqual({
      kind: 'taken',
    });
  });

  it('passes on any other failure', async () => {
    const store = databaseAccountSponsorshipStore(db);
    const t = await fixture.tenant('bad input');
    await expect(
      store.reserve(t, { id: 'not-a-uuid', day: DAY, globalDailyCap: 1n, now: NOW }),
    ).rejects.toThrow();
  });
});
