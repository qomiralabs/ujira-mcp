// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sends from the fee sponsor's account in one process: the sponsored prepare
// and the keep alive pass take the same turns, a sequence number another
// sender took first is retried once on a fresh account, and a turn that does
// not come in time ends in a typed retryable error. The same across
// instances, through Postgres, is test/sponsor-turns.db.test.ts.

import { TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { ChainError, callOptions, type MandateAction } from '../src/chain/adapter.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { TESTNET_PASSPHRASE } from '../src/chain/stellar/gateway.js';
import { StellarEntryKeeper } from '../src/chain/stellar/ttl.js';
import { AccountBusyError, accountTurns, type AccountTurns } from '../src/chain/turns.js';
import { FakeMandateRpc, principal, testSigner } from './fake-rpc.js';
import {
  FACTORY,
  ISSUER,
  OWN_FEE,
  SequencedNetwork,
  USDC_CONTRACT,
  codeKey,
  sorobanDataOf,
} from './sequenced-network.js';

const sponsor = testSigner('fee-sponsor');
const NOW_MS = Date.UTC(2026, 10, 27, 22, 0, 0);

function world(chain: SequencedNetwork, turns: AccountTurns = accountTurns()) {
  const logs: string[] = [];
  const adapter = new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain,
    factory: FACTORY,
    asset: { code: 'USDC', issuer: ISSUER, contract: USDC_CONTRACT },
    feeSponsor: sponsor,
    sponsorTurns: turns,
    now: () => NOW_MS,
    log: (line) => logs.push(line),
  });
  const keeper = new StellarEntryKeeper({
    network: chain,
    turns,
    log: (line) => logs.push(line),
  });
  return { adapter, keeper, logs };
}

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
  adapter.prepareMandateAction(null, createAction(), callOptions('test', 30_000));

const resourceFeeOf = (xdr: string) =>
  sorobanDataOf(TransactionBuilder.fromXdr(xdr, TESTNET_PASSPHRASE) as Transaction)?.resourceFee;

const o = () => callOptions('keepalive', 30_000);

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

/** Another sender, outside the turns, takes the sponsor's next sequence number `times` times. */
function outsider(chain: SequencedNetwork, times: number): void {
  let left = times;
  chain.beforeSubmit = (tx) => {
    if (left > 0 && tx.source === sponsor.publicKey) {
      left -= 1;
      chain.useSequence(sponsor.publicKey);
    }
  };
}

describe('a sponsor send whose sequence number was taken', () => {
  it('is sent once more on the account loaded again, and the restore lands once', async () => {
    const chain = archivedWasm();
    outsider(chain, 1);
    const { adapter, logs } = world(chain);

    const req = await create(adapter);

    expect(chain.staleSends).toHaveLength(1);
    expect(chain.restores).toHaveLength(1);
    expect(BigInt(chain.restores[0]?.sequence ?? '0')).toBe(
      BigInt(chain.staleSends[0]?.sequence ?? '0') + 1n,
    );
    expect(resourceFeeOf(req.xdr)).toBe(OWN_FEE);
    expect(logs).toContain('event=fee_sponsor_sequence_retry reason=shared_restore_failed');
  });

  it('is tried again only once, then answers the refusal', async () => {
    const chain = archivedWasm();
    outsider(chain, 2);
    const { adapter } = world(chain);

    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(ChainError);
    expect([(error as ChainError).code, (error as ChainError).reason]).toEqual([
      'TX_FAILED',
      'tx_rejected',
    ]);
    expect(chain.staleSends).toHaveLength(2);
    expect(chain.restores).toHaveLength(0);
  });

  it('is retried once by the keep alive pass too', async () => {
    const chain = new SequencedNetwork(10);
    outsider(chain, 1);
    const { keeper, logs } = world(chain);

    const { txHash } = await keeper.extend(
      chain.shared.map((k) => k.toXdr('base64')),
      40 * 17_280,
      sponsor,
      o(),
    );

    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.staleSends).toHaveLength(1);
    expect(chain.extensions).toHaveLength(1);
    expect(logs).toContain('event=keepalive_sequence_retry what="extend ledger entries"');
  });
});

describe('the keep alive restore, on its turn', () => {
  it('sends nothing when the entries are live again', async () => {
    const chain = new SequencedNetwork(40);
    const { keeper } = world(chain);

    const restored = await keeper.restore([codeKey(2).toXdr('base64')], sponsor, o());

    expect(restored.txHash).toBeNull();
    expect(chain.landed).toEqual([]);
  });

  it('restores only the entries still archived', async () => {
    const chain = archivedWasm();
    const { keeper } = world(chain);

    const restored = await keeper.restore(
      [codeKey(1).toXdr('base64'), codeKey(2).toXdr('base64')],
      sponsor,
      o(),
    );

    expect(restored.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.restores).toHaveLength(1);
    expect(chain.archived(codeKey(2))).toBe(false);
  });
});

describe('one process sending from the sponsor', () => {
  it('has the prepare and the keep alive pass take the same turns, so they restore once', async () => {
    const chain = archivedWasm();
    const { adapter, keeper } = world(chain);

    await Promise.all([
      create(adapter),
      keeper.restore([codeKey(2).toXdr('base64')], sponsor, o()),
      create(adapter),
    ]);

    expect(chain.restores).toHaveLength(1);
    expect(chain.staleSends).toEqual([]);
  });

  it('answers a typed retryable error, and sends nothing, when its turn does not come in time', async () => {
    const chain = archivedWasm();
    const turns = accountTurns({ waitMs: 30 });
    const { adapter } = world(chain, turns);
    let release: () => void = () => undefined;
    const holding = turns.run(
      sponsor.publicKey,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(AccountBusyError);
    expect([(error as ChainError).code, (error as ChainError).reason]).toEqual([
      'UNAVAILABLE',
      'account_busy',
    ]);
    expect(chain.landed).toEqual([]);
    release();
    await holding;
  });
});
