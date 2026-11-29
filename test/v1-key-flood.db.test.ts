// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 rate limit as the web role composes it, on a test database: a
// flood of made up API keys from one client address costs a lookup and a
// security event only while that address has budget left. Past it, every
// request is the one bucket update and nothing more, however many keys it
// sends, while another address is checked as before.

import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { issueToken } from '../src/auth/token.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { StellarAgentAccounts } from '../src/chain/stellar/agent-accounts.js';
import { TESTNET_USDC_ISSUER } from '../src/chain/stellar/testnet.js';
import type { Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { createSealer } from '../src/keys/sealer.js';
import { v1Routes } from '../src/server/v1-routes.js';
import { codeOf, requestFor, type Request } from './api-key-helpers.js';
import { FakeNetwork } from './fake-network.js';
import { ASSET, FakeMandateRpc } from './fake-rpc.js';
import { ORIGIN } from './sign-in-helpers.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const BURST = 4;

let database: TestDatabase;
let db: Database;
let request: Request;
const lines: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  const composed = v1Routes({
    db,
    adapter: new StellarChainAdapter({
      gateway: new FakeMandateRpc(),
      chain: new FakeNetwork(),
      factory: FACTORY,
      asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: ASSET },
    }),
    origin: ORIGIN,
    network: 'testnet',
    log: (line) => lines.push(line),
    sealer: createSealer(randomBytes(32).toString('base64')),
    addressKey: randomBytes(32),
    // The slowest refill the table takes: a test this short sees a few tokens
    // come back at most, so the counts below leave room for them.
    rateLimits: {
      apiKey: { capacity: 10, refillPerSecond: 1 },
      clientAddress: { capacity: BURST, refillPerSecond: 1 },
    },
    agentAccounts: new StellarAgentAccounts({
      network: 'stellar:testnet',
      chain: {
        friendbot: () => Promise.resolve(),
        accountFacts: () => Promise.resolve({ exists: true, trustlines: [], memoRequired: false }),
      },
    }),
  });
  const { app } = createV1App({
    routes: composed.routes,
    crossOrigin: composed.crossOrigin,
    refusalOrigin: composed.refusalOrigin,
    rateLimit: composed.rateLimit,
    log: (line) => lines.push(line),
  });
  request = requestFor(app);
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

async function count(table: string): Promise<number> {
  const [row] = await ownerQuery<{ n: string }>(
    database,
    `select count(*)::text as n from ${table}`,
  );
  return Number(row?.n);
}

const FLOOD = 60;

describe('a flood of made up keys from one address', () => {
  it('stops writing security events once the address is out of budget', async () => {
    const client = '198.51.100.40';
    const forged = (i: number) =>
      request('GET', '/v1/recipients', {
        key: issueToken(i % 2 === 0 ? 'test' : 'live').token,
        client,
      });

    const started = Date.now();
    let limited = 0;
    for (let i = 0; i < BURST + FLOOD; i += 1) {
      const answer = await forged(i);
      if (codeOf(answer) === 'RATE_LIMITED') limited += 1;
    }
    // Tokens that came back while the flood ran, at one a second, each
    // let one more key be checked.
    const refilled = Math.ceil((Date.now() - started) / 1000);
    const events = await count('ops.security_events');
    expect(events).toBeGreaterThanOrEqual(BURST);
    expect(events).toBeLessThanOrEqual(BURST + refilled);
    expect(limited).toBe(BURST + FLOOD - events);
    expect(lines.filter((l) => l.startsWith('event=token_refused'))).toHaveLength(events);
    // One bucket for the address, none for any key it sent.
    expect(await count('ujira.rate_limit_buckets')).toBe(1);

    // Another address still has its budget, and its refused key is recorded.
    const elsewhere = await request('GET', '/v1/recipients', {
      key: issueToken('test').token,
      client: '198.51.100.41',
    });
    expect(codeOf(elsewhere)).toBe('TOKEN_INVALID');
    expect(await count('ops.security_events')).toBe(events + 1);
  });
});
