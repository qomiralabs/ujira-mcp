// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Two worker instances on one database sharing a pool of channel accounts,
// as two containers do while a deploy overlaps them. Each instance has its
// own Database and its own pool, so only the lock in Postgres keeps them off
// a channel the other is sending from.

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { channelPool, type ChannelPool } from '../src/chain/channels.js';
import type { TxSigner } from '../src/chain/types.js';
import type { Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { postgresSharedLock } from '../src/server/account-turns.js';
import { testSigner } from './fake-rpc.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const channels: TxSigner[] = [testSigner('pool one'), testSigner('pool two')];

let database: TestDatabase;
let first: Database;
let second: Database;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  first = databaseAsServiceRoles(roleUrls, database, 4);
  second = databaseAsServiceRoles(roleUrls, database, 4);
});

afterAll(async () => {
  await Promise.all([first.close(), second.close()]);
  await database.drop();
});

function pool(db: Database, leaseMs = 60_000): ChannelPool {
  return channelPool({
    load: () => Promise.resolve(channels),
    shared: postgresSharedLock(db, leaseMs, 'worker'),
    leaseMs,
    pollMs: 20,
    waitMs: 20_000,
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('channel accounts across two instances', () => {
  it('never lets two sends use one channel at once, and keeps every channel busy', async () => {
    const pools = [pool(first), pool(second)];
    const inUse = new Map<string, number>();
    let overlap = false;
    let peak = 0;
    const send = (p: ChannelPool) =>
      p.run(async (channel) => {
        const key = channel?.publicKey ?? 'none';
        const now = (inUse.get(key) ?? 0) + 1;
        inUse.set(key, now);
        if (now > 1) overlap = true;
        peak = Math.max(
          peak,
          [...inUse.values()].reduce((a, b) => a + b, 0),
        );
        await pause(80);
        inUse.set(key, (inUse.get(key) ?? 1) - 1);
        return key;
      });
    const used = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((i) => send(pools[i % 2] as ChannelPool)),
    );

    expect(overlap).toBe(false);
    expect(peak).toBe(2);
    expect(new Set(used)).toEqual(new Set(channels.map((c) => c.publicKey)));
  });

  it('lets a channel go when a send stalls past its lease, so the other instance can use it', async () => {
    const only = [channels[0] as TxSigner];
    const stalled = channelPool({
      load: () => Promise.resolve(only),
      shared: postgresSharedLock(first, 400, 'worker'),
      leaseMs: 400,
    });
    const other = channelPool({
      load: () => Promise.resolve(only),
      shared: postgresSharedLock(second, 60_000, 'worker'),
      pollMs: 50,
      waitMs: 15_000,
    });
    let release: () => void = () => undefined;
    const stuck = stalled.run(
      () =>
        new Promise<string>((resolve) => {
          release = () => {
            resolve('late');
          };
        }),
    );
    await pause(100);
    const started = Date.now();
    const next = await other.run((channel) => Promise.resolve(channel?.publicKey));
    expect(next).toBe(only[0]?.publicKey);
    // Not before the lease ran out.
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    release();
    expect(await stuck).toBe('late');
  });
});
