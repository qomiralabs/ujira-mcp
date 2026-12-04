// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Channel keys, sealed and opened as the project agent keys are: the secret
// is sealed under the key encryption key with the network and the account
// bound in as associated data, so a ciphertext copied onto another channel's
// row does not open there. Plaintext buffers are zeroed as soon as a signer
// is made from them. No function returns a secret, and no error or log line
// carries one.

import type { ChannelAccounts, GeneratedChannelKey } from '../chain/channels.js';
import type { TxSigner } from '../chain/types.js';
import type { NewChannelAccount, SealedChannelAccount } from '../db/index.js';
import type { Sealer } from './sealer.js';

/** Bound into every sealed channel secret, so it opens only on its own row. */
export function channelSecretAssociatedData(network: string, publicKey: string): string {
  return `ujira/channel-key/v1:${network}:${publicKey}`;
}

/** The row for a key just made. The generated secret is zeroed before this returns. */
export function sealChannelKey(
  sealer: Sealer,
  network: string,
  key: GeneratedChannelKey,
): NewChannelAccount {
  try {
    const sealed = sealer.seal(key.secret, channelSecretAssociatedData(network, key.publicKey));
    return {
      network,
      publicKey: key.publicKey,
      ciphertext: sealed.ciphertext,
      nonce: sealed.nonce,
    };
  } finally {
    key.secret.fill(0);
  }
}

/**
 * A signer for a stored channel. Throws SealError when the row was not sealed
 * under this key for this account, and ChainError when the secret is not the
 * account's key.
 */
export function openChannelKey(
  sealer: Sealer,
  accounts: Pick<ChannelAccounts, 'signer'>,
  row: Pick<SealedChannelAccount, 'network' | 'publicKey' | 'ciphertext' | 'nonce'>,
): TxSigner {
  const secret = sealer.open(
    { ciphertext: row.ciphertext, nonce: row.nonce },
    channelSecretAssociatedData(row.network, row.publicKey),
  );
  try {
    return accounts.signer(secret, row.publicKey);
  } finally {
    secret.fill(0);
  }
}

/**
 * The signers of every active channel. A row that does not open is left out
 * and reported by its id, never its contents, so one bad row cannot stop the
 * others from sending.
 */
export function openChannelKeys(
  sealer: Sealer,
  accounts: Pick<ChannelAccounts, 'signer'>,
  rows: readonly SealedChannelAccount[],
  onUnreadable: (id: string, error: unknown) => void,
): TxSigner[] {
  return rows.flatMap((row) => {
    try {
      return [openChannelKey(sealer, accounts, row)];
    } catch (error) {
      onUnreadable(row.id, error);
      return [];
    }
  });
}
