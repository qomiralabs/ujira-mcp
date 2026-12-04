// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The forwarding account routes: the project's deposit address for
// exchanges, what arrived in it, and moving a deposit into the mandate with
// the owner's signature. Reads take a session or a key with mandates:read;
// anything that is signed takes a session, since a key has no wallet. The
// submit, which moves money, takes an Idempotency-Key as well, so a retry
// after a dropped answer gets the first answer back.

import { z } from 'zod';

import {
  ForwardingServiceError,
  type ForwardingCaller,
  type ForwardingService,
} from '../../payouts/forwarding.js';
import type { Authenticate } from '../authenticate.js';
import type { V1Context } from '../context.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { ApiError, type ApiErrorCode } from '../errors.js';
import type { IdempotencyStore } from '../idempotency.js';
import { defineIdempotentRoute, defineRoute, type Route } from '../route.js';
import { mandateApiError } from './mandates.js';

export interface ForwardingRouteOptions {
  readonly authenticate: Authenticate;
  readonly service: ForwardingService;
  readonly idempotency: IdempotencyStore;
  readonly log: (line: string) => void;
}

const PAGE_DEFAULT = 20;
const PAGE_MAX = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = z.string().regex(UUID, 'a lower case uuid');

const tokenView = z
  .object({ amount: z.string(), asset: z.string(), network: z.string(), scale: z.number().int() })
  .strict();

const accountView = z
  .object({
    id: z.string(),
    network: z.string(),
    mandateId: z.string(),
    status: z.enum(['opening', 'active', 'failed']),
    address: z.string().nullable(),
    owner: z.string(),
    minimum: tokenView,
    createdAt: z.string(),
  })
  .strict();

const depositView = z
  .object({
    id: z.string(),
    status: z.enum(['held', 'ready', 'submitted', 'forwarded', 'failed']),
    holdReason: z.enum(['wrong_asset', 'below_minimum']).nullable(),
    amount: tokenView,
    from: z.string(),
    memo: z
      .object({ type: z.enum(['text', 'id', 'hash', 'return']), value: z.string() })
      .strict()
      .nullable(),
    txHash: z.string(),
    forwardTxHash: z.string().nullable(),
    receivedAt: z.string(),
    forwardedAt: z.string().nullable(),
  })
  .strict();

const signingRequestView = z
  .object({
    id: z.string(),
    network: z.string(),
    xdr: z.string(),
    signer: z.string(),
    action: z.string(),
    summary: z.string(),
    expiresAt: z.string(),
  })
  .strict();

const cursorValue = z.object({ after: z.string().max(100) }).strict();

const writeErrors: ApiErrorCode[] = [
  'SESSION_INVALID',
  'ORIGIN_NOT_ALLOWED',
  'FORBIDDEN',
  'CHAIN_UNAVAILABLE',
  'DB_UNAVAILABLE',
];
const readErrors: ApiErrorCode[] = [
  'SESSION_INVALID',
  'TOKEN_MALFORMED',
  'TOKEN_INVALID',
  'FORBIDDEN',
  'DB_UNAVAILABLE',
];

