// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sends one delivery. The host is resolved and checked first (address-guard),
// and the connection goes to the address that passed, so the name cannot
// resolve somewhere else between the check and the connect. TLS still checks
// the certificate against the name in the URL.
//
// What a receiver can make this do is bounded: one POST, no redirect followed
// (a 3xx is a failed attempt like any other non 2xx), one deadline for the
// whole exchange, response headers of at most 16 KB, and a body read only up
// to a small cap and then dropped. Only the status code is kept; whatever the
// receiver wrote never reaches the database or a log.

import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';

import {
  parseWebhookUrl,
  resolvePublic,
  RESOLVE_TIMEOUT_MS,
  WebhookUrlError,
  type ResolvedAddress,
  type Resolver,
  type UrlRefusal,
} from './address-guard.js';

/** The whole exchange, connect to last byte read. A receiver should answer at once and work later. */
export const DELIVERY_TIMEOUT_MS = 10_000;

/** How much of a response body is read before the connection is dropped. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;

export const USER_AGENT = 'UJIRA-Webhooks/1.0';

export type SendFailure =
  UrlRefusal | 'TIMEOUT' | 'ABORTED' | 'CONNECTION_FAILED' | 'TLS_FAILED' | 'RESPONSE_INVALID';

export type SendResult =
  | {
      readonly kind: 'answered';
      readonly status: number;
      readonly durationMs: number;
      /** The receiver wrote more than the cap and the rest was not read. */
      readonly truncated: boolean;
    }
  | { readonly kind: 'failed'; readonly code: SendFailure; readonly durationMs: number };

export interface DeliveryRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface WebhookSender {
  send(request: DeliveryRequest, signal?: AbortSignal): Promise<SendResult>;
}

export interface SenderOptions {
  readonly resolver?: Resolver;
  readonly timeoutMs?: number;
  readonly resolveTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Plain http, for a local receiver in development only. */
  readonly allowHttp?: boolean;
  /** Which addresses are refused; every non public one unless a test says otherwise. */
  readonly blocked?: (address: string) => boolean;
  readonly now?: () => number;
}

const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'EADDRNOTAVAIL',
  'ECONNABORTED',
]);

const TLS_CODE =
  /^(?:ERR_TLS|ERR_SSL|ERR_OSSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/;

function codeOf(error: unknown): string {
  const code: unknown = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

function failureOf(error: unknown, deadline: AbortSignal, caller?: AbortSignal): SendFailure {
  if (deadline.aborted) return 'TIMEOUT';
  if (caller?.aborted === true) return 'ABORTED';
  const code = codeOf(error);
  if (CONNECTION_CODES.has(code)) return 'CONNECTION_FAILED';
  if (TLS_CODE.test(code)) return 'TLS_FAILED';
  if (code.startsWith('HPE_')) return 'RESPONSE_INVALID';
  return 'CONNECTION_FAILED';
}

// Hands the connection the one address that was checked. Node asks for every
// address when it races IPv4 and IPv6, and for one otherwise.
function pinnedLookup(pinned: ResolvedAddress): LookupFunction {
  return (_hostname: string, options: unknown, callback: unknown) => {
    const done = callback as (
      error: Error | null,
      address: string | readonly { address: string; family: number }[],
      family?: number,
    ) => void;
    if ((options as { all?: boolean } | undefined)?.all === true) {
      done(null, [{ address: pinned.address, family: pinned.family }]);
    } else {
      done(null, pinned.address, pinned.family);
    }
  };
}

export function createWebhookSender(options: SenderOptions = {}): WebhookSender {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;

  return {
    async send(request, signal) {
      const started = now();
      const elapsed = (): number => Math.max(0, now() - started);
      let url: URL;
      let pinned: ResolvedAddress;
      try {
        url = parseWebhookUrl(request.url, { allowHttp: options.allowHttp === true });
        pinned = await resolvePublic(
          url,
          options.resolver,
          options.resolveTimeoutMs ?? RESOLVE_TIMEOUT_MS,
          options.blocked,
        );
      } catch (error) {
        if (error instanceof WebhookUrlError) {
          return { kind: 'failed', code: error.code, durationMs: elapsed() };
        }
        throw error;
      }

      const deadline = AbortSignal.timeout(timeoutMs);
      const both = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const transport = url.protocol === 'https:' ? https : http;

      return new Promise<SendResult>((resolve) => {
        let settled = false;
        const settle = (result: SendResult): void => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        const outgoing = transport.request(
          {
            protocol: url.protocol,
            hostname,
            ...(url.port === '' ? {} : { port: Number.parseInt(url.port, 10) }),
            path: `${url.pathname}${url.search}`,
            method: 'POST',
            headers: {
              ...request.headers,
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(request.body)),
              'user-agent': USER_AGENT,
            },
            // One connection per delivery, never a pooled one another delivery reused.
            agent: false,
            lookup: pinnedLookup(pinned),
            signal: both,
            maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
          },
          (response) => {
            const status = response.statusCode ?? 0;
            let read = 0;
            const answered = (truncated: boolean): void => {
              settle({ kind: 'answered', status, durationMs: elapsed(), truncated });
            };
            response.on('data', (chunk: Buffer) => {
              read += chunk.length;
              if (read > maxBytes) {
                answered(true);
                response.destroy();
              }
            });
            response.on('end', () => {
              answered(false);
            });
            // The status is already in hand; a body cut short does not change it.
            response.on('error', () => {
              answered(false);
            });
            response.on('close', () => {
              answered(false);
            });
          },
        );
        outgoing.on('error', (error) => {
          settle({
            kind: 'failed',
            code: failureOf(error, deadline, signal),
            durationMs: elapsed(),
          });
        });
        outgoing.end(request.body);
      });
    },
  };
}
