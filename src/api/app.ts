// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The public API at /v1. Every answer, success or failure, carries
// Ujira-Request-Id, and every failure is the one error envelope, so a client
// never has to tell a framework's default page from ours.
//
// Log lines name the request id, the matched route pattern and the error
// class. Never the raw path, a header, a body or an error message, since
// any of those can carry a key or a person's data.

import { randomUUID } from 'node:crypto';

import { Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';

import { DatabaseUnavailableError } from '../db/index.js';
import { FeeSponsorCapError } from '../payouts/errors.js';
import { bodyGuard, MAX_BODY_BYTES } from './body.js';
import { REQUEST_ID_HEADER, type V1Context, type V1Env } from './context.js';
import { ApiError, envelope, type ApiErrorCode, type ErrorDetail } from './errors.js';
import { buildOpenApi, type OpenApiDocument, type OpenApiInfo } from './openapi.js';
import { honoPath, type Route } from './route.js';
import { rateLimitMiddleware, type V1RateLimit } from './rate-limit.js';
import { openApiRoute, pingRoute } from './routes/meta.js';

export interface V1AppOptions {
  /** Routes beyond the built in ping and OpenAPI ones. */
  readonly routes?: readonly Route[];
  readonly log?: (line: string) => void;
  readonly maxBodyBytes?: number;
  readonly info?: OpenApiInfo;
  /**
   * Paths, as Hono patterns, that a page on another origin may call: the
   * embed widget's. Their CORS preflight is answered here. Whether a page may
   * read the answer is each route's decision, through `corsOrigin`, or for a
   * refusal no route made, `refusalOrigin`'s.
   */
  readonly crossOrigin?: readonly string[];
  /**
   * For a refusal on a cross origin path that no route decided on, such as
   * the rate limit's: the page origin that may read it, or undefined. Without
   * it the page sees no answer at all, only a network error.
   */
  readonly refusalOrigin?: (c: V1Context) => Promise<string | undefined>;
  /**
   * Limits every request, matched or not, except the preflights of the
   * `crossOrigin` paths. Left out only where there is no database to keep
   * buckets in, which also means no route that needs one.
   */
  readonly rateLimit?: V1RateLimit;
}

/** What the widget sends: its token, and JSON. No cookie ever goes with it. */
const PREFLIGHT_HEADERS: Readonly<Record<string, string>> = {
  // A preflight carries no credential, so answering any page with it reveals nothing.
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST',
  'access-control-allow-headers': 'authorization, content-type, accept',
  'access-control-max-age': '600',
};

// A browser hides every other header from a page on another origin. The
// widget needs Retry-After to say how long to wait, and the request id is
// the reference a person quotes.
const EXPOSED_HEADERS = [
  'Retry-After',
  REQUEST_ID_HEADER,
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
].join(', ');

export interface V1App {
  readonly app: Hono<V1Env>;
  readonly routes: readonly Route[];
  readonly document: OpenApiDocument;
}

export const DEFAULT_INFO: OpenApiInfo = {
  title: 'UJIRA API',
  version: '1',
  description:
    'Mandate bound payouts on Stellar. Amounts are integer minor units as decimal strings, with an explicit asset, network and scale.',
};

/** Hono's own exceptions, mapped onto our codes so none of its default bodies leak out. */
function codeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'INVALID_REQUEST';
    case 404:
      return 'NOT_FOUND';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    default:
      return 'INTERNAL';
  }
}

const FIXED_MESSAGE: Partial<Record<ApiErrorCode, string>> = {
  INVALID_REQUEST: 'The request is not valid',
  NOT_FOUND: 'No such route',
  PAYLOAD_TOO_LARGE: 'The request body is too large',
  UNSUPPORTED_MEDIA_TYPE: 'Request bodies must be application/json',
  INTERNAL: 'Internal error',
};

