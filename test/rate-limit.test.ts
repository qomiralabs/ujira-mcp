// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The limiter's arithmetic, bucket keys, headers and settings, with a fake
// store. The routes are in v1-rate-limit.test.ts and the Postgres buckets in
// v1-rate-limit.db.test.ts.

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  addressBucketKey,
  createRateLimiter,
  keyBucketKey,
  loadRateLimitSettings,
  RATE_LIMIT_DEFAULTS,
  rateLimitHeaders,
  type BucketRequest,
  type BucketResult,
  type BucketStore,
} from '../src/auth/rate-limit.js';
import { deriveSubkey } from '../src/keys/sealer.js';
import { requireSubkey } from '../src/keys/settings.js';

const HMAC = randomBytes(32);

function fakeStore(tokens: number | undefined, allowed = true) {
  const asked: (readonly BucketRequest[])[] = [];
  const store: BucketStore = {
    take: (buckets) => {
      asked.push(buckets);
      const results: BucketResult[] = buckets.map((bucket) => ({
        key: bucket.key,
        allowed,
        tokens: tokens ?? bucket.capacity - 1,
      }));
      return Promise.resolve(results);
    },
  };
  return { store, asked };
}

describe('the defaults', () => {
  it('are the published limits', () => {
    expect(RATE_LIMIT_DEFAULTS).toEqual({
      apiKey: { capacity: 100, refillPerSecond: 20 },
      clientAddress: { capacity: 120, refillPerSecond: 10 },
    });
  });
});

describe('bucket keys', () => {
  it('are digests in the shape the bucket table accepts, holding no id', () => {
    const tokenId = randomUUID();
    const key = keyBucketKey(tokenId);
    expect(key).toMatch(/^api_key:[0-9a-f]{64}$/);
    expect(key).not.toContain(tokenId);
    expect(keyBucketKey(tokenId)).toBe(key);
    expect(keyBucketKey(randomUUID())).not.toBe(key);
  });

  it('key an address with a secret, so a digest cannot be looked up in a table of every address', () => {
    const key = addressBucketKey('203.0.113.9', HMAC);
    expect(key).toMatch(/^client_address:[0-9a-f]{64}$/);
    expect(key).not.toContain('203.0.113.9');
    expect(addressBucketKey('203.0.113.9', HMAC)).toBe(key);
    expect(addressBucketKey('203.0.113.9', randomBytes(32))).not.toBe(key);
    expect(addressBucketKey('203.0.113.10', HMAC)).not.toBe(key);
  });

  it('never let a key id and an address share a bucket', () => {
    expect(keyBucketKey('x').split(':')[1]).not.toBe(addressBucketKey('x', HMAC).split(':')[1]);
  });
});

describe('createRateLimiter', () => {
  it('asks for the key bucket alone, with the key budget', async () => {
    const { store, asked } = fakeStore(undefined);
    await createRateLimiter(store, HMAC).forKey('token-1');
    expect(asked).toEqual([[{ key: keyBucketKey('token-1'), capacity: 100, refillPerSecond: 20 }]]);
  });

  it('asks for the address bucket alone, with the address budget', async () => {
    const { store, asked } = fakeStore(undefined);
    const settings = {
      apiKey: { capacity: 5, refillPerSecond: 1 },
      clientAddress: { capacity: 7, refillPerSecond: 2 },
    };
    await createRateLimiter(store, HMAC, settings).forAddress('2001:db8:0:1::/64');
    expect(asked).toEqual([
      [{ key: addressBucketKey('2001:db8:0:1::/64', HMAC), capacity: 7, refillPerSecond: 2 }],
    ]);
  });

  it('reports what is left and when the bucket is full again when allowed', async () => {
    const { store } = fakeStore(40);
    expect(await createRateLimiter(store, HMAC).forKey('t')).toEqual({
      kind: 'api_key',
      allowed: true,
      limit: 100,
      remaining: 40,
      // (100 - 40) / 20 per second.
      resetSeconds: 3,
      retryAfterSeconds: 0,
    });
  });

  it('asks a refused caller to wait for one token, never for no time', async () => {
    const { store } = fakeStore(0, false);
    const settings = { ...RATE_LIMIT_DEFAULTS, clientAddress: { capacity: 4, refillPerSecond: 1 } };
    expect(await createRateLimiter(store, HMAC, settings).forAddress('a')).toEqual({
      kind: 'client_address',
      allowed: false,
      limit: 4,
      remaining: 0,
      resetSeconds: 4,
      retryAfterSeconds: 1,
    });
    // A fast refill still leaves at least a second.
    const fast = createRateLimiter(fakeStore(0, false).store, HMAC);
    expect((await fast.forKey('t')).retryAfterSeconds).toBe(1);
  });

  it('refuses when the store does not answer for the bucket', async () => {
    const none: BucketStore = { take: () => Promise.resolve([]) };
    expect((await createRateLimiter(none, HMAC).forKey('t')).allowed).toBe(false);
    const other: BucketStore = {
      take: () => Promise.resolve([{ key: 'api_key:other', allowed: true, tokens: 5 }]),
    };
    expect((await createRateLimiter(other, HMAC).forKey('t')).allowed).toBe(false);
  });

  it('lets a store failure through, so an outage is answered and not ignored', async () => {
    const down: BucketStore = { take: () => Promise.reject(new Error('down')) };
    await expect(createRateLimiter(down, HMAC).forAddress('a')).rejects.toThrow('down');
  });
});

