// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Receipt seals, and the batches that publish them. A seal is written in the
// transaction that issues its receipt and is keyed by that receipt, so writing
// one twice finds the first. Everything here runs under the caller's tenant:
// the policies hide another project's seals and batches, and a new row takes
// its tenant from the transaction, never from the caller.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { RepositoryInputError, bytesHex32, hex32Bytes } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

/** The most seals one batch takes, as the database bounds it. */
export const MAX_SEAL_BATCH = 4096;
/** The most batches one read returns. */
export const MAX_BATCH_PAGE = 100;
/** The most projects one sweep read returns. */
export const MAX_SEAL_TARGETS = 500;
/** The most failed publications the database will count for one batch. */
export const MAX_PUBLISH_ATTEMPTS = 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNER = /^[A-Za-z0-9:._-]{1,128}$/;
const FORMAT = /^[a-z][a-z0-9_.]{0,63}$/;
const NETWORK = /^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$/;
const PROOF_STEP = /^[LR][0-9a-f]{64}$/;
// A tree of 4096 leaves is 12 levels deep.
const MAX_PROOF_STEPS = 12;

/** Where a seal sits in its batch, and its path to the batch root. */
export interface SealPlacement {
  readonly batchId: string;
  readonly leafIndex: number;
  // Each step is L or R, the side the sibling is on, then its 64 hex digits.
  readonly proof: readonly string[];
}

export interface ReceiptSeal {
  readonly receiptId: string;
  // 64 lowercase hex digits, as it was when the receipt was issued.
  readonly documentSha256: string;
  readonly documentFormat: string;
  // Both null when no receipt key was set at issue.
  readonly signer: string | null;
  // The 64 byte signature in base64.
  readonly signature: string | null;
  readonly sealedAt: Date;
  readonly placement: SealPlacement | null;
}

export interface SealPublication {
  readonly network: string;
  readonly txHash: string;
  readonly publishedAt: Date;
}

export interface SealBatch {
  readonly id: string;
  readonly root: string;
  readonly leafCount: number;
  readonly signer: string;
  readonly signature: string;
  readonly publication: SealPublication | null;
  readonly publishAttempts: number;
  readonly createdAt: Date;
}

export interface SealedReceipt {
  readonly seal: ReceiptSeal;
  readonly batch: SealBatch | null;
}

export interface NewReceiptSeal {
  readonly receiptId: string;
  readonly documentSha256: string;
  readonly documentFormat: string;
  readonly signer: string | null;
  readonly signature: string | null;
}

export interface NewSealBatch {
  readonly root: string;
  readonly signer: string;
  readonly signature: string;
  // In leaf order: the first is leaf 0.
  readonly leaves: readonly { readonly receiptId: string; readonly proof: readonly string[] }[];
}

export type PublishOutcome =
  | { readonly published: { readonly network: string; readonly txHash: string } }
  | { readonly failed: true };

/** A project the seal sweep has work in. */
export interface SealTarget {
  readonly principalId: string;
  readonly projectId: string;
}

function checkedId(value: string, field: string): string {
  if (!UUID.test(value)) throw new RepositoryInputError(field);
  return value;
}

function checkedSigner(value: string, field: string): string {
  if (!SIGNER.test(value)) throw new RepositoryInputError(field);
  return value;
}

// Base64 of exactly 64 bytes, in the one spelling Buffer writes back.
function signatureBytes(value: string, field: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== value) {
    throw new RepositoryInputError(field);
  }
  return bytes;
}

function checkedLimit(value: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new RepositoryInputError(field);
  return value;
}

function proofText(proof: readonly string[]): string {
  if (proof.length > MAX_PROOF_STEPS || !proof.every((step) => PROOF_STEP.test(step))) {
    throw new RepositoryInputError('proof');
  }
  return proof.join(',');
}

const sealColumns = [
  'receipt_id',
  'document_sha256',
  'document_format',
  'signer',
  'signature',
  'batch_id',
  'leaf_index',
  'proof',
  'created_at',
] as const;

const batchColumns = [
  'id',
  'root',
  'leaf_count',
  'signer',
  'signature',
  'network',
  'published_tx',
  'published_at',
  'publish_attempts',
  'created_at',
] as const;

