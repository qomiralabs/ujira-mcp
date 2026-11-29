// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import type { Context } from 'hono';

import type { RateLimitKind } from '../auth/rate-limit.js';
import type { TokenAuthenticator, TokenAuthResult } from '../auth/token-auth.js';

export const REQUEST_ID_HEADER = 'Ujira-Request-Id';

/**
 * What the Node server knows about a request before /v1 sees it. Both are
 * optional so the app also runs on its own, as in unit tests, where it makes
 * its own request id.
 */
export interface V1Bindings {
  readonly requestId?: string;
  /** The caller's rate limit key, never a raw address in logs. */
  readonly client?: string;
}

/**
 * The API key check the rate limit already made for this request, so the
 * route's own authenticate does not look the key up a second time, or record
 * a refused key twice. It names the authenticator that made it, and only that
 * same one reuses it.
 */
export interface KeyCheck {
  readonly tokens: TokenAuthenticator;
  readonly authorization: string;
  readonly origin: string | null;
  readonly result: TokenAuthResult;
}

export interface V1Variables {
  requestId: string;
  /**
   * The page origin a route has let read its answer across origins. Set only
   * by the widget's routes, once its token allows that page.
   */
  corsOrigin?: string;
  /**
   * The route checked the embed token, so `corsOrigin` is its whole answer,
   * set or not, and a refusal is not checked again to find the page.
   */
  corsChecked?: boolean;
  keyCheck: KeyCheck | undefined;
  /**
   * The budget the rate limit refused this request on, if it did. A refusal
   * on the client address's budget gets no more store work than it must.
   */
  rateLimited?: RateLimitKind;
}

export interface V1Env {
  Bindings: V1Bindings;
  Variables: V1Variables;
}

export type V1Context = Context<V1Env>;
