// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// GET /v1/receipts, /v1/receipts/export.csv, /v1/receipts/{id},
// /v1/receipts/{id}/verify and /v1/receipts/{id}/proof, with an API key
// holding payouts:read or a session. The tenant the credential resolves to is
// the only one anything here reads, so another project's receipt is not found.
//
// Two routes are open to anyone, since they read no tenant row: the receipt
// keys, and POST /v1/receipts/check, which checks a proof a project handed
// out against those keys and the chain. Every /v1 request passes the rate
// limit first, and one with no key spends its address's budget.
//
// Lists are newest issued first. The filters are the payout list's: status
// as a comma list of final statuses, mandate, recipient, and createdFrom
// (inclusive) to createdTo (exclusive), both read as when the receipt was
// issued.

import { z } from 'zod';

import { ChainError } from '../../chain/adapter.js';
import {
  DatabaseUnavailableError,
  PageRequestError,
  type ProjectContext,
  type ReceiptFilter,
} from '../../db/index.js';
import { RECEIPT_DOCUMENT_FORMAT } from '../../receipts/document.js';
import { ReceiptError } from '../../receipts/errors.js';
import { RECEIPT_PAGE_MAX, type ReceiptService } from '../../receipts/service.js';
import { VERIFY_FIELDS } from '../../receipts/verify.js';
import { receiptWire } from '../../receipts/views.js';
import { TERMINAL_STATUSES, type PayoutStatus } from '../../payouts/status.js';
import type { Authenticate } from '../authenticate.js';
import type { V1Context } from '../context.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { ApiError } from '../errors.js';
import { defineRoute, defineTextRoute, type Route } from '../route.js';

export interface ReceiptRouteOptions {
  readonly service: ReceiptService;
  readonly authenticate: Authenticate;
}

export const DEFAULT_RECEIPT_PAGE = 50;
// The console asks for 200 at a time; a page holds at most what the
// repository reads at once, and nextCursor carries on from there.
export const MAX_RECEIPT_LIMIT = 200;

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_STATUSES);

const statusList = z
  .string()
  .max(200)
  .transform((raw, ctx): PayoutStatus[] => {
    const parts = [...new Set(raw.split(',').map((part) => part.trim()))];
    if (parts.length === 0 || parts.some((part) => !TERMINAL.has(part))) {
      ctx.addIssue({ code: 'custom', message: 'a comma list of final payout statuses' });
      return z.NEVER;
    }
    return parts as PayoutStatus[];
  });

const instant = z.iso.datetime({ offset: true }).transform((text) => new Date(text));

const filterShape = {
  status: statusList.optional(),
  mandateId: z.uuid().optional(),
  recipientId: z.uuid().optional(),
  createdFrom: instant.optional(),
  createdTo: instant.optional(),
};

const exportQuery = z.object(filterShape).strict();

const listQuery = z
  .object({
    ...filterShape,
    cursor: z.string().min(1).max(512).optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/)
      .transform((text) => Number.parseInt(text, 10))
      .refine((value) => value <= MAX_RECEIPT_LIMIT, { message: 'at most 200' })
      .optional(),
  })
  .strict();

const idParams = z.object({ id: z.uuid() }).strict();
const cursorSchema = z.object({ after: z.string().min(1).max(256) }).strict();

const amountOut = z
  .object({ amount: z.string(), asset: z.string(), network: z.string(), scale: z.int() })
  .strict();

export const receiptSchema = z
  .object({
    id: z.uuid(),
    payoutId: z.uuid(),
    mandate: z.object({ id: z.uuid(), contractId: z.string() }).strict(),
    recipient: z.object({ id: z.uuid(), label: z.string(), ref: z.string().nullable() }).strict(),
    taskId: z.string(),
    network: z.string(),
    amount: amountOut,
    // The take rate, its own line: paid to the fee address with the legs.
    fee: amountOut,
    // The amount and the fee when paid; zero for a payout that was not paid.
    charged: amountOut,
    // How the fee was worked out; null for a payout with no fee terms.
    feeTerms: z
      .object({ termsVersion: z.int(), rateBps: z.int(), bound: z.string() })
      .strict()
      .nullable(),
    // The payout's final status.
    outcome: z.string(),
    blockedBy: z.string().nullable(),
    // Both null unless the payout was paid.
    txHash: z.string().nullable(),
    ref: z.string().nullable(),
    requestTxHash: z.string().nullable(),
    issuedAt: z.iso.datetime(),
    settledAt: z.iso.datetime().nullable(),
    legs: z.array(
      z
        .object({
          index: z.int(),
          // Masked.
          destination: z.string(),
          amount: amountOut,
          txHash: z.string().nullable(),
        })
        .strict(),
    ),
    // SHA-256 over the receipt's canonical document.
    documentSha256: z.string(),
  })
  .strict();

