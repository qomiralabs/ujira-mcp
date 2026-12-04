// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Seals as a third party checks them: a paid receipt, a blocked one with no
// transaction at all, and every way a receipt or its proof can be tampered
// with. The key is a fresh Ed25519 key, so nothing here depends on a chain.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { blockedReceipt, paidReceipt, usdc } from '../../test/receipt-fixtures.js';
import { callOptions, type DigestRecord, type MessageSigner } from '../chain/adapter.js';
import type { ReceiptSeal } from '../db/index.js';
import { documentSha256 } from './document.js';
import { leafHash, merkleTree, nodeHash, rootFromProof } from './merkle.js';
import type { ReceiptView } from './model.js';
import {
  batchFor,
  checkPublication,
  checkSeal,
  rootMessage,
  sealFor,
  sealMessage,
  signatureMatches,
  type ReceiptKey,
  type SealProof,
} from './seal.js';

function testSigner(id: string): MessageSigner {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    id,
    publicKeyHex: Buffer.from(jwk.x ?? '', 'base64url').toString('hex'),
    sign: (message) => sign(null, message, privateKey),
  };
}

const SIGNER = testSigner('GRECEIPTKEY');
const KEYS: readonly ReceiptKey[] = [{ id: SIGNER.id, publicKeyHex: SIGNER.publicKeyHex }];
const STRANGER = testSigner('GSTRANGER');

const hex = (byte: number): string => byte.toString(16).padStart(2, '0').repeat(32);

// Null seals with no receipt key, as a receipt issued before one was set.
function stored(receipt: ReceiptView, signer: MessageSigner | null = SIGNER): ReceiptSeal {
  const seal = sealFor(receipt, signer ?? undefined);
  return { ...seal, sealedAt: receipt.issuedAt, placement: null };
}

// What a receipt's seal looks like once its batch is written, as the
// service hands it out.
function proofFor(receipts: readonly ReceiptView[], at: number, signer = SIGNER): SealProof {
  const seals = receipts.map((receipt) => stored(receipt, signer));
  const batch = batchFor(seals, signer);
  const seal = seals[at];
  const leaf = batch.leaves[at];
  if (seal === undefined || leaf === undefined) throw new Error('no such leaf');
  return {
    documentSha256: seal.documentSha256,
    documentFormat: seal.documentFormat,
    sealedAt: seal.sealedAt.toISOString(),
    signer: seal.signer,
    signature: seal.signature,
    batch: {
      id: '6f1d2c3b-4a59-4e68-8f70-9a8b7c6d5e4f',
      root: batch.root,
      leafIndex: at,
      leafCount: receipts.length,
      proof: leaf.proof,
      signer: batch.signer,
      signature: batch.signature,
      publication: {
        network: 'stellar:testnet',
        txHash: hex(0xab),
        publishedAt: '2026-11-25T13:00:00.000Z',
      },
    },
  };
}

function unbatched(receipt: ReceiptView, signer?: MessageSigner): SealProof {
  const seal = sealFor(receipt, signer);
  return {
    documentSha256: seal.documentSha256,
    documentFormat: seal.documentFormat,
    sealedAt: receipt.issuedAt.toISOString(),
    signer: seal.signer,
    signature: seal.signature,
    batch: null,
  };
}

const BATCH = [paidReceipt(), blockedReceipt(), paidReceipt({ id: hexId(3) })];

function hexId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

describe('the merkle tree', () => {
  it('hashes leaves and nodes with their own prefixes', () => {
    const a = hex(1);
    expect(leafHash(a)).toBe(
      createHash('sha256')
        .update(Buffer.from([0]))
        .update(Buffer.from(a, 'hex'))
        .digest('hex'),
    );
    expect(nodeHash(a, hex(2))).toBe(
      createHash('sha256')
        .update(Buffer.from([1]))
        .update(Buffer.from(a, 'hex'))
        .update(Buffer.from(hex(2), 'hex'))
        .digest('hex'),
    );
  });

  it('leads every leaf to the root, for any size, an odd one out included', () => {
    for (const size of [1, 2, 3, 4, 5, 7, 8, 9, 33]) {
      const leaves = Array.from({ length: size }, (_, i) => hex(i + 1));
      const tree = merkleTree(leaves);
      leaves.forEach((leaf, i) => {
        expect(rootFromProof(leaf, tree.proofs[i] ?? [])).toBe(tree.root);
      });
      expect(Math.max(...tree.proofs.map((p) => p.length))).toBe(Math.ceil(Math.log2(size)));
    }
  });

  it('is the leaf hash alone for one leaf, and the two leaves joined for two', () => {
    expect(merkleTree([hex(1)])).toEqual({ root: leafHash(hex(1)), proofs: [[]] });
    const two = merkleTree([hex(1), hex(2)]);
    expect(two.root).toBe(nodeHash(leafHash(hex(1)), leafHash(hex(2))));
    expect(two.proofs).toEqual([[`R${leafHash(hex(2))}`], [`L${leafHash(hex(1))}`]]);
  });

  it('leads nowhere from a leaf that is not in it, or a malformed proof', () => {
    const tree = merkleTree([hex(1), hex(2), hex(3)]);
    expect(rootFromProof(hex(9), tree.proofs[0] ?? [])).not.toBe(tree.root);
    expect(rootFromProof(hex(1), ['X'.repeat(65)])).toBeNull();
    expect(rootFromProof('not hex', [])).toBeNull();
    expect(() => merkleTree([])).toThrow(RangeError);
    expect(() => leafHash('ABC')).toThrow(RangeError);
  });
});

