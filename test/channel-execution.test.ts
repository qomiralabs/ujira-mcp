// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Executes through the real adapter, the real RPC gateway and the real
// transaction building and signing, against a ledger kept in memory behind
// the RPC client. The ledger takes at most one transaction per source account
// in each ledger and checks every sequence number, as the network does, so a
// send that reuses one is refused with txBadSeq.

import { randomBytes } from 'node:crypto';

import {
  Account,
  Keypair,
  Networks,
  SorobanDataBuilder,
  rpc,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { callOptions } from '../src/chain/adapter.js';
import { channelPool } from '../src/chain/channels.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { RpcGateway } from '../src/chain/stellar/gateway.js';
import {
  TESTNET_FACTORY,
  TESTNET_USDC_CONTRACT,
  TESTNET_USDC_ISSUER,
} from '../src/chain/stellar/testnet.js';
import { MANDATE, executor, testSigner } from './fake-rpc.js';
import { FakeNetwork } from './fake-network.js';

interface Landed {
  readonly hash: string;
  readonly source: string;
  readonly opSource: string | undefined;
  readonly signers: readonly string[];
  readonly ledger: number;
}

/** One ledger at a time: sends wait in it until the test closes it. */
class Ledger {
  latest = 1;
  readonly sequences = new Map<string, bigint>();
  readonly open: { tx: Transaction; hash: string }[] = [];
  readonly landed = new Map<string, Landed>();
  readonly refused: string[] = [];
  readonly loads: string[] = [];

  account(id: string): Account {
    this.loads.push(id);
    return new Account(id, (this.sequences.get(id) ?? 100n).toString());
  }

  send(tx: Transaction): rpc.Api.SendTransactionResponse {
    const hash = Buffer.from(tx.hash()).toString('hex');
    const expected = (this.sequences.get(tx.source) ?? 100n) + 1n;
    const sameSource = this.open.some((o) => o.tx.source === tx.source);
    if (BigInt(tx.sequence) !== expected || sameSource) {
      this.refused.push(tx.source);
      return {
        status: 'ERROR',
        hash,
        latestLedger: this.latest,
        latestLedgerCloseTime: 0,
        errorResult: { result: { type: 'txBadSeq' } },
      } as unknown as rpc.Api.SendTransactionResponse;
    }
    this.open.push({ tx, hash });
    return {
      status: 'PENDING',
      hash,
      latestLedger: this.latest,
      latestLedgerCloseTime: 0,
    };
  }

  close(): void {
    this.latest += 1;
    for (const { tx, hash } of this.open.splice(0)) {
      this.sequences.set(tx.source, BigInt(tx.sequence));
      const hashBytes = Buffer.from(tx.hash());
      this.landed.set(hash, {
        hash,
        source: tx.source,
        opSource: tx.operations[0]?.source,
        signers: [tx.source, tx.operations[0]?.source ?? tx.source].filter((who) =>
          tx.signatures.some((sig) => Keypair.fromPublicKey(who).verify(hashBytes, sig.signature)),
        ),
        ledger: this.latest,
      });
    }
  }
}

let ledger: Ledger;
let sends: { mock: { calls: unknown[] } };

const simulation = (): rpc.Api.SimulateTransactionResponse => ({
  id: '1',
  latestLedger: 1,
  events: [],
  _parsed: true,
  minResourceFee: '100',
  transactionData: new SorobanDataBuilder(),
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
});

beforeEach(() => {
  ledger = new Ledger();
  vi.spyOn(rpc.Server.prototype, 'getAccount').mockImplementation((id: string) =>
    Promise.resolve(ledger.account(id)),
  );
  vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockImplementation(() =>
    Promise.resolve(simulation()),
  );
  sends = vi
    .spyOn(rpc.Server.prototype, 'sendTransaction')
    .mockImplementation((tx: Transaction | FeeBumpTransaction) =>
      Promise.resolve(ledger.send(tx as Transaction)),
    );
  vi.spyOn(rpc.Server.prototype, 'getTransaction').mockImplementation((hash: string) => {
    const got = ledger.landed.get(hash);
    return Promise.resolve(
      (got === undefined
        ? { status: rpc.Api.GetTransactionStatus.NOT_FOUND }
        : {
            status: rpc.Api.GetTransactionStatus.SUCCESS,
            ledger: got.ledger,
          }) as unknown as rpc.Api.GetTransactionResponse,
    );
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const channels = [testSigner('channel 1'), testSigner('channel 2'), testSigner('channel 3')];

function adapter(withChannels: boolean): StellarChainAdapter {
  return new StellarChainAdapter({
    gateway: new RpcGateway({
      rpcUrl: 'https://rpc.invalid',
      networkPassphrase: Networks.TESTNET,
      readSource: executor.publicKey,
      pollIntervalMs: 2,
    }),
    chain: new FakeNetwork(),
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
    ...(withChannels
      ? { channels: channelPool({ load: () => Promise.resolve(channels), start: 0 }) }
      : {}),
  });
}

const payoutId = () => randomBytes(32).toString('hex');

/** Starts `n` executes together, closes one ledger once all of them were sent, and settles them. */
async function executeTogether(chain: StellarChainAdapter, n: number) {
  const runs = Array.from({ length: n }, () =>
    chain
      .executePayout(MANDATE, payoutId(), executor, callOptions('test', 5_000))
      .then((r) => ({ ok: true as const, hash: r.txHash }))
      .catch((error: unknown) => ({ ok: false as const, error })),
  );
  await vi.waitFor(() => {
    expect(ledger.open.length + ledger.refused.length).toBeGreaterThanOrEqual(n);
  });
  ledger.close();
  return Promise.all(runs);
}

describe('executing payouts from channel accounts', () => {
  it('lands three payouts in one ledger from three channels, with no sequence refused', async () => {
    const results = await executeTogether(adapter(true), 3);

    expect(results.every((r) => r.ok)).toBe(true);
    expect(ledger.refused).toEqual([]);
    const landed = [...ledger.landed.values()];
    expect(new Set(landed.map((l) => l.ledger))).toEqual(new Set([2]));
    expect(landed.map((l) => l.source).sort()).toEqual(channels.map((c) => c.publicKey).sort());
    for (const l of landed) {
      // The executor authorizes as the operation's source, and signed; the
      // channel signed only as the transaction's source.
      expect(l.opSource).toBe(executor.publicKey);
      expect([...l.signers].sort()).toEqual([l.source, executor.publicKey].sort());
    }
    // The executor's own sequence number was never read, let alone used.
    expect(ledger.loads).not.toContain(executor.publicKey);
    expect(ledger.sequences.has(executor.publicKey)).toBe(false);
  });

  it('collides on the executor sequence number without channels, which is what they are for', async () => {
    const results = await executeTogether(adapter(false), 3);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(ledger.refused.every((who) => who === executor.publicKey)).toBe(true);
    expect(ledger.refused.length).toBeGreaterThan(0);
  });

  it('builds again on a fresh load and sends once more when the sequence number was taken', async () => {
    const chain = adapter(true);
    const [channel] = channels;
    if (channel === undefined) throw new Error('no channel');
    // Something outside the turns sent from the channel after this one loaded it.
    const realLoad = ledger.account.bind(ledger);
    let first = true;
    vi.spyOn(ledger, 'account').mockImplementation((id: string) => {
      const account = realLoad(id);
      if (first && id === channel.publicKey) {
        first = false;
        ledger.sequences.set(id, BigInt(account.sequenceNumber()) + 1n);
      }
      return account;
    });
    const announced: string[] = [];
    const done = chain.executePayout(MANDATE, payoutId(), executor, callOptions('test', 5_000), {
      beforeSend: (hash) => {
        announced.push(hash);
        return Promise.resolve();
      },
    });
    await vi.waitFor(() => {
      expect(ledger.open).toHaveLength(1);
    });
    ledger.close();
    const { txHash } = await done;

    expect(ledger.refused).toEqual([channel.publicKey]);
    expect(announced).toHaveLength(2);
    expect(announced[1]).toBe(txHash);
    expect(ledger.landed.has(announced[0] ?? '')).toBe(false);
  });

  it('gives up after the second refusal rather than chase the sequence number', async () => {
    const chain = adapter(true);
    vi.spyOn(ledger, 'send').mockImplementation(
      (tx: Transaction) =>
        ({
          status: 'ERROR',
          hash: Buffer.from(tx.hash()).toString('hex'),
          latestLedger: 1,
          latestLedgerCloseTime: 0,
          errorResult: { result: { type: 'txBadSeq' } },
        }) as unknown as rpc.Api.SendTransactionResponse,
    );
    await expect(
      chain.executePayout(MANDATE, payoutId(), executor, callOptions('test', 5_000)),
    ).rejects.toMatchObject({ code: 'TX_FAILED' });
    expect(sends.mock.calls).toHaveLength(2);
  });

  it('refuses other rejections at once, without a second send', async () => {
    const chain = adapter(true);
    vi.spyOn(ledger, 'send').mockImplementation(
      (tx: Transaction) =>
        ({
          status: 'ERROR',
          hash: Buffer.from(tx.hash()).toString('hex'),
          latestLedger: 1,
          latestLedgerCloseTime: 0,
          errorResult: { result: { type: 'txInsufficientBalance' } },
        }) as unknown as rpc.Api.SendTransactionResponse,
    );
    await expect(
      chain.executePayout(MANDATE, payoutId(), executor, callOptions('test', 5_000)),
    ).rejects.toMatchObject({ code: 'TX_FAILED' });
    expect(sends.mock.calls).toHaveLength(1);
  });
});
