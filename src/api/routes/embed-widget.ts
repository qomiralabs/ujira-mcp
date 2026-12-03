// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The onboarding widget's own routes, which take an embed token and nothing
// else: GET /v1/embed/onboarding, POST /v1/embed/recipients/{id}/methods, and
// the wallet proof under a saved method, wallet-challenges then wallet-proofs.
// The widget calls them from the hosted invite page or from a page the
// project allows, so a page on another origin may read the answer once its
// token allows that page, and only then.
//
// An API key or a session cookie is not an embed token and is refused here,
// and an embed token is refused everywhere else, because it is not a key.

import { routePath } from 'hono/route';
import { z } from 'zod';

import type { AuthenticateEmbed, EmbedCaller, EmbedCredentials } from '../../auth/embed-auth.js';
import { createLocalBudget } from '../../auth/local-budget.js';
import { DatabaseUnavailableError } from '../../db/index.js';
import { EmbedError, WALLET_METHOD, type EmbedOnboardingService } from '../../identity/embed.js';
import { WalletProofError, type WalletProofService } from '../../identity/wallet-proof.js';
import { addLogContext, logLine } from '../../log.js';
import type { V1Context } from '../context.js';
import { ApiError } from '../errors.js';
import { defineRoute, type Route } from '../route.js';
import { clientOf } from '../session.js';

/** What the app answers a CORS preflight on, as Hono patterns. */
export const EMBED_WIDGET_PATHS = ['/v1/embed/onboarding', '/v1/embed/recipients/*'] as const;

const MESSAGES = {
  TOKEN_INVALID: 'This link has expired or was revoked',
  ORIGIN_NOT_ALLOWED: 'This page may not run the widget',
} as const;

/**
 * The embed caller behind a request, or the refusal. A page on another origin
 * is let read the answer once its token allows it, and also when the token is
 * refused, so the widget can say the link lapsed: that tells the page only
 * what it already holds.
 */
export function embedAuthenticate(
  authenticate: AuthenticateEmbed,
): (c: V1Context) => Promise<EmbedCaller> {
  return async (c) => {
    // Set before the lookup, so a store outage is not looked up a second
    // time just to decide whether the page may read the 503.
    c.set('corsChecked', true);
    const origin = c.req.header('origin') ?? null;
    const result = await authenticate(credentialsOf(c, origin));
    if (!result.ok) {
      if (result.code === 'TOKEN_INVALID' && origin !== null) c.set('corsOrigin', origin);
      throw new ApiError(result.code, MESSAGES[result.code]);
    }
    if (origin !== null) c.set('corsOrigin', result.origin);
    addLogContext({ principalId: result.caller.principalId, projectId: result.caller.projectId });
    return result.caller;
  };
}

/**
 * Token checks for a 429 an address may have made after its budget ran out:
 * enough for a widget that retries when told to, and a bound on what a flood
 * can make the store do.
 */
export const REFUSAL_CHECKS_BURST = 5;
const REFUSAL_CHECKS_PER_SECOND = 1;
const REFUSAL_CHECKS_MAX_ADDRESSES = 10_000;

/** Stops a refusal's token check before the store, when its address has none left. */
class NoChecksLeft extends Error {
  override readonly name = 'NoChecksLeft';
}

function credentialsOf(c: V1Context, origin: string | null): EmbedCredentials {
  return {
    authorization: c.req.header('authorization') ?? null,
    origin,
    fetchSite: c.req.header('sec-fetch-site') ?? null,
  };
}

/**
 * Which page may read a refusal made before the widget's route checked the
 * token, such as the rate limit's 429: the page the token allows, and no
 * other. Unlike the route's own refusal of a token, a dead token gets
 * nothing here, since the page will hear that from the route once it may
 * call again.
 *
 * A refusal the address budget let through is checked like the request it
 * was, once. The address budget's own 429 is checked only while the address
 * has a check left in a small budget of its own, kept in this process, so
 * a flood of made up tokens from one address past its limit stops costing
 * lookups after a few. A widget that waits as told still reads its 429.
 *
 * When the store cannot be reached the refusal still stands, unreadable,
 * and the outage is logged rather than turning a 429 into a 503.
 */
export function embedRefusalOrigin(
  authenticate: AuthenticateEmbed,
  log: (line: string) => void,
  options: { readonly now?: () => number } = {},
): (c: V1Context) => Promise<string | undefined> {
  const checks = createLocalBudget(
    {
      capacity: REFUSAL_CHECKS_BURST,
      refillPerSecond: REFUSAL_CHECKS_PER_SECOND,
      maxKeys: REFUSAL_CHECKS_MAX_ADDRESSES,
    },
    options.now,
  );
  return async (c) => {
    // A page on its own origin, the hosted invite page, needs no CORS.
    const origin = c.req.header('origin');
    if (origin === undefined) return undefined;
    const beforeStore =
      c.get('rateLimited') === 'client_address'
        ? (): Promise<void> =>
            checks.take(clientOf(c)) ? Promise.resolve() : Promise.reject(new NoChecksLeft())
        : undefined;
    try {
      const result = await authenticate(credentialsOf(c, origin), beforeStore);
      return result.ok ? result.origin : undefined;
    } catch (error) {
      if (error instanceof NoChecksLeft) return undefined;
      if (!(error instanceof DatabaseUnavailableError)) throw error;
      log(
        logLine('v1_refusal_cors_failed', {
          requestId: c.get('requestId'),
          route: routePath(c, -1),
          reason: error.reason,
        }),
      );
      return undefined;
    }
  };
}

