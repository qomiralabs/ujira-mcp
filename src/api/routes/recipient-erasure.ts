// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// POST /v1/recipients/{id}/erase: a principal erases what UJIRA holds about a
// recipient as a person. The recipient's payouts and receipts stay, and still
// verify; the label reads as the erasure marker from then on.
//
// It takes an API key with recipients:write or a session whose role may
// write, like adding a recipient. Asking again answers with the first erasure
// and changes nothing, so a retry needs no Idempotency-Key. Another project's
// recipient reads as not found.

import { z } from 'zod';

import { DatabaseUnavailableError, type AuditActor } from '../../db/index.js';
import {
  ErasureError,
  type ErasureResult,
  type RecipientErasureService,
} from '../../identity/erasure.js';
import type { Authenticate, Caller } from '../authenticate.js';
import { ApiError } from '../errors.js';
import { defineRoute, type Route } from '../route.js';

export interface RecipientErasureRouteOptions {
  readonly service: RecipientErasureService;
  readonly authenticate: Authenticate;
}

const idParams = z.object({ id: z.uuid() }).strict();

const erasureSchema = z
  .object({
    id: z.uuid(),
    recipientId: z.uuid(),
    requestedBy: z.enum(['principal', 'operator', 'restore']),
    erasedAt: z.iso.datetime(),
    // True when the recipient was erased before this request.
    alreadyErased: z.boolean(),
  })
  .strict();

function erasureWire(result: ErasureResult): z.input<typeof erasureSchema> {
  return {
    id: result.erasure.id,
    recipientId: result.erasure.recipientId,
    requestedBy: result.erasure.requestedBy,
    erasedAt: result.erasure.erasedAt.toISOString(),
    alreadyErased: result.alreadyErased,
  };
}

// Who asked, by id only, for the ledger and the audit log.
export function actorOf(caller: Caller): AuditActor {
  return caller.kind === 'key'
    ? { kind: 'token', id: caller.tokenId }
    : { kind: 'member', id: caller.memberId };
}

export function erasureApiError(error: unknown): unknown {
  if (error instanceof DatabaseUnavailableError) {
    return new ApiError('DB_UNAVAILABLE', 'The database is unavailable; try again shortly', {
      cause: error,
    });
  }
  if (error instanceof ErasureError) {
    return new ApiError('NOT_FOUND', 'No such recipient', { cause: error });
  }
  return error;
}

export function recipientErasureRoutes(o: RecipientErasureRouteOptions): Route[] {
  const erase = defineRoute({
    method: 'post',
    path: '/v1/recipients/{id}/erase',
    operationId: 'eraseRecipient',
    summary: "Erase a recipient's personal data",
    description:
      "Removes the recipient's email, the wallets no payout used, their wallet proofs and open invite links, and replaces the label with a marker everywhere it is stored. Payouts, legs and receipts stay and still verify against the chain; a wallet a payout paid stays on that record. The recipient is suspended and cannot be paid, changed or given new details again. Erasing an erased recipient answers with the first erasure.",
    tags: ['recipients'],
    params: idParams,
    response: z.object({ erasure: erasureSchema }).strict(),
    responseDescription: 'The erasure, as the ledger records it',
    errors: [
      'TOKEN_MALFORMED',
      'TOKEN_INVALID',
      'TOKEN_ENVIRONMENT_MISMATCH',
      'SESSION_INVALID',
      'FORBIDDEN',
      'ORIGIN_NOT_ALLOWED',
      'NOT_FOUND',
      'DB_UNAVAILABLE',
    ],
    handler: async ({ params }, c) => {
      const caller = await o.authenticate({ scope: 'recipients:write' })(c);
      try {
        const result = await o.service.erase(
          { principalId: caller.principalId, projectId: caller.projectId },
          { recipientId: params.id, actor: actorOf(caller), requestedBy: 'principal' },
          c.get('requestId'),
        );
        return { erasure: erasureWire(result) };
      } catch (error) {
        throw erasureApiError(error);
      }
    },
  });
  return [erase];
}