const checkState = z.enum(['ok', 'failed', 'absent']);

export const sealCheckSchema = z
  .object({
    // The document is the one sealed, a known receipt key stands behind it,
    // and nothing checked failed.
    valid: z.boolean(),
    document: z.enum(['ok', 'failed']),
    signature: checkState,
    inclusion: checkState,
    rootSignature: checkState,
    publication: z.enum(['ok', 'failed', 'absent', 'unchecked']),
  })
  .strict();

const verificationSchema = z
  .object({
    matched: z.boolean(),
    field: z.enum(VERIFY_FIELDS).nullable(),
    txHash: z.string().nullable(),
    // Null for a receipt issued before receipts were sealed.
    seal: sealCheckSchema.nullable(),
  })
  .strict();

// The document a receipt hash covers, field for field. Bounded so a check
// anyone may ask for cannot be handed something huge to hash.
const text = (max: number) => z.string().max(max);
const amountDocument = z
  .object({
    amount: z.string().regex(/^-?[0-9]{1,40}$/),
    asset: text(16),
    network: text(65),
    scale: z.int().min(0).max(18),
  })
  .strict();

export const receiptDocumentSchema = z
  .object({
    format: z.literal(RECEIPT_DOCUMENT_FORMAT),
    id: text(64),
    payoutId: text(64),
    principalId: text(64),
    projectId: text(64),
    mandate: z.object({ id: text(64), contractId: text(128) }).strict(),
    recipient: z.object({ id: text(64), ref: text(128).nullable() }).strict(),
    taskId: text(1024),
    network: text(65),
    amount: amountDocument,
    fee: amountDocument,
    outcome: text(32),
    blockedBy: text(64).nullable(),
    txHash: text(128).nullable(),
    ref: text(512).nullable(),
    requestTxHash: text(128).nullable(),
    issuedAt: text(40),
    settledAt: text(40).nullable(),
    legs: z
      .array(
        z
          .object({
            index: z.int().min(0).max(1000),
            destination: text(128),
            amount: amountDocument,
            txHash: text(128).nullable(),
          })
          .strict(),
      )
      .max(16)
      .readonly(),
  })
  .strict();

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const keyId = z.string().regex(/^[A-Za-z0-9:._-]{1,128}$/);
// 64 bytes in base64.
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);

