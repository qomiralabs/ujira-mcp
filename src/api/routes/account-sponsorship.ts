// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Opening a Stellar account for the signed in wallet when it has none, with
// the reserves paid by UJIRA's sponsor. Everything here is signed by a
// wallet, so it takes a dashboard session; the submit can lock the sponsor's
// XLM, so it also takes an Idempotency-Key.

import { z } from 'zod';

import {
  AccountSponsorCapError,
  AccountSponsorshipError,
  type AccountSponsorshipErrorCode,
  type AccountSponsorshipService,
  type SponsorshipCaller,
} from '../../payouts/account-sponsorship.js';
import type { Authenticate } from '../authenticate.js';
import type { V1Context } from '../context.js';
import { ApiError, type ApiErrorCode } from '../errors.js';
import type { IdempotencyStore } from '../idempotency.js';
import { defineIdempotentRoute, defineRoute, type Route } from '../route.js';
import { mandateApiError } from './mandates.js';

export interface AccountSponsorshipRouteOptions {
  readonly authenticate: Authenticate;
  readonly service: AccountSponsorshipService;
  readonly idempotency: IdempotencyStore;
  readonly log: (line: string) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const statusView = z
  .object({
    account: z.string(),
    exists: z.boolean(),
    sponsorAvailable: z.boolean(),
    reserveStroops: z.string(),
    sponsorship: z
      .object({
        status: z.enum(['prepared', 'reserved', 'created', 'released']),
        txHash: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const signingRequestEnvelope = z
  .object({
    signingRequest: z
      .object({
        id: z.string(),
        network: z.string(),
        xdr: z.string(),
        signer: z.string(),
        action: z.literal('open_account'),
        summary: z.string(),
        expiresAt: z.string(),
      })
      .strict(),
  })
  .strict();

const submitBody = z
  .object({
    signingRequestId: z.string().regex(UUID, 'a lower case uuid'),
    // A signed opening is under two kilobytes; the bound keeps parsing cheap.
    xdr: z.string().min(1).max(20_000),
  })
  .strict();

// Refusals that are about the sponsorship itself share one code, and a
// client branches on the reason.
const CODES: Readonly<Record<AccountSponsorshipErrorCode, [ApiErrorCode, string | undefined]>> = {
  FORBIDDEN: ['FORBIDDEN', undefined],
  NOT_FOUND: ['NOT_FOUND', undefined],
  SIGNING_REQUEST_USED: ['SIGNING_REQUEST_USED', undefined],
  SIGNING_REQUEST_EXPIRED: ['SIGNING_REQUEST_EXPIRED', undefined],
  ACCOUNT_EXISTS: ['ACCOUNT_SPONSORSHIP_REFUSED', 'ACCOUNT_EXISTS'],
  ALREADY_SPONSORED: ['ACCOUNT_SPONSORSHIP_REFUSED', 'ALREADY_SPONSORED'],
  SPONSOR_OFF: ['ACCOUNT_SPONSORSHIP_REFUSED', 'SPONSOR_OFF'],
};

export function accountSponsorshipApiError(
  error: unknown,
  log: (line: string) => void,
  requestId: string,
): unknown {
  if (error instanceof AccountSponsorshipError) {
    const [code, reason] = CODES[error.code];
    return new ApiError(code, error.message, reason === undefined ? {} : { reason });
  }
  if (error instanceof AccountSponsorCapError) {
    return new ApiError('RATE_LIMITED', error.message, {
      headers: { 'retry-after': String(error.retryAfterSeconds) },
      reason: error.reason,
    });
  }
  // Chain refusals read the same as they do for a mandate.
  return mandateApiError(error, log, requestId);
}

export function accountSponsorshipRoutes(o: AccountSponsorshipRouteOptions): Route[] {
  const { service } = o;
  const requestIdOf = (c: V1Context) => c.get('requestId');
  const caller = async (c: V1Context, write: boolean): Promise<SponsorshipCaller> => {
    const who = await o.authenticate({ scope: write ? 'mandates:write' : 'mandates:read' })(c);
    if (who.kind === 'key') {
      throw new ApiError('FORBIDDEN', 'This takes a dashboard session, not an API key');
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
      throw accountSponsorshipApiError(error, o.log, requestIdOf(c));
    }
  };
  const errors: ApiErrorCode[] = [
    'SESSION_INVALID',
    'ORIGIN_NOT_ALLOWED',
    'FORBIDDEN',
    'CHAIN_UNAVAILABLE',
    'DB_UNAVAILABLE',
  ];

  const status = defineRoute({
    method: 'get',
    path: '/v1/account-sponsorship',
    operationId: 'getAccountSponsorship',
    summary: 'Whether the signed in wallet has a Stellar account, and whether UJIRA can open one',
    tags: ['onboarding'],
    response: statusView,
    errors,
    handler: async (_input, c) => {
      const who = await caller(c, false);
      return run(c, () => service.status(who, requestIdOf(c)));
    },
  });

  const prepare = defineRoute({
    method: 'post',
    path: '/v1/account-sponsorship/prepare',
    operationId: 'prepareAccountOpening',
    summary: "Build the opening of the signed in wallet's account for that wallet to sign",
    description:
      'UJIRA pays the reserves of the new account and its USDC trustline and is never a signer on it. Sign it, then send it to POST /v1/account-sponsorship/submit. One account per organisation and per wallet.',
    tags: ['onboarding'],
    body: z.object({}).strict(),
    status: 201,
    response: signingRequestEnvelope,
    errors: [...errors, 'ACCOUNT_SPONSORSHIP_REFUSED'],
    handler: async (_input, c) => {
      const who = await caller(c, true);
      const signingRequest = await run(c, () => service.prepare(who, requestIdOf(c)));
      return { signingRequest };
    },
  });

  const submit = defineIdempotentRoute({
    method: 'post',
    path: '/v1/account-sponsorship/submit',
    operationId: 'submitAccountOpening',
    summary: 'Send the opening the wallet signed; answers once Stellar has it',
    description:
      'The envelope must be exactly the one prepared, signed by the wallet it opens. Past the daily total of accounts UJIRA opens, it answers RATE_LIMITED and sends nothing.',
    tags: ['onboarding'],
    body: submitBody,
    response: z.object({ txHash: z.string() }).strict(),
    errors: [
      ...errors,
      'NOT_FOUND',
      'ACCOUNT_SPONSORSHIP_REFUSED',
      'SIGNING_REQUEST_MISMATCH',
      'SIGNATURE_INVALID',
      'SIGNING_REQUEST_USED',
      'SIGNING_REQUEST_EXPIRED',
      'TX_FAILED',
      'RATE_LIMITED',
    ],
    idempotency: {
      store: o.idempotency,
      authenticate: (c) => caller(c, true),
      log: o.log,
    },
    handler: async ({ body, idempotent }, c) => {
      const { txHash } = await run(c, () =>
        service.submit(idempotent.caller, body, requestIdOf(c)),
      );
      return { txHash };
    },
  });

  return [status, prepare, submit];
}
