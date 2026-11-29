// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Rate limits for /v1: one budget per API key, and one per client address
// for every request that does not carry a valid key. The buckets live in
// Postgres rather than in this process, so a limit holds across every
// instance of the web role.
//
// A bucket's key is a digest of what it limits, because the table sits in a
// schema that holds no customer data and has no tenant columns. The digest
// also means two kinds of bucket for one id can never collide. An address
// gets a keyed digest instead, because every IPv4 address can be hashed and
// looked up in an afternoon; the key comes from the environment, so every
// instance shares the same buckets.

import { createHash, createHmac } from 'node:crypto';

import { z } from 'zod';

import { EngineError } from '../errors.js';

export interface RateLimitRule {
  /** The burst: how many requests a full bucket allows at once. */
  readonly capacity: number;
  /** Whole tokens a second, at least 1, which is what the bucket table takes. */
  readonly refillPerSecond: number;
}

export interface RateLimitSettings {
  /** Every request made with one valid API key. */
  readonly apiKey: RateLimitRule;
  /** Every request from one client address that carries no valid key, sessions included. */
  readonly clientAddress: RateLimitRule;
}

// A key belongs to a server doing real work, so it gets a steady 20 a second.
// An address covers a person in the dashboard, whose screens fire a handful of
// reads at once and page through long lists, and everyone behind one NAT, so
// it gets a deep burst and a slower refill.
export const RATE_LIMIT_DEFAULTS: RateLimitSettings = Object.freeze({
  apiKey: Object.freeze({ capacity: 100, refillPerSecond: 20 }),
  clientAddress: Object.freeze({ capacity: 120, refillPerSecond: 10 }),
});

/** Which budget answered, for the log line and nothing else. */
export type RateLimitKind = 'api_key' | 'client_address';

export interface RateLimitDecision {
  readonly kind: RateLimitKind;
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  /** Seconds until the bucket is full again. */
  readonly resetSeconds: number;
  /** Seconds until a retry can succeed; 0 when allowed. */
  readonly retryAfterSeconds: number;
}

export interface BucketRequest {
  readonly key: string;
  readonly capacity: number;
  readonly refillPerSecond: number;
}

export interface BucketResult {
  readonly key: string;
  readonly allowed: boolean;
  /** Whole tokens left after this request. */
  readonly tokens: number;
}

export interface BucketStore {
  /** Refills the buckets and takes one token from each, all or none, in one call. */
  take(buckets: readonly BucketRequest[]): Promise<readonly BucketResult[]>;
}

export interface RateLimiter {
  /** One request made with this key, by its id, never its secret. */
  forKey(tokenId: string): Promise<RateLimitDecision>;
  /** One request from this client, as the HTTP server keyed it (an IPv6 caller by its /64). */
  forAddress(client: string): Promise<RateLimitDecision>;
}

/** The key's id is a uuid, which tells nobody anything, but it is hashed so the table shape holds. */
export function keyBucketKey(tokenId: string): string {
  const digest = createHash('sha256').update(`api_key:${tokenId}`, 'utf8').digest('hex');
  return `api_key:${digest}`;
}

export function addressBucketKey(client: string, hmacKey: Uint8Array): string {
  const digest = createHmac('sha256', hmacKey)
    .update(`client_address:${client}`, 'utf8')
    .digest('hex');
  return `client_address:${digest}`;
}

function secondsUntil(tokensNeeded: number, refillPerSecond: number): number {
  return Math.max(Math.ceil(tokensNeeded / refillPerSecond), 0);
}

async function takeOne(
  store: BucketStore,
  kind: RateLimitKind,
  bucket: BucketRequest,
): Promise<RateLimitDecision> {
  const results = await store.take([bucket]);
  const result = results.find((r) => r.key === bucket.key);
  // A store that does not answer for the bucket has not said yes to it.
  const allowed = results.length === 1 && result?.allowed === true;
  const tokens = Math.max(result?.tokens ?? 0, 0);
  return {
    kind,
    allowed,
    limit: bucket.capacity,
    remaining: allowed ? Math.floor(tokens) : 0,
    resetSeconds: secondsUntil(bucket.capacity - tokens, bucket.refillPerSecond),
    // Never zero when refused, or a client would retry in a tight loop.
    retryAfterSeconds: allowed ? 0 : Math.max(secondsUntil(1 - tokens, bucket.refillPerSecond), 1),
  };
}

/** `hmacKey` has to be the same on every instance, or each keeps its own address buckets. */
export function createRateLimiter(
  store: BucketStore,
  hmacKey: Uint8Array,
  settings: RateLimitSettings = RATE_LIMIT_DEFAULTS,
): RateLimiter {
  return {
    forKey: (tokenId) =>
      takeOne(store, 'api_key', { key: keyBucketKey(tokenId), ...settings.apiKey }),
    forAddress: (client) =>
      takeOne(store, 'client_address', {
        key: addressBucketKey(client, hmacKey),
        ...settings.clientAddress,
      }),
  };
}

/** The headers every limited response carries, refused or not. */
export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  return {
    'ratelimit-limit': String(decision.limit),
    'ratelimit-remaining': String(decision.remaining),
    'ratelimit-reset': String(decision.resetSeconds),
  };
}

type Env = Readonly<Record<string, string | undefined>>;

// The bucket function refuses a capacity or a refill below 1, and the upper
// bounds keep a typo from switching a limit off in all but name.
const BOUNDS = {
  capacity: { min: 1, max: 100_000 },
  refillPerSecond: { min: 1, max: 10_000 },
} as const;

function whole(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const parsed = z
    .string()
    .regex(/^\d{1,9}$/)
    .transform((s) => Number.parseInt(s, 10))
    .pipe(z.number().int().min(min).max(max))
    .safeParse(raw);
  if (!parsed.success) {
    throw new EngineError('config_invalid', `${name} must be a whole number from ${min} to ${max}`);
  }
  return parsed.data;
}

function rule(env: Env, prefix: string, fallback: RateLimitRule): RateLimitRule {
  return {
    capacity: whole(
      env,
      `${prefix}_BURST`,
      fallback.capacity,
      BOUNDS.capacity.min,
      BOUNDS.capacity.max,
    ),
    refillPerSecond: whole(
      env,
      `${prefix}_PER_SECOND`,
      fallback.refillPerSecond,
      BOUNDS.refillPerSecond.min,
      BOUNDS.refillPerSecond.max,
    ),
  };
}

export function loadRateLimitSettings(env: Env = process.env): RateLimitSettings {
  return {
    apiKey: rule(env, 'UJIRA_RATE_LIMIT_KEY', RATE_LIMIT_DEFAULTS.apiKey),
    clientAddress: rule(env, 'UJIRA_RATE_LIMIT_ADDRESS', RATE_LIMIT_DEFAULTS.clientAddress),
  };
}