describe('a sealed receipt', () => {
  it('checks out for a paid receipt, signed alone and in its batch', () => {
    const receipt = paidReceipt();
    expect(checkSeal(documentSha256(receipt), unbatched(receipt, SIGNER), KEYS)).toEqual({
      valid: true,
      document: 'ok',
      signature: 'ok',
      inclusion: 'absent',
      rootSignature: 'absent',
      publication: 'unchecked',
    });
    expect(checkSeal(documentSha256(receipt), proofFor(BATCH, 0), KEYS, 'ok')).toEqual({
      valid: true,
      document: 'ok',
      signature: 'ok',
      inclusion: 'ok',
      rootSignature: 'ok',
      publication: 'ok',
    });
  });

  it('checks out for a blocked receipt, which names no transaction', () => {
    const receipt = blockedReceipt();
    expect(receipt.txHash).toBeNull();
    const check = checkSeal(documentSha256(receipt), proofFor(BATCH, 1), KEYS, 'ok');
    expect(check).toMatchObject({ valid: true, document: 'ok', inclusion: 'ok' });
  });

  it('stands on its batch when it was sealed before a receipt key was set', () => {
    const receipt = blockedReceipt();
    const seals = [stored(receipt, null)];
    expect(seals[0]?.signature).toBeNull();
    const batch = batchFor(seals, SIGNER);
    const proof: SealProof = {
      ...unbatched(receipt),
      batch: {
        id: hexId(1),
        root: batch.root,
        leafIndex: 0,
        leafCount: 1,
        proof: [],
        signer: batch.signer,
        signature: batch.signature,
        publication: null,
      },
    };
    expect(checkSeal(documentSha256(receipt), proof, KEYS)).toMatchObject({
      valid: true,
      signature: 'absent',
      inclusion: 'ok',
      rootSignature: 'ok',
    });
    // With neither its own signature nor a batch, nothing vouches for it.
    expect(checkSeal(documentSha256(receipt), unbatched(receipt), KEYS)).toMatchObject({
      valid: false,
      document: 'ok',
      signature: 'absent',
    });
  });

  it('signs the document hash and the root under different prefixes', () => {
    const proof = proofFor(BATCH, 0);
    const root = proof.batch?.root ?? '';
    expect(
      signatureMatches(
        KEYS[0] as ReceiptKey,
        sealMessage(proof.documentSha256),
        proof.signature ?? '',
      ),
    ).toBe(true);
    // The seal signature does not pass for a root signature over the same hex.
    expect(
      signatureMatches(
        KEYS[0] as ReceiptKey,
        rootMessage(proof.documentSha256),
        proof.signature ?? '',
      ),
    ).toBe(false);
    expect(
      signatureMatches(KEYS[0] as ReceiptKey, rootMessage(root), proof.batch?.signature ?? ''),
    ).toBe(true);
  });
});

