// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import {
  Account,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChainError } from '../adapter.js';
import { RestoreNeededError, StellarNetwork, TxRejectedError, isBadSequence } from './network.js';

const wasm = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }),
);

function anyTx() {
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(30)
    .build();
}

const network = () =>
  new StellarNetwork({
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    friendbotUrl: 'https://friendbot.invalid',
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('prepare', () => {
  it('names the entries a restore preamble asks for, with the reason it always had', async () => {
    // A simulation from before automatic restore, as the SDK parses it.
    const sim = {
      id: '1',
      latestLedger: 100,
      events: [],
      _parsed: true,
      minResourceFee: '100',
      transactionData: new SorobanDataBuilder(),
      restorePreamble: {
        minResourceFee: '5000',
        transactionData: new SorobanDataBuilder().setReadWrite([wasm]),
      },
    } as unknown as rpc.Api.SimulateTransactionResponse;
    vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValue(sim);

    const error = await network()
      .prepare(anyTx())
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(error).toBeInstanceOf(RestoreNeededError);
    expect(error).toBeInstanceOf(ChainError);
    const refused = error as RestoreNeededError;
    expect([refused.code, refused.reason]).toEqual(['UNAVAILABLE', 'restore_needed']);
    expect(refused.keys.map((k) => k.toXdr('base64'))).toEqual([wasm.toXdr('base64')]);
  });
});

describe('submit', () => {
  const refusal = (result: string) =>
    ({
      status: 'ERROR',
      hash: '00'.repeat(32),
      latestLedger: 100,
      latestLedgerCloseTime: 0,
      errorResult: { result: { type: result } },
    }) as unknown as rpc.Api.SendTransactionResponse;

  async function refusedWith(result: string): Promise<unknown> {
    vi.spyOn(rpc.Server.prototype, 'sendTransaction').mockResolvedValue(refusal(result));
    return network()
      .submit(anyTx())
      .then(
        () => undefined,
        (e: unknown) => e,
      );
  }

  it('names the result of a refused transaction, so a stale sequence can be told apart', async () => {
    const error = await refusedWith('txBadSeq');

    expect(error).toBeInstanceOf(TxRejectedError);
    expect(error).toBeInstanceOf(ChainError);
    const refused = error as TxRejectedError;
    expect([refused.code, refused.reason, refused.result]).toEqual([
      'TX_FAILED',
      'tx_rejected',
      'txBadSeq',
    ]);
    expect(isBadSequence(refused)).toBe(true);
  });

  it('keeps every other refusal apart from a stale sequence', async () => {
    const error = await refusedWith('txInsufficientBalance');

    expect((error as TxRejectedError).result).toBe('txInsufficientBalance');
    expect(isBadSequence(error)).toBe(false);
    expect(isBadSequence(new ChainError('TX_FAILED', 'x', { reason: 'tx_rejected' }))).toBe(false);
  });
});