export interface EmbedWidgetRouteOptions {
  readonly service: EmbedOnboardingService;
  readonly proofs: WalletProofService;
  readonly authenticate: (c: V1Context) => Promise<EmbedCaller>;
}

const recipientParams = z.object({ id: z.uuid() }).strict();
const methodParams = z.object({ id: z.uuid(), methodId: z.uuid() }).strict();

const proofBody = z
  .object({
    challengeId: z.uuid(),
    message: z.string().min(1).max(1024),
    nonce: z.string().min(1).max(128),
    // A 64 byte signature is 88 characters in base64 and 128 in hex.
    signature: z.string().min(1).max(256),
    signer: z.string().min(1).max(128).optional(),
  })
  .strict();

const challengeSchema = z
  .object({
    challengeId: z.uuid(),
    message: z.string(),
    nonce: z.string(),
    expiresAt: z.iso.datetime(),
  })
  .strict();

const proofAcceptedSchema = z
  .object({ verificationId: z.uuid(), level: z.literal('wallet_signature') })
  .strict();

const addMethodBody = z
  .object({
    method: z.string().min(1).max(64),
    destination: z
      .object({
        network: z.string().min(1).max(64),
        address: z.string().min(1).max(128),
        memoType: z.literal('id').optional(),
        memo: z.string().min(1).max(64).optional(),
      })
      .strict(),
  })
  .strict();

const onboardingSchema = z
  .object({
    recipientId: z.uuid(),
    network: z.string(),
    methods: z.array(z.string()),
    neverPayable: z.array(z.string()),
  })
  .strict();

const savedMethodSchema = z
  .object({
    id: z.uuid(),
    method: z.literal(WALLET_METHOD),
    status: z.enum(['active', 'disabled']),
  })
  .strict();

const PROOF_MESSAGES = {
  WALLET_PROOF_INVALID: 'This signature does not prove this wallet',
  WALLET_PROOF_EXPIRED: 'This message can no longer be used; sign a new one',
  DESTINATION_NOT_RECEIVABLE: 'This wallet cannot receive the payout yet',
} as const;

// Fixed messages, so nothing the page sent or the chain said is echoed back.
// A reason comes from a closed list, never from the request.
export function embedWidgetApiError(error: unknown): unknown {
  if (error instanceof WalletProofError) {
    return new ApiError(error.code, PROOF_MESSAGES[error.code], {
      reason: error.reason,
      cause: error,
    });
  }
  if (!(error instanceof EmbedError)) return error;
  switch (error.code) {
    case 'RECIPIENT_NOT_FOUND':
    case 'SESSION_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'No such recipient', { cause: error });
    case 'METHOD_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'No such payout method', { cause: error });
    case 'RATE_LIMITED':
      return new ApiError('RATE_LIMITED', 'Too many messages to sign; wait a moment', {
        headers: { 'retry-after': '1' },
        cause: error,
      });
    case 'RECIPIENT_SUSPENDED':
      return new ApiError('FORBIDDEN', 'Payouts to this recipient are on hold', { cause: error });
    case 'DESTINATION_INVALID':
      return new ApiError('DESTINATION_INVALID', 'This address cannot be paid', {
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        cause: error,
      });
    case 'METHOD_LIMIT_REACHED':
      return new ApiError(
        'PAYOUT_METHOD_LIMIT_REACHED',
        'This recipient has saved as many wallets as it may',
        { cause: error },
      );
    case 'CHAIN_UNAVAILABLE':
      return new ApiError('CHAIN_UNAVAILABLE', 'The chain did not answer in time; try again', {
        cause: error,
      });
  }
}

async function answering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw embedWidgetApiError(error);
  }
}

const TOKEN_ERRORS = ['TOKEN_INVALID', 'ORIGIN_NOT_ALLOWED', 'DB_UNAVAILABLE'] as const;

