// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Receipt seals: how anyone outside UJIRA can check a receipt, a blocked one
// included, without reading our rows. A paid receipt can already be matched
// against its transaction; a payout that never paid has no transaction, so
// what stands behind its receipt is this:
//
// - At issue, the SHA-256 of the receipt's canonical document is signed with
//   the receipt key, an Ed25519 key UJIRA publishes. The signature says which
//   key declared that document, and that the document has not changed since.
// - Seals are then batched per project into a Merkle tree whose root is signed
//   with the same key and published on chain from that key's account. The
//   chain gives the root a time no one can move, so every receipt under it
//   provably existed, exactly as it reads, by then.
//
// None of this says the decision on the payout was right, only who declared
// the receipt and when. Signed messages carry a fixed prefix, so a seal
// signature can never pass for a root signature or anything else the key
// signs.

import { createPublicKey, verify, type KeyObject } from 'node:crypto';

import type { CallOptions, DigestPublisher, MessageSigner } from '../chain/adapter.js';
import type { NewReceiptSeal, NewSealBatch, ReceiptSeal, SealedReceipt } from '../db/index.js';
import { RECEIPT_DOCUMENT_FORMAT, documentSha256 } from './document.js';
import { merkleTree, rootFromProof } from './merkle.js';
import type { ReceiptView } from './model.js';

/** What a seal signature covers: this text, then the document hash in hex. */
export const SEAL_MESSAGE_PREFIX = 'ujira.receipt.seal.v1:';
/** What a batch root signature covers: this text, then the root in hex. */
export const ROOT_MESSAGE_PREFIX = 'ujira.receipt.root.v1:';

/** A receipt key as the world sees it. */
export interface ReceiptKey {
  /** As the adapter names the key; for Stellar, its account. */
  readonly id: string;
  /** The raw 32 byte Ed25519 public key, as 64 lower case hex digits. */
  readonly publicKeyHex: string;
}

export interface ReceiptKeys {
  /** Signs new seals and batch roots; absent when no receipt key is set. */
  readonly signer?: MessageSigner;
  /** Every key a seal may have been signed with, the signer's own included. */
  readonly known: readonly ReceiptKey[];
}

/** A receipt's seal as it is handed out, to be checked with no database at hand. */
export interface SealProof {
  readonly documentSha256: string;
  readonly documentFormat: string;
  readonly sealedAt: string;
  readonly signer: string | null;
  readonly signature: string | null;
  readonly batch: SealProofBatch | null;
}

export interface SealProofBatch {
  readonly id: string;
  readonly root: string;
  readonly leafIndex: number;
  readonly leafCount: number;
  readonly proof: readonly string[];
  readonly signer: string;
  readonly signature: string;
  readonly publication: {
    readonly network: string;
    readonly txHash: string;
    readonly publishedAt: string;
  } | null;
}

export type CheckState = 'ok' | 'failed' | 'absent';

export interface SealCheck {
  /**
   * True when the document is the one that was sealed, a known receipt key
   * stands behind it through its own signature or its batch's, and nothing
   * that was checked failed.
   */
  readonly valid: boolean;
  /** Whether the document hashes to what was sealed. */
  readonly document: 'ok' | 'failed';
  readonly signature: CheckState;
  /** Whether the proof leads from the document hash to the batch root. */
  readonly inclusion: CheckState;
  readonly rootSignature: CheckState;
  /** Read from the chain; unchecked when this check did not read it. */
  readonly publication: CheckState | 'unchecked';
}

const HEX32 = /^[0-9a-f]{64}$/;

export function sealMessage(documentHash: string): Buffer {
  return Buffer.from(`${SEAL_MESSAGE_PREFIX}${documentHash}`, 'utf8');
}

export function rootMessage(root: string): Buffer {
  return Buffer.from(`${ROOT_MESSAGE_PREFIX}${root}`, 'utf8');
}

function signed(signer: MessageSigner, message: Buffer): string {
  return Buffer.from(signer.sign(message)).toString('base64');
}

function publicKey(key: ReceiptKey): KeyObject | null {
  if (!HEX32.test(key.publicKeyHex)) return null;
  try {
    return createPublicKey({
      key: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: Buffer.from(key.publicKeyHex, 'hex').toString('base64url'),
      },
      format: 'jwk',
    });
  } catch {
    return null;
  }
}

/** Whether `signature`, base64, is the key's Ed25519 signature over `message`. */
export function signatureMatches(key: ReceiptKey, message: Buffer, signature: string): boolean {
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length !== 64) return false;
  const object = publicKey(key);
  if (object === null) return false;
  try {
    return verify(null, message, object, bytes);
  } catch {
    return false;
  }
}

