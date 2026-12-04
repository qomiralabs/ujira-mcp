// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Two server instances on one database, as a zero downtime deploy runs the
// old and the new container side by side, both sending from the fee
// sponsor's account. Each instance is its own Database with its own pool and
// its own in process turns, so only the lock in Postgres keeps them apart.

import { TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { callOptions, ChainError, type MandateAction } from '../src/chain/adapter.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { TESTNET_PASSPHRASE } from '../src/chain/stellar/gateway.js';
import { StellarEntryKeeper } from '../src/chain/stellar/ttl.js';
import { AccountBusyError, accountTurns, type AccountTurns } from '../src/chain/turns.js';
import type { Database } from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { postgresSharedLock, sponsorTurns } from '../src/server/account-turns.js';
import { FakeMandateRpc, principal, testSigner } from './fake-rpc.js';
import {
  FACTORY,
  ISSUER,
  LEDGERS_PER_DAY,
  OWN_FEE,
  SequencedNetwork,
  USDC_CONTRACT,
  codeKey,
  sorobanDataOf,
} from './sequenced-network.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const sponsor = testSigner('fee-sponsor');
const NOW_MS = Date.UTC(2026, 10, 27, 22, 0, 0);

let database: TestDatabase;
// Two instances of the server, and a third that only holds the lock.
let first: Database;
let second: Database;
let third: Database;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  first = databaseAsServiceRoles(roleUrls, database, 2);
  second = databaseAsServiceRoles(roleUrls, database, 2);
  third = databaseAsServiceRoles(roleUrls, database, 2);
});

afterAll(async () => {
  await Promise.all([first.close(), second.close(), third.close()]);
  await database.drop();
});

function instance(chain: SequencedNetwork, turns: AccountTurns) {
  return new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain,
    factory: FACTORY,
    asset: { code: 'USDC', issuer: ISSUER, contract: USDC_CONTRACT },
    feeSponsor: sponsor,
    sponsorTurns: turns,
    now: () => NOW_MS,
  });
}

/** The shared entries with weeks left, and the Wasm every mandate runs archived. */
function archivedWasm(): SequencedNetwork {
  const chain = new SequencedNetwork(40);
  chain.archive(codeKey(2));
  return chain;
}

const createAction = (): MandateAction => ({
  kind: 'create',
  principal: principal.publicKey,
  agent: testSigner('agent').publicKey,
  executor: testSigner('executor').publicKey,
  approvers: [principal.publicKey],
  approvalsRequired: 1,
  limits: {
    totalBudget: 100_000_000n,
    perPaymentCap: 20_000_000n,
    perRecipientDailyCap: 50_000_000n,
    approvalThreshold: 15_000_000n,
    payoutTtlSeconds: 86_400n,
    expiresAt: BigInt(NOW_MS / 1000 + 2 * 86_400),
  },
  recipients: [],
});

const create = (adapter: StellarChainAdapter) =>
  adapter.prepareMandateAction(null, createAction(), callOptions('test', 60_000));