export function embedWidgetRoutes(o: EmbedWidgetRouteOptions): Route[] {
  const onboarding = defineRoute({
    method: 'get',
    path: '/v1/embed/onboarding',
    operationId: 'getEmbedOnboarding',
    summary: 'What the widget needs before its first question',
    description:
      'Takes an embed token. The recipient the token was made for, the network a wallet is on, the methods it may be paid by, and the addresses a payout would burn.',
    tags: ['embed'],
    response: onboardingSchema,
    errors: [...TOKEN_ERRORS, 'NOT_FOUND'],
    handler: async (_input, c) => {
      const caller = await o.authenticate(c);
      const view = await answering(() => o.service.onboarding(caller));
      return {
        recipientId: view.recipientId,
        network: view.network,
        methods: [...view.methods],
        neverPayable: [...view.neverPayable],
      };
    },
  });

  const addMethod = defineRoute({
    method: 'post',
    path: '/v1/embed/recipients/{id}/methods',
    operationId: 'addEmbedPayoutMethod',
    summary: "Save the recipient's wallet",
    description:
      'Takes an embed token, for its own recipient only. The wallet is checked and saved unproven, and no payout goes to it until the wallet proof that comes next. Saving the same wallet again returns it. An address that needs a memo is refused with the reason MEMO_UNSUPPORTED, since a wallet payout sends none. A recipient may hold five wallets; past that a new one answers PAYOUT_METHOD_LIMIT_REACHED.',
    tags: ['embed'],
    params: recipientParams,
    body: addMethodBody,
    status: 201,
    response: savedMethodSchema,
    errors: [
      ...TOKEN_ERRORS,
      'NOT_FOUND',
      'FORBIDDEN',
      'DESTINATION_INVALID',
      'PAYOUT_METHOD_LIMIT_REACHED',
      'CHAIN_UNAVAILABLE',
    ],
    handler: async ({ params, body }, c) => {
      const caller = await o.authenticate(c);
      if (body.method !== WALLET_METHOD) {
        throw new ApiError('DESTINATION_INVALID', 'This widget saves a Stellar wallet only');
      }
      const saved = await answering(() =>
        o.service.addWallet(
          caller,
          params.id,
          {
            network: body.destination.network,
            address: body.destination.address,
            memo: body.destination.memo,
          },
          c.get('requestId'),
        ),
      );
      return { id: saved.id, method: WALLET_METHOD, status: 'active' as const };
    },
  });

  const walletChallenge = defineRoute({
    method: 'post',
    path: '/v1/embed/recipients/{id}/methods/{methodId}/wallet-challenges',
    operationId: 'createEmbedWalletChallenge',
    summary: 'A message for the recipient to sign with the saved wallet',
    description:
      'Takes an embed token, for its own recipient only. The message names the site, the wallet and a fresh nonce, and is good for one try within ten minutes. Sign it with the wallet (SEP-53) and send it to wallet-proofs.',
    tags: ['embed'],
    params: methodParams,
    status: 201,
    response: challengeSchema,
    errors: [...TOKEN_ERRORS, 'NOT_FOUND', 'FORBIDDEN', 'RATE_LIMITED'],
    handler: async ({ params }, c) => {
      const caller = await o.authenticate(c);
      const issued = await answering(() => o.proofs.challenge(caller, params.id, params.methodId));
      return {
        challengeId: issued.challengeId,
        message: issued.message,
        nonce: issued.nonce,
        expiresAt: issued.expiresAt.toISOString(),
      };
    },
  });

  const walletProof = defineRoute({
    method: 'post',
    path: '/v1/embed/recipients/{id}/methods/{methodId}/wallet-proofs',
    operationId: 'submitEmbedWalletProof',
    summary: "Prove the saved wallet is the recipient's and mark it verified",
    description:
      'Takes an embed token, for its own recipient only. The challenge is spent before the signature is checked, so a refused proof needs a new challenge, with one exception: a good signature for a wallet that cannot receive yet is refused with DESTINATION_NOT_RECEIVABLE and a reason such as NO_TRUSTLINE, and the same proof may be sent again for a day once that is fixed. A proof sent again after it verified the wallet answers as before and changes nothing. Refusals carry a reason: CHALLENGE_UNKNOWN, CHALLENGE_USED, CHALLENGE_EXPIRED, MESSAGE_MISMATCH, ADDRESS_MISMATCH, SIGNATURE_MALFORMED, SIGNATURE_INVALID, ACCOUNT_NOT_FOUND, NO_TRUSTLINE or MEMO_UNSUPPORTED.',
    tags: ['embed'],
    params: methodParams,
    body: proofBody,
    status: 201,
    response: proofAcceptedSchema,
    errors: [
      ...TOKEN_ERRORS,
      'NOT_FOUND',
      'FORBIDDEN',
      'WALLET_PROOF_INVALID',
      'WALLET_PROOF_EXPIRED',
      'DESTINATION_NOT_RECEIVABLE',
      'CHAIN_UNAVAILABLE',
    ],
    handler: async ({ params, body }, c) => {
      const caller = await o.authenticate(c);
      const accepted = await answering(() =>
        o.proofs.prove(
          caller,
          params.id,
          params.methodId,
          {
            challengeId: body.challengeId,
            message: body.message,
            nonce: body.nonce,
            signature: body.signature,
            signer: body.signer,
          },
          c.get('requestId'),
        ),
      );
      return { verificationId: accepted.verificationId, level: 'wallet_signature' as const };
    },
  });

  return [onboarding, addMethod, walletChallenge, walletProof];
}
