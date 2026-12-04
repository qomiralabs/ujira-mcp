// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The fee rules against a plain reference over the whole amount range the
// chain can carry: the cap equals floor(total * bps / 10000), and whatever the
// terms say, the fee stays inside the mandate's cap, never pushes a payout
// past a limit the total alone fits, and splits over legs without a unit lost.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { I128_MAX, tokenAmount } from '../money/index.js';
import {
  allocateFee,
  chargeBlock,
  computeFee,
  feeCap,
  MAX_FEE_BPS,
  type FeeTerms,
} from './fees.js';

const usdc = (minor: bigint) => tokenAmount(minor, 'USDC', 'stellar');

const bps = fc.integer({ min: 0, max: MAX_FEE_BPS });
// The whole range, and the small amounts where rounding bites hardest.
const total = fc.oneof(
  fc.bigInt({ min: 1n, max: I128_MAX }),
  fc.bigInt({ min: 1n, max: 1_000_000n }),
);

const terms = fc
  .record({
    rateBps: bps,
    minimum: fc.bigInt({ min: 0n, max: 10n ** 12n }),
    span: fc.option(fc.bigInt({ min: 0n, max: 10n ** 12n })),
  })
  .map(({ rateBps, minimum, span }): FeeTerms => ({
    id: '00000000-0000-4000-8000-000000000001',
    version: 1,
    network: 'stellar:pubnet',
    rateBps,
    minimum: usdc(minimum),
    maximum: span === null ? null : usdc(minimum + span),
    validFrom: new Date(0),
  }));

describe('fee properties', () => {
  it('feeCap is floor(total * bps / 10000) everywhere', () => {
    fc.assert(
      fc.property(total, bps, (t, b) => feeCap(t, b) === (t * BigInt(b)) / 10_000n),
      { numRuns: 2000 },
    );
  });

  it('a fee never passes the mandate cap, and stays inside the terms when the cap allows', () => {
    fc.assert(
      fc.property(total, terms, bps, (t, ft, cap) => {
        // Totals the fee could push past i128 are refused by the chain anyway.
        fc.pre(t <= I128_MAX - 10n ** 13n);
        const quote = computeFee(usdc(t), ft, cap);
        const fee = quote.amount.amount;
        const capped = feeCap(t, cap);
        expect(fee >= 0n).toBe(true);
        expect(fee <= capped).toBe(true);
        if (quote.bound !== 'mandate_cap') {
          expect(fee >= ft.minimum.amount).toBe(true);
          if (ft.maximum !== null) expect(fee <= ft.maximum.amount).toBe(true);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('a fee never carries a payout past a limit that the total and fee are checked against', () => {
    const limits = fc.record({
      perPaymentCap: fc.bigInt({ min: 1n, max: 10n ** 15n }),
      totalBudget: fc.bigInt({ min: 1n, max: 10n ** 16n }),
      free: fc.bigInt({ min: 0n, max: 10n ** 16n }),
      spent: fc.bigInt({ min: 0n, max: 10n ** 15n }),
    });
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 15n }), terms, bps, limits, (t, ft, cap, l) => {
        const fee = computeFee(usdc(t), ft, cap).amount.amount;
        const config = {
          maxFeeBps: cap,
          limits: {
            totalBudget: l.totalBudget,
            perPaymentCap: l.perPaymentCap,
            perRecipientDailyCap: 0n,
            approvalThreshold: 0n,
            payoutTtlSeconds: 0n,
            expiresAt: 0n,
          },
        };
        const state = { spent: l.spent, pending: 0n, committed: 0n, free: l.free };
        if (chargeBlock(config, state, t, fee) === null) {
          expect(t + fee <= l.perPaymentCap).toBe(true);
          expect(t + fee <= l.totalBudget - l.spent).toBe(true);
          expect(t + fee <= l.free).toBe(true);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('leg shares add up to the fee exactly and never go below zero', () => {
    const legs = fc.array(fc.bigInt({ min: 1n, max: 10n ** 20n }), { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 18n }), legs, (fee, amounts) => {
        const shares = allocateFee(usdc(fee), amounts.map(usdc));
        expect(shares.reduce((sum, s) => sum + s.amount, 0n)).toBe(fee);
        expect(shares.every((s) => s.amount >= 0n)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