export const sealProofSchema = z
  .object({
    documentSha256: hex64,
    documentFormat: text(64),
    sealedAt: z.iso.datetime(),
    // Both null for a receipt sealed before a receipt key was set; its batch
    // root is signed all the same.
    signer: keyId.nullable(),
    signature: signature.nullable(),
    // Null until the hourly sweep puts the seal in a batch.
    batch: z
      .object({
        id: z.uuid(),
        root: hex64,
        leafIndex: z.int().min(0).max(4095),
        leafCount: z.int().min(1).max(4096),
        // From the leaf up: L or R, the side the sibling is on, then its hex.
        proof: z
          .array(z.string().regex(/^[LR][0-9a-f]{64}$/))
          .max(12)
          .readonly(),
        signer: keyId,
        signature,
        // Null until the root is on chain.
        publication: z
          .object({ network: text(65), txHash: hex64, publishedAt: z.iso.datetime() })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const proofSchema = z
  .object({ document: receiptDocumentSchema, seal: sealProofSchema.nullable() })
  .strict();

const keysSchema = z
  .object({
    items: z.array(
      z
        .object({
          // As the chain names the key: for Stellar, the account that publishes.
          id: z.string(),
          // The raw Ed25519 public key.
          publicKeyHex: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

function filterOf(query: z.output<typeof exportQuery>): ReceiptFilter {
  return {
    ...(query.status === undefined ? {} : { statuses: query.status }),
    ...(query.mandateId === undefined ? {} : { mandateId: query.mandateId.toLowerCase() }),
    ...(query.recipientId === undefined ? {} : { recipientId: query.recipientId.toLowerCase() }),
    ...(query.createdFrom === undefined ? {} : { issuedFrom: query.createdFrom }),
    ...(query.createdTo === undefined ? {} : { issuedTo: query.createdTo }),
  };
}

// Refusals as the one error envelope. Messages are fixed here, so nothing a
// row or the chain said is echoed back.
export function receiptApiError(error: unknown): unknown {
  if (error instanceof DatabaseUnavailableError) {
    return new ApiError('DB_UNAVAILABLE', 'The database is unavailable; try again shortly', {
      headers: { 'retry-after': '5' },
      cause: error,
    });
  }
  if (error instanceof PageRequestError) {
    return new ApiError('INVALID_REQUEST', 'The cursor is not one this API issued', {
      details: [{ path: 'query.cursor', issue: 'invalid' }],
      cause: error,
    });
  }
  if (error instanceof ChainError) {
    return new ApiError('CHAIN_UNAVAILABLE', 'The chain did not answer in time; try again', {
      headers: { 'retry-after': '5' },
      cause: error,
    });
  }
  if (!(error instanceof ReceiptError)) return error;
  switch (error.code) {
    case 'RECEIPT_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'No such receipt', { cause: error });
    case 'RECEIPT_NOT_CANONICAL':
      return new ApiError('INVALID_REQUEST', 'The document has no canonical form', {
        details: [{ path: 'body.document', issue: 'not_canonical' }],
        cause: error,
      });
    case 'RECEIPT_NETWORK_NOT_SERVED':
      return new ApiError(
        'CHAIN_UNAVAILABLE',
        'The receipt is on a network this server does not check',
        { cause: error },
      );
    default:
      return error;
  }
}

async function answering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw receiptApiError(error);
  }
}

// Each chunk's failure as the error envelope while the answer has not
// started; after that the route can only cut the stream short.
async function* mapped(chunks: AsyncIterable<string>): AsyncIterable<string> {
  try {
    yield* chunks;
  } catch (error) {
    throw receiptApiError(error);
  }
}

const AUTH_ERRORS = [
  'TOKEN_MALFORMED',
  'TOKEN_INVALID',
  'TOKEN_ENVIRONMENT_MISMATCH',
  'SESSION_INVALID',
  'FORBIDDEN',
] as const;

export function receiptRoutes(o: ReceiptRouteOptions): Route[] {
  const authenticate = o.authenticate({ scope: 'payouts:read' });
  // Only the tenant goes on: the service has no use for the key or session.
  const reader = async (c: V1Context): Promise<ProjectContext> => {
    const caller = await authenticate(c);
    return { principalId: caller.principalId, projectId: caller.projectId };
  };

  const list = defineRoute({
    method: 'get',
    path: '/v1/receipts',
    operationId: 'listReceipts',
    summary: 'List receipts',
    description:
      "The project's receipts, newest issued first, one per finished payout. A blocked payout's receipt names the spec error in blockedBy and has no transaction. limit is up to 200; a page holds at most 100, and nextCursor carries on.",
    tags: ['receipts'],
    query: listQuery,
    response: z
      .object({ items: z.array(receiptSchema), nextCursor: z.string().nullable() })
      .strict(),
    errors: [...AUTH_ERRORS, 'DB_UNAVAILABLE'],
    handler: async ({ query }, c) => {
      const caller = await reader(c);
      const { cursor, limit, ...filters } = query;
      const after = cursor === undefined ? undefined : decodeCursor(cursor, cursorSchema).after;
      const page = await answering(() =>
        o.service.list(caller, {
          ...filterOf(filters),
          limit: Math.min(limit ?? DEFAULT_RECEIPT_PAGE, RECEIPT_PAGE_MAX),
          ...(after === undefined ? {} : { after }),
        }),
      );
      return {
        items: page.items.map(receiptWire),
        nextCursor: page.next === null ? null : encodeCursor({ after: page.next }),
      };
    },
  });

  const exportCsv = defineTextRoute({
    path: '/v1/receipts/export.csv',
    operationId: 'exportReceipts',
    summary: 'Export receipts as CSV',
    description:
      'Every receipt the filters select, newest issued first, as RFC 4180 CSV. amount is formatted in the token unit; amount_minor and fee_minor are the exact minor units at scale. Cells a spreadsheet would run as a formula are prefixed with a quote.',
    tags: ['receipts'],
    query: exportQuery,
    mediaType: 'text/csv; charset=utf-8',
    filename: 'receipts.csv',
    responseDescription: 'The receipts, as CSV',
    errors: [...AUTH_ERRORS, 'DB_UNAVAILABLE'],
    handler: async ({ query }, c) => {
      const caller = await reader(c);
      return mapped(o.service.exportCsv(caller, filterOf(query)));
    },
  });

  const get = defineRoute({
    method: 'get',
    path: '/v1/receipts/{id}',
    operationId: 'getReceipt',
    summary: 'Get a receipt',
    tags: ['receipts'],
    params: idParams,
    response: z.object({ receipt: receiptSchema }).strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND', 'DB_UNAVAILABLE'],
    handler: async ({ params }, c) => {
      const caller = await reader(c);
      const receipt = await answering(() => o.service.get(caller, params.id.toLowerCase()));
      return { receipt: receiptWire(receipt) };
    },
  });

  const verify = defineRoute({
    method: 'get',
    path: '/v1/receipts/{id}/verify',
    operationId: 'verifyReceipt',
    summary: 'Check a receipt against the chain',
    description:
      'Reads the transaction the receipt names from the chain and checks that it succeeded, called the mandate, and moved each leg to its destination for its amount. field is the first that differs, in the order txHash, mandate, destination, amount, or null when all match. A receipt with no transaction, such as a blocked payout, answers matched false with field txHash. seal checks the receipt against what was sealed when it was issued: the document hash, its signature by a receipt key, its place in its batch, the batch root signature and the root on chain. A blocked receipt is checked by its seal.',
    tags: ['receipts'],
    params: idParams,
    response: verificationSchema,
    errors: [...AUTH_ERRORS, 'NOT_FOUND', 'CHAIN_UNAVAILABLE', 'DB_UNAVAILABLE'],
    handler: async ({ params }, c) => {
      const caller = await reader(c);
      return answering(() => o.service.verify(caller, params.id.toLowerCase(), c.get('requestId')));
    },
  });

  const proof = defineRoute({
    method: 'get',
    path: '/v1/receipts/{id}/proof',
    operationId: 'getReceiptProof',
    summary: 'Get what anyone needs to check a receipt',
    description:
      'The receipt document exactly as it is hashed, with destinations in full, and its seal. Hand both to whoever has to check the receipt: POST /v1/receipts/check checks them, and so can anyone with the receipt keys and a Stellar explorer. seal is null for a receipt issued before receipts were sealed.',
    tags: ['receipts'],
    params: idParams,
    response: proofSchema,
    errors: [...AUTH_ERRORS, 'NOT_FOUND', 'DB_UNAVAILABLE'],
    handler: async ({ params }, c) => {
      const caller = await reader(c);
      return answering(() => o.service.proof(caller, params.id.toLowerCase()));
    },
  });

  const keys = defineRoute({
    method: 'get',
    path: '/v1/receipts/keys',
    operationId: 'listReceiptKeys',
    summary: 'The keys receipts are sealed with',
    description:
      'Open to anyone. Every key a receipt seal or batch root may be signed with, the current one first. A key id is the Stellar account that publishes batch roots.',
    tags: ['receipts'],
    response: keysSchema,
    handler: () => ({
      items: o.service.keys.map((key) => ({ id: key.id, publicKeyHex: key.publicKeyHex })),
    }),
  });

  const check = defineRoute({
    method: 'post',
    path: '/v1/receipts/check',
    operationId: 'checkReceiptProof',
    summary: 'Check a receipt proof',
    description:
      'Open to anyone, and reads no account: it checks a proof from GET /v1/receipts/{id}/proof. document is ok when the document hashes to what was sealed; signature and rootSignature when a receipt key signed the hash and the batch root; inclusion when the proof leads from the hash to the root; publication when the root is on chain, sent by a receipt key. valid is true when the document is the one sealed, a receipt key stands behind it, and nothing failed. It says who declared the receipt and when, not that the decision on the payout was right.',
    tags: ['receipts'],
    body: z.object({ document: receiptDocumentSchema, seal: sealProofSchema }).strict(),
    response: sealCheckSchema,
    errors: ['CHAIN_UNAVAILABLE'],
    handler: async ({ body }, c) =>
      answering(() => o.service.check(body.document, body.seal, c.get('requestId'))),
  });

  // The fixed paths first, so neither is ever read as a receipt id.
  return [list, exportCsv, keys, check, get, verify, proof];
}
