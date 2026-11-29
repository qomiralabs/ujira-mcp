// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The rate limit every /v1 request passes before its route runs, the MCP at
// /v1/mcp and unknown paths included. A request with a valid API key spends
// that key's budget, so one busy key never slows another. Anything else, a
// session, no credential, or a key that is not valid, spends the budget of
// the client address it came from: sending junk keys earns no fresh bucket.
//
// The key is checked once, here, and the route's authenticate reuses the
// answer, so a refused key is recorded once and a good one costs one lookup.
//
// The refusal is logged as `v1_rate_limited` with the budget that ran out.
// The fee sponsor's daily cap also answers 429 RATE_LIMITED, but logs
// `fee_sponsor_cap_reached` from where the fee is reserved, so an operator
// can tell the two apart. Neither line carries the key, its id or the
// address.
//
// The buckets live in the same database as everything the routes read. When
// it cannot be reached, refusing here would protect nothing: a route that
// needs it answers 503 DB_UNAVAILABLE itself, and one that refuses a caller
// before any query can still say so. So an outage is logged as
// `v1_rate_limit_failed` and the request goes on unlimited. Any other
// failure is a bug and is answered as one.

import type { MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';

import type { RateLimitDecision, RateLimiter } from '../auth/rate-limit.js';
import { rateLimitHeaders } from '../auth/rate-limit.js';
import { presentsApiKey, type TokenAuthenticator } from '../auth/token-auth.js';
import { DatabaseUnavailableError } from '../db/index.js';
import { addLogContext, logLine } from '../log.js';
import type { KeyCheck, V1Context, V1Env } from './context.js';
import { ApiError } from './errors.js';
import { clientOf } from './session.js';

export interface V1RateLimit {
  readonly limiter: RateLimiter;
  /** The same authenticator the routes use, so the check made here is the one they reuse. */
  readonly tokens: TokenAuthenticator;
}

function headersOf(decision: RateLimitDecision): Record<string, string> {
  const headers = rateLimitHeaders(decision);
  if (!decision.allowed) headers['retry-after'] = String(decision.retryAfterSeconds);
  return headers;
}

// The last match is the route that would have answered; this middleware
// itself is matched first.
function routeOf(c: V1Context): string {
  return routePath(c, -1);
}

async function decide(o: V1RateLimit, c: V1Context): Promise<RateLimitDecision> {
  const authorization = c.req.header('authorization');
  // Only a header shaped like an API key is checked here. Anything else, an
  // embed token or plain junk, is counted by address and authenticated by the
  // route as before, so the widget's calls are not logged as refused keys.
  if (authorization !== undefined && presentsApiKey(authorization)) {
    const origin = c.req.header('origin') ?? null;
    const result = await o.tokens.authenticate({ authorization, origin }, c.get('requestId'));
    const check: KeyCheck = { tokens: o.tokens, authorization, origin, result };
    c.set('keyCheck', check);
    if (result.ok) {
      const { tenant } = result;
      addLogContext({ principalId: tenant.principalId, projectId: tenant.projectId });
      return o.limiter.forKey(tenant.tokenId);
    }
  }
  return o.limiter.forAddress(clientOf(c));
}

export function rateLimitMiddleware(
  o: V1RateLimit,
  log: (line: string) => void,
): MiddlewareHandler<V1Env> {
  return async (c, next) => {
    const requestId = c.get('requestId');
    let decision: RateLimitDecision;
    try {
      decision = await decide(o, c);
    } catch (error) {
      if (!(error instanceof DatabaseUnavailableError)) throw error;
      log(logLine('v1_rate_limit_failed', { requestId, route: routeOf(c), reason: error.reason }));
      await next();
      return;
    }
    const headers = headersOf(decision);
    if (!decision.allowed) {
      log(
        logLine('v1_rate_limited', {
          requestId,
          route: routeOf(c),
          limit: decision.kind,
          retryAfterSeconds: decision.retryAfterSeconds,
        }),
      );
      throw new ApiError('RATE_LIMITED', 'Too many requests; try again shortly', { headers });
    }
    await next();
    for (const [name, value] of Object.entries(headers)) c.header(name, value);
  };
}