/** The seal a receipt gets at issue, signed when a receipt key is set. */
export function sealFor(receipt: ReceiptView, signer: MessageSigner | undefined): NewReceiptSeal {
  const hash = documentSha256(receipt);
  return {
    receiptId: receipt.id,
    documentSha256: hash,
    documentFormat: RECEIPT_DOCUMENT_FORMAT,
    signer: signer?.id ?? null,
    signature: signer === undefined ? null : signed(signer, sealMessage(hash)),
  };
}

/** One batch over the seals given, in their order, with its root signed. */
export function batchFor(seals: readonly ReceiptSeal[], signer: MessageSigner): NewSealBatch {
  const tree = merkleTree(seals.map((seal) => seal.documentSha256));
  return {
    root: tree.root,
    signer: signer.id,
    signature: signed(signer, rootMessage(tree.root)),
    leaves: seals.map((seal, index) => ({
      receiptId: seal.receiptId,
      proof: tree.proofs[index] ?? [],
    })),
  };
}

/** The stored seal as it is handed out. */
export function sealProof(sealed: SealedReceipt): SealProof {
  const { seal, batch } = sealed;
  return {
    documentSha256: seal.documentSha256,
    documentFormat: seal.documentFormat,
    sealedAt: seal.sealedAt.toISOString(),
    signer: seal.signer,
    signature: seal.signature,
    batch:
      batch === null || seal.placement === null
        ? null
        : {
            id: batch.id,
            root: batch.root,
            leafIndex: seal.placement.leafIndex,
            leafCount: batch.leafCount,
            proof: seal.placement.proof,
            signer: batch.signer,
            signature: batch.signature,
            publication:
              batch.publication === null
                ? null
                : {
                    network: batch.publication.network,
                    txHash: batch.publication.txHash,
                    publishedAt: batch.publication.publishedAt.toISOString(),
                  },
          },
  };
}

function signatureCheck(
  keys: readonly ReceiptKey[],
  signer: string | null,
  signature: string | null,
  message: Buffer,
): CheckState {
  if (signer === null || signature === null) return 'absent';
  const key = keys.find((known) => known.id === signer);
  // A key UJIRA never published vouches for nothing, however well it signs.
  if (key === undefined) return 'failed';
  return signatureMatches(key, message, signature) ? 'ok' : 'failed';
}

/**
 * Checks a seal against the hash of the document as it reads now, with no
 * database and no chain: every step a third party would take, apart from
 * looking the publication up, which `publication` carries in when it was.
 */
export function checkSeal(
  documentHash: string,
  proof: SealProof,
  keys: readonly ReceiptKey[],
  publication: CheckState | 'unchecked' = 'unchecked',
): SealCheck {
  const document = proof.documentSha256 === documentHash ? 'ok' : 'failed';
  const signature = signatureCheck(
    keys,
    proof.signer,
    proof.signature,
    sealMessage(proof.documentSha256),
  );
  const { batch } = proof;
  const inclusion: CheckState =
    batch === null
      ? 'absent'
      : rootFromProof(proof.documentSha256, batch.proof) === batch.root
        ? 'ok'
        : 'failed';
  const rootSignature =
    batch === null
      ? 'absent'
      : signatureCheck(keys, batch.signer, batch.signature, rootMessage(batch.root));
  const results = [signature, inclusion, rootSignature, publication];
  const vouched = signature === 'ok' || (inclusion === 'ok' && rootSignature === 'ok');
  return {
    valid: document === 'ok' && vouched && !results.includes('failed'),
    document,
    signature,
    inclusion,
    rootSignature,
    publication,
  };
}

/**
 * Whether the chain holds the batch root where the proof says, sent by a
 * known receipt key. Absent before the batch is published; unchecked for a
 * network the publisher does not serve. Chain failures are thrown, since a
 * check that could not be made says nothing about the receipt.
 */
export async function checkPublication(
  proof: SealProof,
  chain: Pick<DigestPublisher, 'network' | 'digestRecord'>,
  keys: readonly ReceiptKey[],
  o: CallOptions,
): Promise<CheckState | 'unchecked'> {
  const published = proof.batch?.publication ?? null;
  if (proof.batch === null || published === null) return 'absent';
  if (published.network !== chain.network) return 'unchecked';
  const record = await chain.digestRecord(published.txHash, o);
  if (record.status !== 'SUCCESS') return 'failed';
  const byKnownKey = keys.some((key) => key.id === record.source);
  return byKnownKey && record.digest === proof.batch.root ? 'ok' : 'failed';
}
