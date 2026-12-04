// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Publishing a digest on Stellar and reading it back: the transaction the
// adapter builds, signs and sends, and what it reads out of Horizon's record
// of one. The network is held in memory.

import {
  Account,
  Keypair,
  Networks,
  TransactionBuilder,
  type FeeBumpTransaction,
  type Transaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { RECORDED, horizonFixture as fixture } from '../../../test/fixtures/horizon/recorded.js';
import { callOptions } from '../adapter.js';
import { StellarChainAdapter } from './adapter.js';
import type { SorobanGateway } from './gateway.js';
import { recordFromHorizon, type TransactionRecord } from './history.js';
import { messageSignerFrom, signerFrom } from './keys.js';
import type { StellarNetworkPort, Submitted } from './network.js';

const unused = () => Promise.reject(new Error('not used here'));
const DIGEST = 'ab'.repeat(32);

function adapter(network: Partial<StellarNetworkPort>): StellarChainAdapter {
  return new StellarChainAdapter({
    gateway: {} as SorobanGateway,
    chain: {
      account: unused,
      accountFacts: unused,
      loadAccount: unused,
      prepare: unused,
      submit: unused,
      friendbot: unused,
      latestLedger: unused,
      ...network,
    },
    factory: 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7',
    asset: {
      code: 'USDC',
      issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    },
  });
}

describe('publishDigest', () => {
  it("sends one transaction from the key's own account, the digest as its hash memo", async () => {
    const key = Keypair.random();
    const sent: (Transaction | FeeBumpTransaction)[] = [];
    const chain = adapter({
      loadAccount: (address) => Promise.resolve(new Account(address, '41')),
      submit: (tx): Promise<Submitted> => {
        sent.push(tx);
        return Promise.resolve({ hash: 'c'.repeat(64), status: 'SUCCESS' });
      },
    });
    const answer = await chain.publishDigest(DIGEST, signerFrom(key), callOptions('t'));
    expect(answer).toEqual({ txHash: 'c'.repeat(64) });
    const [tx] = sent;
    if (tx === undefined || !('memo' in tx)) throw new Error('no plain transaction sent');
    const read = TransactionBuilder.fromXdr(tx.toXdr(), Networks.TESTNET) as Transaction;
    expect(read.source).toBe(key.publicKey());
    expect(read.memo.type).toBe('hash');
    expect(Buffer.from(read.memo.value as Buffer).toString('hex')).toBe(DIGEST);
    expect(read.operations).toEqual([
      expect.objectContaining({ type: 'bumpSequence', bumpTo: '0' }),
    ]);
    expect(read.signatures).toHaveLength(1);
  });

  it('fails TX_FAILED with the hash when the network refused it, and checks the digest first', async () => {
    const chain = adapter({
      loadAccount: (address) => Promise.resolve(new Account(address, '1')),
      submit: () => Promise.resolve({ hash: 'd'.repeat(64), status: 'FAILED' }),
    });
    const key = signerFrom(Keypair.random());
    await expect(chain.publishDigest(DIGEST, key, callOptions('t'))).rejects.toMatchObject({
      code: 'TX_FAILED',
      txHash: 'd'.repeat(64),
    });
    await expect(chain.publishDigest('AB'.repeat(32), key, callOptions('t'))).rejects.toThrow(
      RangeError,
    );
  });

  it('is bounded by the call deadline', async () => {
    const chain = adapter({ loadAccount: () => new Promise(() => undefined) });
    await expect(
      chain.publishDigest(DIGEST, signerFrom(Keypair.random()), callOptions('t', 5)),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('digestRecord', () => {
  const recorded = recordFromHorizon(fixture('execute-tx'), fixture('execute-ops'));
  const reading = (record: TransactionRecord | null) =>
    adapter({ transactionRecord: () => Promise.resolve(record) });

  it('reads the digest, the account that sent it, and when its ledger closed', async () => {
    const got = await reading({ ...recorded, memoHash: DIGEST }).digestRecord(
      RECORDED.executeTx,
      callOptions('t'),
    );
    expect(got).toEqual({
      status: 'SUCCESS',
      ledger: 5708807,
      source: 'GD3XRLSLLSHDWCYVIVDKAZ2AQPBFCPV35HJGWGGYKVAWCYJKWWBRVRMK',
      digest: DIGEST,
      at: new Date('2026-11-13T11:01:19Z'),
    });
    expect(
      (await reading(recorded).digestRecord(RECORDED.executeTx, callOptions('t'))).status,
    ).toBe('SUCCESS');
  });

  it('says when a transaction is missing or failed, and refuses a record that does not say who sent it', async () => {
    expect(await reading(null).digestRecord(RECORDED.executeTx, callOptions('t'))).toEqual({
      status: 'NOT_FOUND',
    });
    expect(
      await reading({ ...recorded, successful: false }).digestRecord(
        RECORDED.executeTx,
        callOptions('t'),
      ),
    ).toEqual({ status: 'FAILED', ledger: 5708807 });
    const { source, ...anonymous } = recorded;
    expect(source).toBeDefined();
    await expect(
      reading(anonymous).digestRecord(RECORDED.executeTx, callOptions('t')),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(reading(null).digestRecord('xyz', callOptions('t'))).rejects.toThrow(RangeError);
    await expect(
      adapter({}).digestRecord(RECORDED.executeTx, callOptions('t')),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('a Stellar key as a receipt key', () => {
  it('signs plain Ed25519 any library checks with the raw key of its account', () => {
    const key = Keypair.random();
    const signer = messageSignerFrom(key);
    expect(signer.id).toBe(key.publicKey());
    expect(signer.publicKeyHex).toBe(Buffer.from(key.rawPublicKey()).toString('hex'));
    const message = Buffer.from('ujira.receipt.seal.v1:abc', 'utf8');
    const signature = signer.sign(message);
    expect(signature).toHaveLength(64);
    expect(key.verify(message, Buffer.from(signature))).toBe(true);
  });
});