describe('a tampered receipt', () => {
  const proof = proofFor(BATCH, 1);

  it('fails the document when an amount, the refusing rule or the outcome changed', () => {
    for (const changed of [
      paidReceipt({ ...blockedReceipt(), amount: usdc(1n) }),
      paidReceipt({ ...blockedReceipt(), blockedBy: 'DAILY_CAP_EXCEEDED' }),
      paidReceipt({ ...blockedReceipt(), outcome: 'paid' }),
      paidReceipt({ ...blockedReceipt(), legs: [] }),
    ]) {
      expect(checkSeal(documentSha256(changed), proof, KEYS)).toMatchObject({
        valid: false,
        document: 'failed',
      });
    }
  });

  it('fails a seal re-pointed at another document hash', () => {
    const other = documentSha256(paidReceipt());
    const moved = { ...proof, documentSha256: other };
    const check = checkSeal(other, moved, KEYS);
    expect(check).toMatchObject({ valid: false, signature: 'failed', inclusion: 'failed' });
  });

  it('fails a signature with a byte flipped, or one by a key UJIRA never published', () => {
    const bytes = Buffer.from(proof.signature ?? '', 'base64');
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const flipped = { ...proof, signature: bytes.toString('base64') };
    const hash = documentSha256(blockedReceipt());
    expect(checkSeal(hash, flipped, KEYS)).toMatchObject({ valid: false, signature: 'failed' });
    expect(checkSeal(hash, { ...proof, signature: 'short' }, KEYS)).toMatchObject({
      signature: 'failed',
    });
    const forged = proofFor(BATCH, 1, STRANGER);
    expect(checkSeal(hash, forged, KEYS)).toMatchObject({
      valid: false,
      signature: 'failed',
      rootSignature: 'failed',
    });
    // The same key is fine once it is one of the known keys.
    const known = [...KEYS, { id: STRANGER.id, publicKeyHex: STRANGER.publicKeyHex }];
    expect(checkSeal(hash, forged, known).valid).toBe(true);
    // A known name with a key that does not match is no better.
    const lying = [{ id: STRANGER.id, publicKeyHex: SIGNER.publicKeyHex }];
    expect(checkSeal(hash, forged, lying).valid).toBe(false);
    expect(checkSeal(hash, forged, [{ id: STRANGER.id, publicKeyHex: 'zz' }]).valid).toBe(false);
  });

  it('fails a proof or a root that was changed', () => {
    const hash = documentSha256(blockedReceipt());
    const batch = proof.batch;
    if (batch === null) throw new Error('no batch');
    const step = batch.proof[0] ?? '';
    const swapped = `${step.startsWith('L') ? 'R' : 'L'}${step.slice(1)}`;
    expect(
      checkSeal(
        hash,
        { ...proof, batch: { ...batch, proof: [swapped, ...batch.proof.slice(1)] } },
        KEYS,
      ),
    ).toMatchObject({ valid: false, inclusion: 'failed' });
    expect(checkSeal(hash, { ...proof, batch: { ...batch, root: hex(7) } }, KEYS)).toMatchObject({
      valid: false,
      inclusion: 'failed',
      rootSignature: 'failed',
    });
  });

  it('fails when the chain shows something else for the publication', () => {
    const hash = documentSha256(blockedReceipt());
    expect(checkSeal(hash, proof, KEYS, 'failed')).toMatchObject({ valid: false });
  });
});

describe('the publication on chain', () => {
  const proof = proofFor(BATCH, 1);
  const root = proof.batch?.root ?? '';
  const o = callOptions('test');
  const chain = (record: DigestRecord) => ({
    network: 'stellar:testnet' as const,
    digestRecord: () => Promise.resolve(record),
  });
  const landed = (over: Partial<Extract<DigestRecord, { status: 'SUCCESS' }>> = {}) =>
    chain({
      status: 'SUCCESS',
      ledger: 100,
      source: SIGNER.id,
      digest: root,
      at: new Date('2026-11-25T13:00:00Z'),
      ...over,
    });

  it('matches the root sent by a known receipt key', async () => {
    expect(await checkPublication(proof, landed(), KEYS, o)).toBe('ok');
  });

  it('fails another root, another sender, or a transaction that is missing or failed', async () => {
    expect(await checkPublication(proof, landed({ digest: hex(5) }), KEYS, o)).toBe('failed');
    expect(await checkPublication(proof, landed({ digest: null }), KEYS, o)).toBe('failed');
    expect(await checkPublication(proof, landed({ source: STRANGER.id }), KEYS, o)).toBe('failed');
    expect(await checkPublication(proof, chain({ status: 'NOT_FOUND' }), KEYS, o)).toBe('failed');
    expect(await checkPublication(proof, chain({ status: 'FAILED', ledger: 9 }), KEYS, o)).toBe(
      'failed',
    );
  });

  it('is absent before the batch is published, and unchecked on a network it does not serve', async () => {
    const batch = proof.batch;
    if (batch === null) throw new Error('no batch');
    expect(
      await checkPublication(
        { ...proof, batch: { ...batch, publication: null } },
        landed(),
        KEYS,
        o,
      ),
    ).toBe('absent');
    expect(await checkPublication({ ...proof, batch: null }, landed(), KEYS, o)).toBe('absent');
    const elsewhere = {
      ...batch,
      publication: {
        ...(batch.publication ?? { txHash: '', publishedAt: '' }),
        network: 'stellar:pubnet',
      },
    };
    expect(await checkPublication({ ...proof, batch: elsewhere }, landed(), KEYS, o)).toBe(
      'unchecked',
    );
  });
});
