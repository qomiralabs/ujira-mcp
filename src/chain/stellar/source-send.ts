// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A Soroban transaction of the payer's own, with the payer as its source, so
// it uses the payer's sequence number. Callers take the payer's turn first
// (see ../turns.ts); this is what runs inside it.

import { BASE_FEE, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';

import type { TxSigner } from '../adapter.js';
import { isBadSequence, type StellarNetworkPort, type Submitted } from './network.js';

/** Above the base fee, so a busy network still takes the transaction. */
export const OWN_SEND_INCLUSION_FEE = String(Number(BASE_FEE) * 100);

export interface OwnSend {
  readonly op: xdr.Operation;
  readonly data: xdr.SorobanTransactionData;
  readonly passphrase: string;
  readonly timeoutSeconds: number;
  /** Told when the first send found its sequence number used and a second one goes out. */
  readonly onStaleSequence?: () => void;
}

type SendNetwork = Pick<StellarNetworkPort, 'loadAccount' | 'prepare' | 'submit'>;

async function once(network: SendNetwork, payer: TxSigner, s: OwnSend): Promise<Submitted> {
  const tx = new TransactionBuilder(await network.loadAccount(payer.publicKey), {
    fee: OWN_SEND_INCLUSION_FEE,
    networkPassphrase: s.passphrase,
  })
    .addOperation(s.op)
    .setSorobanData(s.data)
    .setTimeout(s.timeoutSeconds)
    .build();
  const ready = await network.prepare(tx);
  payer.sign(ready);
  return network.submit(ready);
}

/**
 * Builds on the account as the network has it now, prepares, signs and sends.
 * A sender outside the turns, such as an instance still on an older release
 * during a deploy, can take the sequence number between the load and the
 * send. The network refuses that before applying it, so nothing was paid,
 * and one more try on a fresh load gets through. A second refusal is
 * thrown: something else is sending from the account all the time.
 */
export async function sendOwn(
  network: SendNetwork,
  payer: TxSigner,
  s: OwnSend,
): Promise<Submitted> {
  try {
    return await once(network, payer, s);
  } catch (error) {
    if (!isBadSequence(error)) throw error;
    s.onStaleSequence?.();
    return once(network, payer, s);
  }
}
