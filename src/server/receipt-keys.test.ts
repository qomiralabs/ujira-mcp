// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { paidReceipt } from '../../test/receipt-fixtures.js';
import { randomKeypair } from '../chain/stellar/keys.js';
import { EngineError } from '../errors.js';
import { documentSha256 } from '../receipts/document.js';
import { checkSeal, sealFor, sealMessage, signatureMatches } from '../receipts/seal.js';
import { receiptKeysFromEnv } from './receipt-keys.js';

describe('receiptKeysFromEnv', () => {
  it('has no signer and knows no key when nothing is set', () => {
    expect(receiptKeysFromEnv({})).toEqual({ known: [] });
  });

  it('reads the key, which seals receipts any Ed25519 library can check', () => {
    const key = randomKeypair();
    const settings = receiptKeysFromEnv({ UJIRA_RECEIPT_SIGNER_SECRET: key.secret() });
    expect(settings.publisher?.publicKey).toBe(key.publicKey());
    expect(settings.known).toEqual([
      { id: key.publicKey(), publicKeyHex: Buffer.from(key.rawPublicKey()).toString('hex') },
    ]);
    const receipt = paidReceipt();
    const seal = sealFor(receipt, settings.signer);
    expect(seal.signer).toBe(key.publicKey());
    const [known] = settings.known;
    if (known === undefined || seal.signature === null) throw new Error('not signed');
    expect(signatureMatches(known, sealMessage(seal.documentSha256), seal.signature)).toBe(true);
    const proof = {
      documentSha256: seal.documentSha256,
      documentFormat: seal.documentFormat,
      sealedAt: receipt.issuedAt.toISOString(),
      signer: seal.signer,
      signature: seal.signature,
      batch: null,
    };
    expect(checkSeal(documentSha256(receipt), proof, settings.known).valid).toBe(true);
  });

  it('knows the keys it replaced, after the current one and only once each', () => {
    const current = randomKeypair();
    const old = randomKeypair();
    const settings = receiptKeysFromEnv({
      UJIRA_RECEIPT_SIGNER_SECRET: current.secret(),
      UJIRA_RECEIPT_PAST_SIGNERS: ` ${old.publicKey()}, ${current.publicKey()},`,
    });
    expect(settings.known.map((key) => key.id)).toEqual([current.publicKey(), old.publicKey()]);
    // Past keys alone still check old seals, with nothing to sign new ones.
    const pastOnly = receiptKeysFromEnv({ UJIRA_RECEIPT_PAST_SIGNERS: old.publicKey() });
    expect(pastOnly.signer).toBeUndefined();
    expect(pastOnly.known).toHaveLength(1);
  });

  it('refuses a past signer that is not an account, without echoing it', () => {
    const secret = randomKeypair().secret();
    expect(() => receiptKeysFromEnv({ UJIRA_RECEIPT_PAST_SIGNERS: secret })).toThrow(EngineError);
    try {
      receiptKeysFromEnv({ UJIRA_RECEIPT_PAST_SIGNERS: secret });
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
    expect(() =>
      receiptKeysFromEnv({
        UJIRA_RECEIPT_SIGNER_SECRET: secret,
        UJIRA_RECEIPT_SIGNER_KEY_FILE: '/nowhere',
      }),
    ).toThrow('not both');
  });
});
