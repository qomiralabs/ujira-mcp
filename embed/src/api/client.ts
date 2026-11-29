// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The one way the widget talks to UJIRA. Everything goes through this
// interface, so the widget runs the same against the real API and against
// the fake the tests use.
//
// The HTTP client authenticates with the embed token the integrator's server
// minted for this one recipient. The token is meant for a browser: it reaches
// only that recipient, only for a short while, and it is never an API key.
// It goes in the Authorization header and nowhere else, and no cookie is
// ever sent with it.
//
// The session and saving the wallet are UJIRA's live onboarding routes. The
// wallet proof sits behind its own seam, in wallet-proof.ts.

import type * as z from 'zod/mini';

import {
  ErrorEnvelope,
  MAX_RETRY_AFTER_SECONDS,
  OnboardingSession,
  Problem,
  SavedMethod,
  WALLET_METHOD,
} from './contract.js';
import { walletProofRoutes, type WalletProofClient } from './wallet-proof.js';

export interface DestinationBody {
  network: string;
  address: string;
}

export interface SetupClient {
  session(): Promise<OnboardingSession>;
  addMethod(
    recipientId: string,
    body: { method: typeof WALLET_METHOD; destination: DestinationBody },
  ): Promise<SavedMethod>;
}

export type OnboardingClient = SetupClient & WalletProofClient;

/** The API said no, in its own words. */
export class ApiProblem extends Error {
  override readonly name = 'ApiProblem';
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.code);
    this.problem = problem;
  }
}

/** The answer could not be read: no network, or a body that is not the contract. */
export class ApiUnreachable extends Error {
  override readonly name = 'ApiUnreachable';
}

/**
 * The problem a client rejected with, read by shape rather than by class. A
 * client the page supplies is built from its own copy of this code, so its
 * ApiProblem is a different class from ours: what counts is that the error
 * carries a problem the contract can read.
 */
export function problemOf(error: unknown): Problem | undefined {
  if (error instanceof ApiProblem) return error.problem;
  if (typeof error !== 'object' || error === null || !('problem' in error)) return undefined;
  const parsed = Problem.safeParse(error.problem);
  return parsed.success ? parsed.data : undefined;
}

/** The reference UJIRA gave a refusal, for the person to quote. Empty when there is none. */
export function referenceOf(error: unknown): string {
  return problemOf(error)?.requestId ?? '';
}

/** The embed token is no longer good. */
export function isExpiry(error: unknown): boolean {
  return problemOf(error)?.status === 401;
}

export interface HttpClientOptions {
  /** Where the API is, such as https://ujira.co; no trailing path. */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/** One request to UJIRA, its answer checked against the schema. */
export type Call = <T>(
  schema: z.ZodMiniType<T>,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
) => Promise<T>;

/**
 * Retry-After as a whole number of seconds the widget can say out loud. UJIRA
 * sends seconds; a date, a fraction or a wait past the cap reads as no count.
 * A page on another origin sees the header only because UJIRA exposes it.
 */
function retryAfterOf(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')?.trim() ?? '';
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

export function httpClient(options: HttpClientOptions): OnboardingClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const send = options.fetch ?? ((input, init) => fetch(input, init));

  const call: Call = async (schema, method, path, body) => {
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        credentials: 'omit',
      });
    } catch (error) {
      // Also what a page on an origin the project does not allow sees: the
      // browser keeps the refusal from it, so it reads as no answer at all.
      throw new ApiUnreachable('the request did not reach UJIRA', { cause: error });
    }
    const json: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const envelope = ErrorEnvelope.safeParse(json);
      if (!envelope.success) {
        throw new ApiUnreachable(`status ${String(response.status)} without an error body`);
      }
      const { code, reason, requestId } = envelope.data.error;
      const retryAfterSeconds = retryAfterOf(response.headers);
      throw new ApiProblem({
        status: response.status,
        code,
        ...(reason === undefined ? {} : { reason }),
        ...(requestId === undefined ? {} : { requestId }),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiUnreachable(`${path} answered outside its contract`);
    return parsed.data;
  };

  const recipient = (id: string): string => `/v1/embed/recipients/${segment(id)}`;
  const method = (id: string, methodId: string): string =>
    `${recipient(id)}/methods/${segment(methodId)}`;

  return {
    session: () => call(OnboardingSession, 'GET', '/v1/embed/onboarding'),
    // Built field by field, so nothing a caller adds to the body is sent:
    // the route refuses any field it does not know. No memo either, since a
    // wallet payout never carries one.
    addMethod: (id, body) =>
      call(SavedMethod, 'POST', `${recipient(id)}/methods`, {
        method: body.method,
        destination: {
          network: body.destination.network,
          address: body.destination.address,
        },
      }),
    ...walletProofRoutes(call, method),
  };
}
