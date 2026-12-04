// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Reading, exporting and verifying receipts for one tenant. Every database
// read is one transaction under the caller's project, so another project's
// receipt reads as not found. The export streams a page at a time, each its
// own short transaction, so a large export holds neither a connection nor
// the whole file in memory.
//
// A receipt's proof, its document and its seal, is what the project hands to
// anyone who has to check the receipt without access to UJIRA. The check of
// such a proof reads no database at all: only the known receipt keys and the
// chain, so it answers the same for anyone who asks.

import {
  callOptions,
  DEFAULT_CALL_TIMEOUT_MS,
  type CallOptions,
  type ChainAdapter,
  type DigestPublisher,
} from '../chain/adapter.js';
import {
  receipts,
  receiptSeals,
  type Database,
  type Page,
  type ProjectContext,
  type ReceiptDetail,
  type ReceiptFilter,
  type SealedReceipt,
} from '../db/index.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { documentSha256, receiptDocument, type ReceiptDocument } from './document.js';
import { ReceiptNotFoundError } from './errors.js';
import { csvHeader, csvRow } from './export.js';
import { receiptFromDetail, type ReceiptView } from './model.js';
import {
  checkPublication,
  checkSeal,
  sealProof,
  type ReceiptKey,
  type SealCheck,
  type SealProof,
} from './seal.js';
import { verifyReceipt, type Verification } from './verify.js';

/** The largest page the repository reads at once. */
export const RECEIPT_PAGE_MAX = 100;

export interface ReceiptQuery extends ReceiptFilter {
  readonly limit: number;
  // The key of the last receipt of the previous page.
  readonly after?: string;
}

/** The chain check, and the seal check beside it; seal is null for a receipt never sealed. */
export interface ReceiptVerification extends Verification {
  readonly seal: SealCheck | null;
}

/** What a third party needs to check a receipt: the document as hashed, and its seal. */
export interface ReceiptProof {
  readonly document: ReceiptDocument;
  readonly seal: SealProof | null;
}

export interface ReceiptService {
  /** Newest first, as the repository's rows with their payouts beside them. */
  details(context: ProjectContext, query: ReceiptQuery): Promise<Page<ReceiptDetail>>;
  list(context: ProjectContext, query: ReceiptQuery): Promise<Page<ReceiptView>>;
  /** Throws ReceiptNotFoundError for a receipt this project does not have. */
  get(context: ProjectContext, id: string): Promise<ReceiptView>;
  /** The CSV file in chunks: the header, then one chunk per page of rows. */
  exportCsv(context: ProjectContext, filter: ReceiptFilter): AsyncIterable<string>;
  verify(context: ProjectContext, id: string, requestId: string): Promise<ReceiptVerification>;
  proof(context: ProjectContext, id: string): Promise<ReceiptProof>;
  /** Checks a proof anyone handed in, against the known keys and the chain. */
  check(document: ReceiptDocument, seal: SealProof, requestId: string): Promise<SealCheck>;
  /** The receipt keys a seal may be signed with, the current one first. */
  readonly keys: readonly ReceiptKey[];
}

export interface ReceiptServiceOptions {
  readonly db: Database;
  readonly chain: Pick<ChainAdapter, 'network' | 'transfers'>;
  /** Reads published batch roots back; without it a publication is left unchecked. */
  readonly digests?: Pick<DigestPublisher, 'network' | 'digestRecord'>;
  /** The keys a seal may be signed with; none means no seal can check out. */
  readonly keys?: readonly ReceiptKey[];
  readonly chainTimeoutMs?: number;
}

export function createReceiptService(o: ReceiptServiceOptions): ReceiptService {
  const keys = o.keys ?? [];

  const details = (context: ProjectContext, query: ReceiptQuery): Promise<Page<ReceiptDetail>> =>
    o.db.tenant(context).transaction(async (tx) => {
      const { limit, after, ...filter } = query;
      const page = await receipts.list(
        tx,
        { limit, ...(after === undefined ? {} : { after }) },
        filter,
      );
      return { items: await receipts.details(tx, page.items), next: page.next };
    });

  const read = (
    context: ProjectContext,
    id: string,
  ): Promise<{ receipt: ReceiptView; sealed: SealedReceipt | undefined }> =>
    o.db.tenant(context).transaction(async (tx) => {
      const receipt = await receipts.get(tx, id);
      if (receipt === undefined) throw new ReceiptNotFoundError();
      const [detail] = await receipts.details(tx, [receipt]);
      if (detail === undefined) throw new ReceiptNotFoundError();
      return {
        receipt: receiptFromDetail(detail),
        sealed: await receiptSeals.forReceipt(tx, receipt.id),
      };
    });

  const get = async (context: ProjectContext, id: string): Promise<ReceiptView> =>
    (await read(context, id)).receipt;

  const options = (requestId: string): CallOptions =>
    callOptions(requestId, o.chainTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);

  const sealCheck = async (hash: string, seal: SealProof, call: CallOptions) => {
    const publication =
      o.digests === undefined ? 'unchecked' : await checkPublication(seal, o.digests, keys, call);
    return checkSeal(hash, seal, keys, publication);
  };

  return {
    details,

    list: async (context, query) => {
      const page = await details(context, query);
      return { items: page.items.map(receiptFromDetail), next: page.next };
    },

    get,

    exportCsv: (context, filter) => ({
      async *[Symbol.asyncIterator]() {
        yield csvHeader();
        let after: string | undefined;
        for (;;) {
          const page = await details(context, {
            ...filter,
            limit: RECEIPT_PAGE_MAX,
            ...(after === undefined ? {} : { after }),
          });
          if (page.items.length > 0) {
            yield page.items.map((detail) => csvRow(receiptFromDetail(detail))).join('');
          }
          if (page.next === null) return;
          after = page.next;
        }
      },
    }),

    verify: async (context, id, requestId) => {
      const { receipt, sealed } = await read(context, id);
      const call = options(requestId);
      const onChain = await verifyReceipt(receipt, o.chain, call);
      const seal =
        sealed === undefined
          ? null
          : await sealCheck(documentSha256(receipt), sealProof(sealed), call);
      return { ...onChain, seal };
    },

    proof: async (context, id) => {
      const { receipt, sealed } = await read(context, id);
      return {
        document: receiptDocument(receipt),
        seal: sealed === undefined ? null : sealProof(sealed),
      };
    },

    check: async (document, seal, requestId) =>
      sealCheck(sha256Hex(canonicalJson(document)), seal, options(requestId)),

    keys,
  };
}
