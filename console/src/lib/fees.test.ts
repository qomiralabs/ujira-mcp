// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { feeTermsText, rateText } from './fees';

describe('rateText', () => {
  it.each([
    [0, '0.00%'],
    [5, '0.05%'],
    [25, '0.25%'],
    [90, '0.90%'],
    [100, '1.00%'],
  ])('shows %i bps as %s', (bps, text) => {
    expect(rateText(bps)).toBe(text);
  });

  it('shows nothing for a rate that is not whole basis points', () => {
    expect(rateText(1.5)).toBe('');
    expect(rateText(-1)).toBe('');
  });
});

describe('feeTermsText', () => {
  it('names the rate and the version, and the rule when it was not the rate', () => {
    expect(feeTermsText({ termsVersion: 2, rateBps: 90, bound: 'rate' })).toBe('0.90%, terms v2');
    expect(feeTermsText({ termsVersion: 1, rateBps: 70, bound: 'mandate_cap' })).toBe(
      "0.70%, mandate's fee cap, terms v1",
    );
    expect(feeTermsText({ termsVersion: 3, rateBps: 50, bound: 'minimum' })).toBe(
      '0.50%, minimum fee, terms v3',
    );
  });

  it('says so when there were no terms, and ignores a rule it does not know', () => {
    expect(feeTermsText(null)).toBe('No fee terms');
    expect(feeTermsText(undefined)).toBe('No fee terms');
    expect(feeTermsText({ termsVersion: 1, rateBps: 10, bound: '__proto__' })).toBe(
      '0.10%, terms v1',
    );
  });
});