const resourceFeeOf = (xdr: string) =>
  sorobanDataOf(TransactionBuilder.fromXdr(xdr, TESTNET_PASSPHRASE) as Transaction)?.resourceFee;

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('fee sponsor sends across two instances on one database', () => {
  it('restore an archived shared entry once and never send on the same sequence number', async () => {
    const chain = archivedWasm();
    const a = instance(chain, sponsorTurns(first));
    const b = instance(chain, sponsorTurns(second));

    const requests = await Promise.all([create(a), create(b), create(a), create(b)]);

    expect(chain.restores).toHaveLength(1);
    expect(chain.extensions).toHaveLength(1);
    expect(chain.staleSends).toEqual([]);
    const sequences = chain.landed
      .filter((l) => l.source === sponsor.publicKey)
      .map((l) => l.sequence);
    expect(new Set(sequences).size).toBe(sequences.length);
    // Every principal signs for its own mandate only.
    for (const req of requests) expect(resourceFeeOf(req.xdr)).toBe(OWN_FEE);
    expect(chain.ledgersLeft(codeKey(2))).toBeGreaterThan(31 * LEDGERS_PER_DAY);
  });

  it('race and pay twice with turns in each process only, which is what the lock is for', async () => {
    const chain = archivedWasm();
    const a = instance(chain, accountTurns());
    const b = instance(chain, accountTurns());

    await Promise.all([create(a), create(b)]);

    expect(chain.restores.length + chain.staleSends.length).toBeGreaterThan(1);
  });

  it('let a keep alive pass on one instance skip a restore a prepare on the other made', async () => {
    const chain = archivedWasm();
    const adapter = instance(chain, sponsorTurns(first));
    const keeper = new StellarEntryKeeper({ network: chain, turns: sponsorTurns(second) });
    const wasm = codeKey(2).toXdr('base64');

    await Promise.all([
      create(adapter),
      keeper.restore([wasm], sponsor, callOptions('keepalive', 60_000)),
    ]);

    // Whichever had the turn first restored it; the other read it live.
    expect(chain.restores).toHaveLength(1);
    expect(chain.staleSends).toEqual([]);
  });

  it('let the keep alive pass send nothing for an entry already restored', async () => {
    const chain = archivedWasm();
    const adapter = instance(chain, sponsorTurns(first));
    const keeper = new StellarEntryKeeper({ network: chain, turns: sponsorTurns(second) });
    await create(adapter);

    const restored = await keeper.restore(
      [codeKey(2).toXdr('base64')],
      sponsor,
      callOptions('keepalive', 60_000),
    );

    expect(restored.txHash).toBeNull();
    expect(chain.restores).toHaveLength(1);
  });
});

describe('the wait for the sponsor lock', () => {
  it('ends in a typed retryable error while another instance holds it, and sends nothing', async () => {
    const chain = archivedWasm();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken: () => void = () => undefined;
    const isTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holder = postgresSharedLock(first)(sponsor.publicKey, 5_000, async () => {
      taken();
      await held;
      return 'held';
    });
    await isTaken;

    const adapter = instance(
      chain,
      accountTurns({ shared: postgresSharedLock(second), waitMs: 300 }),
    );
    const started = Date.now();
    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(AccountBusyError);
    expect(error).toBeInstanceOf(ChainError);
    expect([(error as ChainError).code, (error as ChainError).reason]).toEqual([
      'UNAVAILABLE',
      'account_busy',
    ]);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(chain.landed).toEqual([]);

    release();
    expect(await holder).toBe('held');
    const req = await create(adapter);
    expect(chain.restores).toHaveLength(1);
    expect(resourceFeeOf(req.xdr)).toBe(OWN_FEE);
  });

  it('is let go when a holder stalls past the hold bound, and the stalled work still answers', async () => {
    let finish: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let taken: () => void = () => undefined;
    const isTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holder = postgresSharedLock(first, 300)('stalled-account', 5_000, async () => {
      taken();
      await stalled;
      return 'finished late';
    });
    await isTaken;

    // Had once the server ends the stalled holder's idle transaction.
    const next = await postgresSharedLock(second)('stalled-account', 10_000, () =>
      Promise.resolve('next'),
    );
    expect(next).toBe('next');

    finish();
    expect(await holder).toBe('finished late');
  });

  it('sends nothing, and says so retryably, when the database cannot be reached', async () => {
    const gone = databaseAsServiceRoles(roleUrls, database, 1);
    await gone.close();
    let ran = false;

    const error = await refusal(() =>
      postgresSharedLock(gone)('any-account', 1_000, () => {
        ran = true;
        return Promise.resolve();
      }),
    );

    expect(ran).toBe(false);
    expect(error).toBeInstanceOf(ChainError);
    expect([(error as ChainError).code, (error as ChainError).reason]).toEqual([
      'UNAVAILABLE',
      'account_lock_unavailable',
    ]);
  });

  it("passes the locked work's own failure through as it is", async () => {
    const failure = new ChainError('TX_FAILED', 'refused on chain', { reason: 'x' });
    const error = await refusal(() =>
      postgresSharedLock(third)('failing-account', 1_000, () => Promise.reject(failure)),
    );
    expect(error).toBe(failure);
  });
});
