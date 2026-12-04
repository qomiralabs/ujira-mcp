// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The tree a batch of receipt seals is published as, kept small enough to
// check by hand or in a few lines of any language. A leaf is SHA-256 over the
// byte 0x00 and the 32 bytes of a document hash; a node is SHA-256 over 0x01
// and its two children. The prefixes keep a leaf from ever passing for a node.
// Each level pairs its hashes from the left, and an odd one out moves up as it
// is. A proof lists, from the leaf up, the sibling at each level that has one,
// with the side it is on, so checking it needs nothing else about the tree.

import { createHash } from 'node:crypto';

const HEX32 = /^[0-9a-f]{64}$/;

/** One step of a proof: L or R, the side the sibling is on, then its 64 hex digits. */
export const PROOF_STEP = /^[LR][0-9a-f]{64}$/;

export interface MerkleTree {
  readonly root: string;
  /** Each leaf's proof, in the order the hashes were given. */
  readonly proofs: readonly (readonly string[])[];
}

function bytes32(hex: string, what: string): Buffer {
  if (!HEX32.test(hex)) throw new RangeError(`${what} must be 64 lower case hex digits`);
  return Buffer.from(hex, 'hex');
}

function sha256(...parts: readonly Buffer[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
}

const LEAF = Buffer.from([0]);
const NODE = Buffer.from([1]);

export function leafHash(documentSha256: string): string {
  return sha256(LEAF, bytes32(documentSha256, 'a document hash'));
}

export function nodeHash(left: string, right: string): string {
  return sha256(NODE, bytes32(left, 'a node'), bytes32(right, 'a node'));
}

/** The tree over document hashes, in the order given; at least one. */
export function merkleTree(documentHashes: readonly string[]): MerkleTree {
  if (documentHashes.length === 0) throw new RangeError('a tree needs at least one leaf');
  let level = documentHashes.map(leafHash);
  const proofs = documentHashes.map((): string[] => []);
  // Where each leaf's hash sits in the current level.
  const at = documentHashes.map((_, index) => index);
  while (level.length > 1) {
    const current = level;
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i] ?? '';
      const right = current[i + 1];
      next.push(right === undefined ? left : nodeHash(left, right));
    }
    for (const [leaf, position] of at.entries()) {
      const sibling = position % 2 === 0 ? current[position + 1] : current[position - 1];
      if (sibling !== undefined) proofs[leaf]?.push(`${position % 2 === 0 ? 'R' : 'L'}${sibling}`);
      at[leaf] = Math.floor(position / 2);
    }
    level = next;
  }
  return { root: level[0] ?? '', proofs };
}

/** The root a proof leads to from a document hash, or null when the proof is malformed. */
export function rootFromProof(documentSha256: string, proof: readonly string[]): string | null {
  if (!HEX32.test(documentSha256) || !proof.every((step) => PROOF_STEP.test(step))) return null;
  let hash = leafHash(documentSha256);
  for (const step of proof) {
    const sibling = step.slice(1);
    hash = step.startsWith('L') ? nodeHash(sibling, hash) : nodeHash(hash, sibling);
  }
  return hash;
}