describe('rateLimitHeaders', () => {
  it('names the limit, what is left and when it resets', () => {
    expect(
      rateLimitHeaders({
        kind: 'api_key',
        allowed: true,
        limit: 40,
        remaining: 39,
        resetSeconds: 1,
        retryAfterSeconds: 0,
      }),
    ).toEqual({ 'ratelimit-limit': '40', 'ratelimit-remaining': '39', 'ratelimit-reset': '1' });
  });
});

describe('loadRateLimitSettings', () => {
  it('uses the defaults when nothing is set', () => {
    expect(loadRateLimitSettings({})).toEqual(RATE_LIMIT_DEFAULTS);
    expect(loadRateLimitSettings({ UJIRA_RATE_LIMIT_KEY_BURST: ' ' })).toEqual(RATE_LIMIT_DEFAULTS);
  });

  it('reads every setting', () => {
    expect(
      loadRateLimitSettings({
        UJIRA_RATE_LIMIT_KEY_BURST: '10',
        UJIRA_RATE_LIMIT_KEY_PER_SECOND: '2',
        UJIRA_RATE_LIMIT_ADDRESS_BURST: ' 30 ',
        UJIRA_RATE_LIMIT_ADDRESS_PER_SECOND: '3',
      }),
    ).toEqual({
      apiKey: { capacity: 10, refillPerSecond: 2 },
      clientAddress: { capacity: 30, refillPerSecond: 3 },
    });
  });

  it.each([
    ['UJIRA_RATE_LIMIT_KEY_BURST', '0'],
    ['UJIRA_RATE_LIMIT_KEY_BURST', '100001'],
    ['UJIRA_RATE_LIMIT_KEY_PER_SECOND', '1.5'],
    ['UJIRA_RATE_LIMIT_ADDRESS_BURST', '-1'],
    ['UJIRA_RATE_LIMIT_ADDRESS_PER_SECOND', '10001'],
    ['UJIRA_RATE_LIMIT_ADDRESS_PER_SECOND', 'ten'],
  ])('refuses %s=%s, naming the setting', (name, value) => {
    expect(() => loadRateLimitSettings({ [name]: value })).toThrow(name);
  });
});

describe('the address digest key', () => {
  const kek = randomBytes(32).toString('base64');

  it('is derived from the key encryption key, the same on every instance and unlike it', () => {
    const key = requireSubkey({ UJIRA_KEY_ENCRYPTION_KEY: `${kek}\n` }, 'rate_limit_address', 'x');
    expect(key).toHaveLength(32);
    expect(key.equals(deriveSubkey(kek, 'rate_limit_address'))).toBe(true);
    expect(key.equals(Buffer.from(kek, 'base64'))).toBe(false);
    const other = deriveSubkey(randomBytes(32).toString('base64'), 'rate_limit_address');
    expect(key.equals(other)).toBe(false);
  });

  it('refuses to start without a key encryption key, naming what needs it', () => {
    expect(() => requireSubkey({}, 'rate_limit_address', 'UJIRA_SIGN_IN=on')).toThrow(
      /UJIRA_SIGN_IN=on needs UJIRA_KEY_ENCRYPTION_KEY/,
    );
    expect(() =>
      requireSubkey({ UJIRA_KEY_ENCRYPTION_KEY: 'short' }, 'rate_limit_address', 'x'),
    ).toThrow(/UJIRA_KEY_ENCRYPTION_KEY/);
  });
});
