// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Webhook signatures, checked over the exact bytes Self sent. Self's own
// verifier plugs in behind SelfWebhookVerifier; this HMAC verifier is the
// scheme used until recorded deliveries pin the real one. The header carries
// the send time and one or more signatures over `<time>.<raw body>`, so a
// delivery replayed after the tolerance fails even with a valid signature,
// and a secret can be rotated by accepting both for a while.

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SELF_SIGNATURE_HEADER = 'self-signature';

export type SignatureFailure = 'missing' | 'malformed' | 'stale' | 'mismatch';

export type SignatureCheck =
  { readonly ok: true } | { readonly ok: false; readonly reason: SignatureFailure };

/** Header names in lower case, as fetch and node both give them. */
export type WebhookHeaders = Readonly<Record<string, string | undefined>>;

export interface SelfWebhookVerifier {
  /** `nowSeconds` is whole seconds since the epoch. */
  verify(rawBody: Uint8Array, headers: WebhookHeaders, nowSeconds: number): SignatureCheck;
}

const HEADER = /^t=(\d{1,12})((?:,v1=[0-9a-f]{64}){1,4})$/;

export function selfSignature(secret: Uint8Array, time: number, rawBody: Uint8Array): string {
  return createHmac('sha256', secret)
    .update(`${String(time)}.`)
    .update(rawBody)
    .digest('hex');
}

/**
 * Accepts a delivery signed by any current secret within `toleranceSeconds`
 * of now, either way. Every given signature is compared with every secret's,
 * in constant time, so how far a forgery got is not something a caller can
 * time.
 */
export function hmacSelfWebhookVerifier(
  secrets: readonly Uint8Array[],
  toleranceSeconds: number,
): SelfWebhookVerifier {
  if (secrets.length === 0 || secrets.some((secret) => secret.length < 32)) {
    throw new RangeError('webhook secrets must be at least 32 bytes');
  }
  return {
    verify(rawBody, headers, nowSeconds) {
      const header = headers[SELF_SIGNATURE_HEADER];
      if (header === undefined || header === '') return { ok: false, reason: 'missing' };
      const match = HEADER.exec(header);
      if (match === null) return { ok: false, reason: 'malformed' };
      const time = Number(match[1]);
      if (Math.abs(time - nowSeconds) > toleranceSeconds) return { ok: false, reason: 'stale' };
      const given = (match[2] ?? '').split(',v1=').slice(1);
      const expected = secrets.map((secret) =>
        Buffer.from(selfSignature(secret, time, rawBody), 'hex'),
      );
      let valid = false;
      for (const signature of given) {
        const bytes = Buffer.from(signature, 'hex');
        for (const good of expected) {
          if (timingSafeEqual(bytes, good)) valid = true;
        }
      }
      return valid ? { ok: true } : { ok: false, reason: 'mismatch' };
    },
  };
}
