// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { Account, Keypair, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { ChainError, callOptions } from '../adapter.js';
import { accountTurns } from '../turns.js';
import { StellarChannelAccounts, stroopsToXlm } from './channel-accounts.js';
import { signerFrom } from './keys.js';
import { TxRejectedError, decimalToMinor, type AccountView, type Submitted } from './network.js';

const funder = signerFrom(Keypair.random());

/** Accounts and sends in memory; a send applies at once. */
class FakePort {
  readonly accounts = new Map<string, { seq: bigint; xlm: bigint }>([
    [funder.publicKey, { seq: 10n, xlm: 1_000n * 10_000_000n }],
  ]);
  readonly sent: Transaction[] = [];
  refuseNext: string | undefined;
  failNext = false;

  account(address: string): Promise<AccountView> {
    const found = this.accounts.get(address);
    return Promise.resolve(
      found === undefined
        ? { exists: false, xlm: null, usdc: null }
        : { exists: true, xlm: stroopsToXlm(found.xlm), usdc: null },
    );
  }

  loadAccount(address: string): Promise<Account> {
    const found = this.accounts.get(address);
    if (found === undefined) return Promise.reject(new Error('not found'));
    return Promise.resolve(new Account(address, found.seq.toString()));
  }

  submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    const t = tx as Transaction;
    const hash = Buffer.from(t.hash()).toString('hex');
    if (this.refuseNext !== undefined) {
      const result = this.refuseNext;
      this.refuseNext = undefined;
      return Promise.reject(new TxRejectedError(result));
    }
    this.sent.push(t);
    if (this.failNext) {
      this.failNext = false;
      return Promise.resolve({ hash, status: 'FAILED' });
    }
    const source = this.accounts.get(t.source);
    if (source !== undefined) source.seq = BigInt(t.sequence);
    for (const op of t.operations) {
      if (op.type === 'createAccount') {
        this.accounts.set(op.destination, { seq: 0n, xlm: decimalToMinor(op.startingBalance) });
      }
      if (op.type === 'payment') {
        const to = this.accounts.get(op.destination);
        if (to !== undefined) to.xlm += decimalToMinor(op.amount);
      }
    }
    return Promise.resolve({ hash, status: 'SUCCESS' });
  }
}

function setup() {
  const port = new FakePort();
  const retries: string[] = [];
  const accounts = new StellarChannelAccounts({
    network: 'stellar:testnet',
    chain: port,
    funderTurns: accountTurns(),
    onStaleSequence: () => retries.push('retry'),
  });
  return { port, accounts, retries };
}

const call = () => callOptions('test', 5_000);

describe('stroopsToXlm', () => {
  it('writes stroops as the decimal XLM the operations take, with integer math', () => {
    expect(stroopsToXlm(50_000_000n)).toBe('5.0000000');
    expect(stroopsToXlm(1n)).toBe('0.0000001');
    expect(stroopsToXlm(12_345_678_901n)).toBe('1234.5678901');
  });

  it('refuses nothing or less', () => {
    expect(() => stroopsToXlm(0n)).toThrow(RangeError);
  });
});

describe('StellarChannelAccounts', () => {
  it('makes a key whose signer opens only for its own account', () => {
    const { accounts } = setup();
    const key = accounts.generate();
    expect(key.secret).toHaveLength(32);
    expect(accounts.signer(key.secret, key.publicKey).publicKey).toBe(key.publicKey);
    const other = accounts.generate();
    expect(() => accounts.signer(key.secret, other.publicKey)).toThrow(ChainError);
    expect(() => accounts.signer(Buffer.alloc(31), key.publicKey)).toThrow(ChainError);
  });

  it('creates the account from the funder with the float, and reads its balance', async () => {
    const { port, accounts } = setup();
    const key = accounts.generate();
    expect(await accounts.balance(key.publicKey, call())).toBeNull();
    await accounts.create(key.publicKey, 50_000_000n, funder, call());
    expect(await accounts.balance(key.publicKey, call())).toBe(50_000_000n);
    const [tx] = port.sent;
    expect(tx?.source).toBe(funder.publicKey);
    expect(tx?.operations.map((op) => op.type)).toEqual(['createAccount']);
  });

  it('sends nothing to create an account that already exists', async () => {
    const { port, accounts } = setup();
    const key = accounts.generate();
    await accounts.create(key.publicKey, 50_000_000n, funder, call());
    await accounts.create(key.publicKey, 50_000_000n, funder, call());
    expect(port.sent).toHaveLength(1);
  });

  it('tops up with a native payment and never anything else', async () => {
    const { port, accounts } = setup();
    const key = accounts.generate();
    await accounts.create(key.publicKey, 20_000_000n, funder, call());
    await accounts.topUp(key.publicKey, 30_000_000n, funder, call());
    expect(await accounts.balance(key.publicKey, call())).toBe(50_000_000n);
    const pay = port.sent.at(-1)?.operations[0];
    expect(pay?.type).toBe('payment');
    expect(pay?.type === 'payment' ? pay.asset.isNative() : false).toBe(true);
  });

  it('builds again and sends once more when the funder sequence number was taken', async () => {
    const { port, accounts, retries } = setup();
    port.refuseNext = 'txBadSeq';
    const key = accounts.generate();
    await accounts.create(key.publicKey, 50_000_000n, funder, call());
    expect(retries).toEqual(['retry']);
    expect(port.sent).toHaveLength(1);
  });

  it('passes any other refusal on', async () => {
    const { port, accounts } = setup();
    port.refuseNext = 'txInsufficientBalance';
    await expect(
      accounts.topUp(accounts.generate().publicKey, 1n, funder, call()),
    ).rejects.toMatchObject({ code: 'TX_FAILED', reason: 'tx_rejected' });
  });

  it('answers TX_FAILED with the hash when the funding failed on chain', async () => {
    const { port, accounts } = setup();
    port.failNext = true;
    await expect(
      accounts.create(accounts.generate().publicKey, 50_000_000n, funder, call()),
    ).rejects.toMatchObject({ code: 'TX_FAILED', reason: 'channel_funding_failed' });
  });
});