function toSeal(row: {
  receipt_id: string;
  document_sha256: Buffer;
  document_format: string;
  signer: string | null;
  signature: Buffer | null;
  batch_id: string | null;
  leaf_index: string | null;
  proof: string | null;
  created_at: Date;
}): ReceiptSeal {
  const placed = row.batch_id !== null && row.leaf_index !== null && row.proof !== null;
  return {
    receiptId: row.receipt_id,
    documentSha256: bytesHex32(row.document_sha256),
    documentFormat: row.document_format,
    signer: row.signer,
    signature: row.signature === null ? null : row.signature.toString('base64'),
    sealedAt: row.created_at,
    placement: placed
      ? {
          batchId: row.batch_id ?? '',
          leafIndex: Number.parseInt(row.leaf_index ?? '', 10),
          proof: row.proof === '' || row.proof === null ? [] : row.proof.split(','),
        }
      : null,
  };
}

function toBatch(row: {
  id: string;
  root: Buffer;
  leaf_count: string;
  signer: string;
  signature: Buffer;
  network: string | null;
  published_tx: Buffer | null;
  published_at: Date | null;
  publish_attempts: string;
  created_at: Date;
}): SealBatch {
  return {
    id: row.id,
    root: bytesHex32(row.root),
    leafCount: Number.parseInt(row.leaf_count, 10),
    signer: row.signer,
    signature: row.signature.toString('base64'),
    publication:
      row.network === null || row.published_tx === null || row.published_at === null
        ? null
        : {
            network: row.network,
            txHash: bytesHex32(row.published_tx),
            publishedAt: row.published_at,
          },
    publishAttempts: Number.parseInt(row.publish_attempts, 10),
    createdAt: row.created_at,
  };
}

async function sealOf(db: Tx, receiptId: string): Promise<ReceiptSeal | undefined> {
  const row = await db
    .selectFrom('ujira.receipt_seals')
    .select(sealColumns)
    .where('receipt_id', '=', receiptId)
    .executeTakeFirst();
  return row === undefined ? undefined : toSeal(row);
}

