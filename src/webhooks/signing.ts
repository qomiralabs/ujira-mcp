// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How a delivery is signed, and how a receiver checks it. The signature covers
// the timestamp as well as the body, so a delivery someone captured cannot be
// sent again later: a receiver refuses a timestamp outside its tolerance, and
// moving the timestamp breaks the signature.
//
// The header is `t=<unix seconds>,v1=<hex>`, with one v1 per secret in use.
// While a rotated secret is still honoured both sign, so a receiver can move
// to the new secret without dropping a delivery. A scheme this code does not
// know is skipped rather than refused, so a later version can add one.
//
// The receiver's side is exported from the package, and docs/webhooks.md shows
// the same steps in a few lines for anyone not on Node.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'ujira-signature';
export const TIMESTAMP_HEADER = 'ujira-timestamp';
export const EVENT_ID_HEADER = 'ujira-event-id';
export const EVENT_TYPE_HEADER = 'ujira-event-type';
export const ATTEMPT_HEADER = 'ujira-delivery-attempt';

/** Five minutes either way: enough for clock drift and a slow hop, short enough to stop a replay. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

const SECRET_PREFIX = 'whsec_';
const SECRET_BYTES = 32;

/** A new signing secret. Shown to the person once; only its sealed form is kept. */
export function generateSigningSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString('base64url')}`;
}

/** The hex HMAC-SHA256 of `<timestamp>.<body>` under the whole secret string. */
export function signPayload(secret: string, timestamp: number, body: string | Buffer): string {
  return createHmac('sha256', secret)
    .update(`${String(timestamp)}.`)
    .update(body)
    .digest('hex');
}

/** The signature header for one delivery, signed by each secret in turn. */
export function signatureHeader(
  secrets: readonly string[],
  timestamp: number,
  body: string,
): string {
  return [
    `t=${String(timestamp)}`,
    ...secrets.map((secret) => `v1=${signPayload(secret, timestamp, body)}`),
  ].join(',');
}

export interface VerifyOptions {
  /** The UJIRA-Signature header as received. */
  readonly header: string;
  /** The raw body exactly as received, before any JSON parsing. */
  readonly body: string | Buffer;
  /** The endpoint's signing secret, or both while a rotation is under way. */
  readonly secret: string | readonly string[];
  readonly toleranceSeconds?: number;
  /** Unix seconds; the clock when left out. */
  readonly now?: number;
}

export type VerifyResult =
  | { readonly ok: true; readonly timestamp: number }
  | { readonly ok: false; readonly reason: 'malformed' | 'timestamp_out_of_range' | 'no_match' };

const HEX_SHA256 = /^[0-9a-f]{64}$/;

function parseHeader(header: string): { timestamp: number; signatures: string[] } | undefined {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return undefined;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (timestamp !== undefined || !/^\d{1,12}$/.test(value)) return undefined;
      timestamp = Number.parseInt(value, 10);
    } else if (key === 'v1') {
      if (!HEX_SHA256.test(value)) return undefined;
      signatures.push(value);
    }
  }
  if (timestamp === undefined || signatures.length === 0) return undefined;
  return { timestamp, signatures };
}

/** Checks a delivery's signature and its age. Every comparison takes the same time. */
export function verifyWebhookSignature(options: VerifyOptions): VerifyResult {
  const parsed = parseHeader(options.header);
  if (parsed === undefined) return { ok: false, reason: 'malformed' };
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(now - parsed.timestamp) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }
  const secrets = typeof options.secret === 'string' ? [options.secret] : options.secret;
  for (const secret of secrets) {
    const expected = Buffer.from(signPayload(secret, parsed.timestamp, options.body), 'hex');
    for (const signature of parsed.signatures) {
      if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
        return { ok: true, timestamp: parsed.timestamp };
      }
    }
  }
  return { ok: false, reason: 'no_match' };
}