function errorResponse(
  c: V1Context,
  code: ApiErrorCode,
  status: number,
  message: string,
  details?: readonly ErrorDetail[],
  headers: Readonly<Record<string, string>> = {},
  reason?: string,
): Response {
  // Set by the first middleware, before anything that can fail.
  const requestId = c.get('requestId');
  return new Response(JSON.stringify(envelope(code, message, requestId, details, reason)), {
    status,
    headers: {
      ...headers,
      'content-type': 'application/json; charset=utf-8',
      [REQUEST_ID_HEADER]: requestId,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** Long enough for a pooler to recycle a connection or a failover to finish. */
const DB_RETRY_AFTER_SECONDS = '5';

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'NonError';
}

export function createV1App(options: V1AppOptions = {}): V1App {
  const log = options.log ?? (() => undefined);
  const routes: readonly Route[] = [
    pingRoute,
    // Only called per request, long after the document below exists.
    openApiRoute(() => document),
    ...(options.routes ?? []),
  ];
  // Built once at start: a route that cannot be documented stops the server
  // from starting instead of failing the first time someone asks.
  const document = buildOpenApi(routes, options.info ?? DEFAULT_INFO, {
    everyRoute: options.rateLimit === undefined ? [] : ['RATE_LIMITED'],
  });

  const app = new Hono<V1Env>();

  app.use(async (c, next) => {
    const env = c.env as V1Env['Bindings'] | undefined;
    const requestId = env?.requestId ?? randomUUID();
    c.set('requestId', requestId);
    await next();
    c.header(REQUEST_ID_HEADER, requestId);
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    // After the answer, whatever it was, including an error: the widget has
    // to read a refusal of its token to say the link lapsed.
    const allowed = c.get('corsOrigin');
    if (allowed !== undefined) {
      c.header('access-control-allow-origin', allowed);
      c.header('access-control-expose-headers', EXPOSED_HEADERS);
      c.header('vary', 'Origin');
    }
  });
  // Outside the rate limit and the body guard, so a refusal either makes is
  // already an answer by the time it is seen here.
  const refusalOrigin = options.refusalOrigin;
  if (refusalOrigin !== undefined) {
    const readableRefusal: MiddlewareHandler<V1Env> = async (c, next) => {
      await next();
      // A preflight answers every page alike, and a route that checked the
      // token has already said which page may read it, if any.
      if (c.req.method === 'OPTIONS' || c.res.status < 400 || c.get('corsChecked') === true) {
        return;
      }
      const origin = await refusalOrigin(c);
      if (origin !== undefined) c.set('corsOrigin', origin);
    };
    for (const path of options.crossOrigin ?? []) app.use(path, readableRefusal);
  }
  // Ahead of the rate limit. A browser drops the request behind a preflight
  // that is not a 2xx, so a limited preflight would leave the widget no
  // readable refusal at all. Answering one is fixed headers and no store, so
  // the exemption gives nobody a way to load the database, and the request
  // the browser sends next is still limited.
  for (const path of options.crossOrigin ?? []) {
    app.options(path, (c) => c.body(null, 204, { ...PREFLIGHT_HEADERS }));
  }
  // Before the body guard, so even a refused oversized body spends a token.
  if (options.rateLimit !== undefined) app.use(rateLimitMiddleware(options.rateLimit, log));
  app.use(bodyGuard(options.maxBodyBytes ?? MAX_BODY_BYTES));

  for (const route of routes) {
    const methods = [route.method, ...(route.alsoMounted ?? [])].map((m) => m.toUpperCase());
    app.on(methods, honoPath(route.path), (c) => route.run(c));
  }

  app.notFound((c) => errorResponse(c, 'NOT_FOUND', 404, 'No such route'));

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      return errorResponse(
        c,
        error.code,
        error.status,
        error.message,
        error.details,
        error.headers,
        error.reason,
      );
    }
    if (error instanceof DatabaseUnavailableError) {
      // An outage, not a bug: the caller may retry, and nothing was half done
      // because every write runs in one transaction.
      log(
        `event=v1_db_unavailable requestId=${c.get('requestId')} route=${routePath(c)} reason=${error.reason}`,
      );
      return errorResponse(c, 'DB_UNAVAILABLE', 503, 'The service is busy; try again shortly', [], {
        'retry-after': DB_RETRY_AFTER_SECONDS,
      });
    }
    // Any route that relays a principal signed transaction can hit the daily
    // fee cap, so it is answered here once rather than in each of them.
    if (error instanceof FeeSponsorCapError) {
      return errorResponse(
        c,
        'RATE_LIMITED',
        429,
        error.message,
        undefined,
        { 'retry-after': String(error.retryAfterSeconds) },
        error.reason,
      );
    }
    if (error instanceof HTTPException) {
      const code = codeForStatus(error.status);
      const status = code === 'INTERNAL' ? 500 : error.status;
      return errorResponse(c, code, status, FIXED_MESSAGE[code] ?? 'Internal error');
    }
    log(
      `event=v1_internal_error requestId=${c.get('requestId')} route=${routePath(c)} error=${errorName(error)}`,
    );
    return errorResponse(c, 'INTERNAL', 500, 'Internal error');
  });

  return { app, routes, document };
}
