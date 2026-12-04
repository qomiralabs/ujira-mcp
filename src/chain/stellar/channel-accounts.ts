// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Channel accounts on Stellar: ed25519 keys whose raw 32 byte seed is the
// secret the key module seals, funded with XLM for fees from UJIRA's own
// funding account, the fee sponsor. A channel never gets a trustline, so it
// cannot hold USDC and the mandates' asset never passes through it.
//
// The funder's sends use its sequence number, as the sponsor's own restores
// do, so they take turns on its account with everything else that sends from
// it, across instances when the turns have a shared lock.

import {
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';

import { ChainError, withDeadline, type CallOptions, type NetworkId } from '../adapter.js';
import type { ChannelAccounts, GeneratedChannelKey } from '../channels.js';
import { accountTurns, type AccountTurns } from '../turns.js';
import type { TxSigner } from '../types.js';
import { toChainError } from './adapter.js';
import { signerFrom } from './keys.js';
import { isBadSequence, xlmStroops, type StellarNetworkPort, type Submitted } from './network.js';
import { OWN_SEND_INCLUSION_FEE } from './source-send.js';
import { SIGN_WINDOW_SECONDS } from './txbuild.js';

const SEED_BYTES = 32;

const PASSPHRASES: Readonly<Record<NetworkId, string>> = {
  'stellar:testnet': Networks.TESTNET,
  'stellar:pubnet': Networks.PUBLIC,
};

/** Stroops as the decimal XLM string the classic operations take. */
export function stroopsToXlm(stroops: bigint): string {
  if (stroops <= 0n) throw new RangeError('an amount of XLM must be above 0');
  const whole = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, '0');
  return `${whole.toString()}.${fraction}`;
}

export interface StellarChannelAccountsOptions {
  readonly network: NetworkId;
  readonly chain: Pick<StellarNetworkPort, 'account' | 'loadAccount' | 'submit'>;
  /** Turns on the funder's account; share the sponsor's. */
  readonly funderTurns?: AccountTurns;
  /** Told when a funder send found its sequence number used and a second one goes out. */
  readonly onStaleSequence?: () => void;
}

export class StellarChannelAccounts implements ChannelAccounts {
  readonly network: NetworkId;
  private readonly o: StellarChannelAccountsOptions;
  private readonly turns: AccountTurns;

  constructor(options: StellarChannelAccountsOptions) {
    this.o = options;
    this.network = options.network;
    this.turns = options.funderTurns ?? accountTurns();
  }

  generate(): GeneratedChannelKey {
    const keypair = Keypair.random();
    return { publicKey: keypair.publicKey(), secret: Buffer.from(keypair.rawSecretKey()) };
  }

  signer(secret: Buffer, publicKey: string): TxSigner {
    // Neither value is named: one is a secret, the other would point a reader
    // at the row that broke.
    const refused = () =>
      new ChainError('SIGNATURE_INVALID', 'the channel secret is not the key of its account');
    if (secret.length !== SEED_BYTES) throw refused();
    const keypair = Keypair.fromRawEd25519Seed(Buffer.from(secret));
    if (keypair.publicKey() !== publicKey) throw refused();
    return signerFrom(keypair);
  }

  async balance(account: string, o: CallOptions): Promise<bigint | null> {
    return withDeadline(
      o,
      'read the channel balance',
      // The asset only tells the read which trustline to look for; a channel has none.
      () => xlmStroops(this.o.chain, account, { code: 'XLM', issuer: '' }),
      (error) => toChainError(error, 'read the channel balance'),
    );
  }

  async create(account: string, amount: bigint, funder: TxSigner, o: CallOptions): Promise<void> {
    const startingBalance = stroopsToXlm(amount);
    await this.funderSend(
      funder,
      o,
      'create the channel account',
      async () => (await this.balance(account, o)) !== null,
      Operation.createAccount({ destination: account, startingBalance }),
    );
  }

  async topUp(account: string, amount: bigint, funder: TxSigner, o: CallOptions): Promise<void> {
    await this.funderSend(
      funder,
      o,
      'top up the channel account',
      () => Promise.resolve(false),
      Operation.payment({
        destination: account,
        asset: Asset.native(),
        amount: stroopsToXlm(amount),
      }),
    );
  }

  /**
   * One classic operation from the funder, on its turn. `done` is read on the
   * turn, so a create another instance already made sends nothing.
   */
  private async funderSend(
    funder: TxSigner,
    o: CallOptions,
    what: string,
    done: () => Promise<boolean>,
    op: xdr.Operation,
  ): Promise<void> {
    await withDeadline(
      o,
      what,
      () =>
        this.turns.run(
          funder.publicKey,
          async () => {
            if (await done()) return;
            const sent = await this.sendOnce(funder, op).catch(async (error: unknown) => {
              if (!isBadSequence(error)) throw error;
              this.o.onStaleSequence?.();
              return this.sendOnce(funder, op);
            });
            if (sent.status !== 'SUCCESS') {
              throw new ChainError('TX_FAILED', `${what} failed on chain (${sent.hash})`, {
                reason: 'channel_funding_failed',
                txHash: sent.hash,
              });
            }
          },
          o.signal,
        ),
      (error) => toChainError(error, what),
    );
  }

  private async sendOnce(funder: TxSigner, op: xdr.Operation): Promise<Submitted> {
    const tx = new TransactionBuilder(await this.o.chain.loadAccount(funder.publicKey), {
      fee: OWN_SEND_INCLUSION_FEE,
      networkPassphrase: PASSPHRASES[this.network],
    })
      .addOperation(op)
      .setTimeout(SIGN_WINDOW_SECONDS)
      .build();
    funder.sign(tx);
    return this.o.chain.submit(tx);
  }
}