export const receiptSeals = {
  /**
   * Seals a receipt of this project, or returns the seal it already has. A
   * receipt this project does not have fails its key, 23503.
   */
  seal: async (
    db: Tx,
    seal: NewReceiptSeal,
  ): Promise<{ readonly created: boolean; readonly seal: ReceiptSeal }> => {
    const receiptId = checkedId(seal.receiptId, 'receiptId');
    if (!FORMAT.test(seal.documentFormat)) throw new RepositoryInputError('documentFormat');
    if ((seal.signer === null) !== (seal.signature === null)) {
      throw new RepositoryInputError('signature');
    }
    const row = await db
      .insertInto('ujira.receipt_seals')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        receipt_id: receiptId,
        document_sha256: hex32Bytes(seal.documentSha256, 'documentSha256'),
        document_format: seal.documentFormat,
        signer: seal.signer === null ? null : checkedSigner(seal.signer, 'signer'),
        signature: seal.signature === null ? null : signatureBytes(seal.signature, 'signature'),
      })
      .onConflict((conflict) =>
        conflict.columns(['principal_id', 'project_id', 'receipt_id']).doNothing(),
      )
      .returning(sealColumns)
      .executeTakeFirst();
    if (row !== undefined) return { created: true, seal: toSeal(row) };
    const existing = await sealOf(db, receiptId);
    // The conflict was on a receipt only this tenant can hold.
    if (existing === undefined) throw new Error('a receipt seal conflicted but cannot be read');
    return { created: false, seal: existing };
  },

  /** The receipt's seal with its batch, or undefined when it has none this project can see. */
  forReceipt: async (db: Tx, receiptId: string): Promise<SealedReceipt | undefined> => {
    const seal = await sealOf(db, checkedId(receiptId, 'receiptId'));
    if (seal === undefined) return undefined;
    if (seal.placement === null) return { seal, batch: null };
    const row = await db
      .selectFrom('ujira.receipt_seal_batches')
      .select(batchColumns)
      .where('id', '=', seal.placement.batchId)
      .executeTakeFirst();
    // The composite key holds the batch to the seal's tenant.
    if (row === undefined) throw new Error('a receipt seal names a batch that cannot be read');
    return { seal, batch: toBatch(row) };
  },

  /** Seals in no batch yet, oldest first, at most `limit`. */
  unbatched: async (db: Tx, limit: number): Promise<ReceiptSeal[]> => {
    const rows = await db
      .selectFrom('ujira.receipt_seals')
      .select(sealColumns)
      .where('batch_id', 'is', null)
      .orderBy('created_at')
      .orderBy('receipt_id')
      .limit(checkedLimit(limit, MAX_SEAL_BATCH, 'limit'))
      .execute();
    return rows.map(toSeal);
  },

  /**
   * Writes a batch and places each of its seals, in one statement each, in
   * the caller's transaction. A seal that is already in a batch, or is not
   * this project's, fails the whole batch, so a seal is never in two.
   */
  batch: async (db: Tx, batch: NewSealBatch): Promise<SealBatch> => {
    const { leaves } = batch;
    if (leaves.length < 1 || leaves.length > MAX_SEAL_BATCH) {
      throw new RepositoryInputError('leaves');
    }
    const ids = leaves.map((leaf) => checkedId(leaf.receiptId, 'receiptId'));
    if (new Set(ids).size !== ids.length) throw new RepositoryInputError('leaves');
    const proofs = leaves.map((leaf) => proofText(leaf.proof));
    const row = await db
      .insertInto('ujira.receipt_seal_batches')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        root: hex32Bytes(batch.root, 'root'),
        leaf_count: leaves.length,
        signer: checkedSigner(batch.signer, 'signer'),
        signature: signatureBytes(batch.signature, 'signature'),
      })
      .returning(batchColumns)
      .executeTakeFirstOrThrow();
    const placed = await sql<{ receipt_id: string }>`
      update ujira.receipt_seals as s
         set batch_id = ${row.id}::uuid, leaf_index = l.leaf_index, proof = l.proof
        from unnest(${ids}::uuid[], ${ids.map((_, index) => index)}::bigint[], ${proofs}::text[])
             as l(receipt_id, leaf_index, proof)
       where s.receipt_id = l.receipt_id and s.batch_id is null
      returning s.receipt_id
    `.execute(db);
    if (placed.rows.length !== leaves.length) throw new RepositoryInputError('leaves');
    return toBatch(row);
  },

  /** Batches not yet published that have failed fewer than `maxAttempts` times, oldest first. */
  unpublished: async (
    db: Tx,
    request: { readonly limit: number; readonly maxAttempts: number },
  ): Promise<SealBatch[]> => {
    const maxAttempts = checkedLimit(request.maxAttempts, MAX_PUBLISH_ATTEMPTS, 'maxAttempts');
    const rows = await db
      .selectFrom('ujira.receipt_seal_batches')
      .select(batchColumns)
      .where('published_tx', 'is', null)
      .where('publish_attempts', '<', String(maxAttempts))
      .orderBy('created_at')
      .orderBy('id')
      .limit(checkedLimit(request.limit, MAX_BATCH_PAGE, 'limit'))
      .execute();
    return rows.map(toBatch);
  },

  /**
   * Records that a batch was published, or one more failed attempt. Undefined
   * when this project has no such batch still waiting.
   */
  recordPublication: async (
    db: Tx,
    batchId: string,
    outcome: PublishOutcome,
  ): Promise<SealBatch | undefined> => {
    const id = checkedId(batchId, 'batchId');
    const update = db
      .updateTable('ujira.receipt_seal_batches')
      .where('id', '=', id)
      .where('published_tx', 'is', null);
    const row =
      'published' in outcome
        ? await update
            .set({
              network: checkedNetwork(outcome.published.network),
              published_tx: hex32Bytes(outcome.published.txHash, 'txHash'),
              published_at: sql<Date>`now()`,
            })
            .returning(batchColumns)
            .executeTakeFirst()
        : await update
            .set({ publish_attempts: sql<string>`publish_attempts + 1` })
            .where('publish_attempts', '<', String(MAX_PUBLISH_ATTEMPTS))
            .returning(batchColumns)
            .executeTakeFirst();
    return row === undefined ? undefined : toBatch(row);
  },
};

function checkedNetwork(value: string): string {
  if (!NETWORK.test(value)) throw new RepositoryInputError('network');
  return value;
}

/**
 * The projects the seal sweep has work in, across every tenant, through the
 * one definer function: tenant ids and nothing else. The worker only, in
 * db.unscoped().
 */
export const receiptSealTargets = {
  page: async (
    db: Tx,
    request: { readonly maxAttempts: number; readonly limit: number },
  ): Promise<readonly SealTarget[]> => {
    const maxAttempts = checkedLimit(request.maxAttempts, MAX_PUBLISH_ATTEMPTS, 'maxAttempts');
    const limit = checkedLimit(request.limit, MAX_SEAL_TARGETS, 'limit');
    const { rows } = await sql<{ principal_id: string; project_id: string }>`
      select principal_id, project_id
        from ujira.receipt_seal_targets(${maxAttempts}::integer, ${limit}::integer)
    `.execute(db);
    return rows.map((row) => ({ principalId: row.principal_id, projectId: row.project_id }));
  },
};
