// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TOLERANCE_SECONDS,
  generateSigningSecret,
  signatureHeader,
  signPayload,
  verifyWebhookSignature,
} from './signing.js';

// Made fresh each run, so no secret shaped literal sits in the repository.
const SECRET = generateSigningSecret();
const OTHER = generateSigningSecret();
const BODY = '{"id":"evt","type":"payout.paid"}';
const NOW = 1_800_000_000;

describe('webhook signing', () => {
  it('valid signature verifies', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW })).toEqual({
      ok: true,
      timestamp: NOW,
    });
  });

  it('signs the timestamp and the body joined by a dot, as hex HMAC-SHA256', () => {
    const expected = createHmac('sha256', SECRET)
      .update(`${String(NOW)}.${BODY}`)
      .digest('hex');
    expect(signPayload(SECRET, NOW, BODY)).toBe(expected);
    expect(signatureHeader([SECRET], NOW, BODY)).toBe(`t=${String(NOW)},v1=${expected}`);
  });

  it('old timestamp is rejected, so a captured delivery cannot be replayed later', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    const later = NOW + DEFAULT_TOLERANCE_SECONDS + 1;
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: later })).toEqual({
      ok: false,
      reason: 'timestamp_out_of_range',
    });
  });

  it('a timestamp far in the future is rejected too', () => {
    const header = signatureHeader([SECRET], NOW + DEFAULT_TOLERANCE_SECONDS + 1, BODY);
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW }).ok).toBe(false);
  });

  it('a timestamp inside the tolerance verifies', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    const result = verifyWebhookSignature({
      header,
      body: BODY,
      secret: SECRET,
      now: NOW + DEFAULT_TOLERANCE_SECONDS,
    });
    expect(result.ok).toBe(true);
  });

  it('a changed body does not verify', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    expect(verifyWebhookSignature({ header, body: `${BODY} `, secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: 'no_match',
    });
  });

  it('a changed timestamp does not verify, so it cannot be moved forward', () => {
    const header = signatureHeader([SECRET], NOW, BODY).replace(
      `t=${String(NOW)}`,
      `t=${String(NOW + 10)}`,
    );
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW + 10 })).toEqual({
      ok: false,
      reason: 'no_match',
    });
  });

  it('another secret does not verify', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    expect(verifyWebhookSignature({ header, body: BODY, secret: OTHER, now: NOW }).ok).toBe(false);
  });

  it('during a rotation both secrets sign, and either verifies', () => {
    const header = signatureHeader([SECRET, OTHER], NOW, BODY);
    expect(header.split(',v1=')).toHaveLength(3);
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW }).ok).toBe(true);
    expect(verifyWebhookSignature({ header, body: BODY, secret: OTHER, now: NOW }).ok).toBe(true);
  });

  it('a receiver holding both secrets verifies with either', () => {
    const header = signatureHeader([OTHER], NOW, BODY);
    expect(
      verifyWebhookSignature({ header, body: BODY, secret: [SECRET, OTHER], now: NOW }).ok,
    ).toBe(true);
  });

  it.each([
    '',
    'v1=abc',
    't=abc,v1=00',
    `t=${String(NOW)}`,
    `t=${String(NOW)},v1=`,
    `t=${String(NOW)},v1=zz`,
    `t=${String(NOW)},t=${String(NOW)},v1=00`,
  ])('refuses the malformed header %j', (header) => {
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('ignores signature schemes it does not know, as a later version may add one', () => {
    const header = `${signatureHeader([SECRET], NOW, BODY)},v2=abcdef`;
    expect(verifyWebhookSignature({ header, body: BODY, secret: SECRET, now: NOW }).ok).toBe(true);
  });

  it('verifies a body given as bytes', () => {
    const header = signatureHeader([SECRET], NOW, BODY);
    expect(
      verifyWebhookSignature({ header, body: Buffer.from(BODY), secret: SECRET, now: NOW }).ok,
    ).toBe(true);
  });

  it('makes a new random secret every time, in the whsec_ form', () => {
    const a = generateSigningSecret();
    const b = generateSigningSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });
});
