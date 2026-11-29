// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 rate limit on the real bucket table, logged in as the app is in
// production. Two limiters stand for two instances of the web role: a key's
// budget and an address's budget are shared between them, which is the only
// way to show a limit is not per process, and the table accepts the keys the
// limiter makes.

import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createRateLimiter, type RateLimitSettings } from '../src/auth/rate-limit.js';
import { databaseBucketStore } from '../src/auth/rate-limit-store.js';
import type { Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  type TestDatabase,
} from '../src/db/testing/index.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let db: Database;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

// A refill of one a second leaves room for a slow container between takes
// without letting a whole token back in.
const SMALL: RateLimitSettings = {
  apiKey: { capacity: 2, refillPerSecond: 1 },
  clientAddress: { capacity: 2, refillPerSecond: 1 },
};

describe('the Postgres buckets', () => {
  it('share one key budget between two instances, and keep another key apart', async () => {
    const hmac = randomBytes(32);
    const one = createRateLimiter(databaseBucketStore(db), hmac, SMALL);
    const two = createRateLimiter(databaseBucketStore(db), hmac, SMALL);
    const key = randomUUID();
    expect((await one.forKey(key)).allowed).toBe(true);
    expect((await two.forKey(key)).allowed).toBe(true);
    const refused = await one.forKey(key);
    expect(refused).toMatchObject({ kind: 'api_key', allowed: false, remaining: 0 });
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect((await two.forKey(randomUUID())).allowed).toBe(true);
  });

  it('share one address budget between instances that hold the same digest key', async () => {
    const hmac = randomBytes(32);
    const one = createRateLimiter(databaseBucketStore(db), hmac, SMALL);
    const two = createRateLimiter(databaseBucketStore(db), hmac, SMALL);
    const client = '198.51.100.30';
    expect((await one.forAddress(client)).allowed).toBe(true);
    expect((await two.forAddress(client)).allowed).toBe(true);
    expect((await two.forAddress(client)).allowed).toBe(false);
    expect((await one.forAddress('198.51.100.31')).allowed).toBe(true);
    // A different digest key is a different bucket, which is why every
    // instance must derive the same one.
    const stranger = createRateLimiter(databaseBucketStore(db), randomBytes(32), SMALL);
    expect((await stranger.forAddress(client)).allowed).toBe(true);
  });

  it('report the budget left after each take', async () => {
    const limiter = createRateLimiter(databaseBucketStore(db), randomBytes(32), {
      ...SMALL,
      apiKey: { capacity: 5, refillPerSecond: 1 },
    });
    const key = randomUUID();
    const first = await limiter.forKey(key);
    expect(first).toMatchObject({ allowed: true, limit: 5, remaining: 4 });
    expect((await limiter.forKey(key)).remaining).toBeLessThanOrEqual(4);
  });
});
