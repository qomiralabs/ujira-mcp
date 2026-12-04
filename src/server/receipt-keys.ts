// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The receipt key, from the environment. A composition root: it knows the key
// is a Stellar account, and what it hands on does not.
//
// UJIRA_RECEIPT_SIGNER_SECRET or UJIRA_RECEIPT_SIGNER_KEY_FILE names the key
// that signs every receipt seal and batch root. Its account publishes the
// roots, so it needs a little XLM for fees, and nothing else: it holds no
// funds of anyone's. Without it receipts are still sealed with their
// document hash, unsigned, and the seal sweep does not run, so nothing is
// published until a key is set; the first sweep after that batches them all.
//
// UJIRA_RECEIPT_PAST_SIGNERS lists, comma separated, the accounts of keys the
// current one replaced, so seals they signed keep checking out.

import type { MessageSigner, TxSigner } from '../chain/adapter.js';
import { accountPublicKeyHex, documentKeyFromEnv } from '../chain/stellar/keys.js';
import { EngineError } from '../errors.js';
import type { ReceiptKey } from '../receipts/seal.js';

type Env = Readonly<Record<string, string | undefined>>;

export const RECEIPT_SIGNER_PREFIX = 'UJIRA_RECEIPT_SIGNER';
export const RECEIPT_PAST_SIGNERS = 'UJIRA_RECEIPT_PAST_SIGNERS';

export interface ReceiptKeySettings {
  /** Signs seals and batch roots; absent without a receipt key. */
  readonly signer?: MessageSigner;
  /** Sends the transactions that publish batch roots, from the same key. */
  readonly publisher?: TxSigner;
  /** Every key a seal may be signed with, the current one first. */
  readonly known: readonly ReceiptKey[];
}

export function receiptKeysFromEnv(env: Env): ReceiptKeySettings {
  const current = documentKeyFromEnv(env, RECEIPT_SIGNER_PREFIX);
  const past = (env[RECEIPT_PAST_SIGNERS] ?? '')
    .split(',')
    .map((account) => account.trim())
    .filter((account) => account !== '');
  const known: ReceiptKey[] = [];
  if (current !== undefined) {
    known.push({ id: current.message.id, publicKeyHex: current.message.publicKeyHex });
  }
  for (const account of past) {
    const publicKeyHex = accountPublicKeyHex(account);
    if (publicKeyHex === undefined) {
      // The value is a public account, but a typo could be a secret pasted
      // into the wrong variable, so it is never echoed.
      throw new EngineError(
        'config_invalid',
        `${RECEIPT_PAST_SIGNERS} must list Stellar accounts (G...), comma separated`,
      );
    }
    if (!known.some((key) => key.id === account)) known.push({ id: account, publicKeyHex });
  }
  return {
    known,
    ...(current === undefined ? {} : { signer: current.message, publisher: current.tx }),
  };
}