export function forwardingRoutes(o: ForwardingRouteOptions): Route[] {
  const { service } = o;
  const requestIdOf = (c: V1Context) => c.get('requestId');
  const caller = async (c: V1Context, write: boolean): Promise<ForwardingCaller> => {
    const who = await o.authenticate({ scope: write ? 'mandates:write' : 'mandates:read' })(c);
    if (who.kind === 'key') {
      if (write) throw new ApiError('FORBIDDEN', 'This takes a dashboard session, not an API key');
      return { principalId: who.principalId, projectId: who.projectId, wallet: null };
    }
    return {
      principalId: who.principalId,
      projectId: who.projectId,
      wallet: who.session.walletAddress,
    };
  };
  const run = async <T>(c: V1Context, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ForwardingServiceError) {
        throw new ApiError(error.code, error.message, { details: error.details });
      }
      throw mandateApiError(error, o.log, requestIdOf(c));
    }
  };

  const read = defineRoute({
    method: 'get',
    path: '/v1/forwarding-account',
    operationId: 'getForwardingAccount',
    summary: "The project's deposit address for exchanges, or null when it has none",
    description:
      "An exchange can withdraw only to an account address, not to a mandate contract. The forwarding account is one, whose only signer is the mandate owner's wallet. Its address shows once the chain shows that.",
    tags: ['forwarding'],
    response: z.object({ account: accountView.nullable() }).strict(),
    errors: readErrors,
    handler: async (_input, c) => {
      const who = await caller(c, false);
      return { account: await run(c, () => service.account(who)) };
    },
  });

  const open = defineRoute({
    method: 'post',
    path: '/v1/forwarding-account',
    operationId: 'openForwardingAccount',
    summary: 'Ask for the project deposit address, forwarding into one mandate',
    description:
      "The mandate's owner becomes the account's only signer. UJIRA opens it and pays its reserves, and cannot move what is in it. Asking again returns the account the project has.",
    tags: ['forwarding'],
    body: z.object({ mandateId: uuid }).strict(),
    status: 201,
    response: z.object({ account: accountView }).strict(),
    errors: [...writeErrors, 'NOT_FOUND', 'INVALID_REQUEST'],
    handler: async ({ body }, c) => {
      const who = await caller(c, true);
      return { account: await run(c, () => service.open(who, body.mandateId)) };
    },
  });

  const deposits = defineRoute({
    method: 'get',
    path: '/v1/forwarding-account/deposits',
    operationId: 'listForwardingDeposits',
    summary: 'What arrived at the deposit address, newest first',
    description:
      'A deposit in another asset, or below the minimum, is held: it stays in the account, which only the owner can move.',
    tags: ['forwarding'],
    query: z
      .object({
        limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
        cursor: z.string().max(512).optional(),
      })
      .strict(),
    response: z.object({ items: z.array(depositView), nextCursor: z.string().nullable() }).strict(),
    errors: readErrors,
    handler: async ({ query }, c) => {
      const who = await caller(c, false);
      const after =
        query.cursor === undefined ? undefined : decodeCursor(query.cursor, cursorValue).after;
      const page = await run(c, () =>
        service.deposits(who, { limit: query.limit, ...(after === undefined ? {} : { after }) }),
      );
      return {
        items: [...page.items],
        nextCursor: page.next === null ? null : encodeCursor({ after: page.next }),
      };
    },
  });

  const prepare = defineRoute({
    method: 'post',
    path: '/v1/forwarding-account/deposits/{id}/prepare',
    operationId: 'prepareForward',
    summary: "Build the transfer of one deposit into the mandate, for the owner's wallet to sign",
    tags: ['forwarding'],
    params: z.object({ id: uuid }).strict(),
    status: 201,
    response: z.object({ signingRequest: signingRequestView }).strict(),
    errors: [
      ...writeErrors,
      'NOT_FOUND',
      'DEPOSIT_NOT_READY',
      'FORWARDING_NOT_ACTIVE',
      'SIGNING_REQUEST_USED',
    ],
    handler: async ({ params }, c) => {
      const who = await caller(c, true);
      return {
        signingRequest: await run(c, () => service.prepare(who, params.id, requestIdOf(c))),
      };
    },
  });

  const submit = defineIdempotentRoute({
    method: 'post',
    path: '/v1/forwarding-account/deposits/{id}/submit',
    operationId: 'submitForward',
    summary: 'Send the signed forward; answers once Stellar has it',
    description:
      'The envelope must be exactly the one prepared, signed by the owner. The fee sponsor pays its fee. A deposit is forwarded once: a second submit sends nothing.',
    tags: ['forwarding'],
    params: z.object({ id: uuid }).strict(),
    body: z.object({ xdr: z.string().min(1).max(60_000) }).strict(),
    response: z.object({ txHash: z.string(), depositId: z.string() }).strict(),
    errors: [
      ...writeErrors,
      'NOT_FOUND',
      'DEPOSIT_NOT_READY',
      'FORWARDING_NOT_ACTIVE',
      'SIGNING_REQUEST_USED',
      'SIGNING_REQUEST_EXPIRED',
      'SIGNING_REQUEST_MISMATCH',
      'SIGNATURE_INVALID',
      'TX_FAILED',
    ],
    idempotency: {
      store: o.idempotency,
      authenticate: (c) => caller(c, true),
      log: o.log,
    },
    handler: async ({ params, body, idempotent }, c) => {
      const answer = await run(c, () =>
        service.submit(idempotent.caller, params.id, body.xdr, requestIdOf(c)),
      );
      return { txHash: answer.txHash, depositId: answer.depositId };
    },
  });

  return [read, open, deposits, prepare, submit];
}
