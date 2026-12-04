// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { tokenAmount, type TokenAmount } from '../money/index.js';
import {
  allocateFee,
  chargeBlock,
  computeFee,
  feeCap,
  FeeTermsError,
  MAX_FEE_BPS,
  type FeeTerms,
} from './fees.js';

const usdc = (minor: bigint): TokenAmount => tokenAmount(minor, 'USDC', 'stellar');
// One USDC at Stellar's seven decimals.
const UNIT = 10_000_000n;

function terms(over: Partial<FeeTerms> = {}): FeeTerms {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    version: 1,
    network: 'stellar:pubnet',
    rateBps: 90,
    minimum: usdc(0n),
    maximum: null,
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    ...over,
  };
}

interface EdgeCase {
  readonly total: string;
  readonly max_fee_bps: number;
  readonly fee_cap: string;
}

// The mandate contracts' own edge cases, copied unchanged, so this formula
// and theirs answer the same at every boundary they test.
const EDGES = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../test/fixtures/fee-cap-edges.json'), 'utf8'),
) as { readonly cases: readonly EdgeCase[] };

describe('feeCap', () => {
  it.each(EDGES.cases)(
    'matches the contract for total $total at $max_fee_bps bps',
    ({ total, max_fee_bps, fee_cap }) => {
      expect(feeCap(BigInt(total), max_fee_bps)).toBe(BigInt(fee_cap));
    },
  );

  it('rounds down, in the principal favour', () => {
    // 9999 at 90 bps is 89.991, so 89.
    expect(feeCap(9_999n, 90)).toBe(89n);
    expect(feeCap(10_000n, 90)).toBe(90n);
    expect(feeCap(111n, 90)).toBe(0n);
    expect(feeCap(112n, 90)).toBe(1n);
  });

  it.each([-1, 101, 1.5, Number.NaN])('refuses a rate of %s', (bps) => {
    expect(() => feeCap(10_000n, bps)).toThrow(FeeTermsError);
  });

  it('refuses a negative total', () => {
    expect(() => feeCap(-1n, 10)).toThrow(FeeTermsError);
  });
});

describe('computeFee', () => {
  it('charges nothing when the project has no terms', () => {
    const quote = computeFee(usdc(100n * UNIT), null, 100);
    expect(quote.amount).toEqual(usdc(0n));
    expect(quote.terms).toBeNull();
    expect(quote.bound).toBeNull();
    expect(quote.mandateMaxFeeBps).toBe(100);
  });

  it('charges nothing under zero terms, and still names them', () => {
    const zero = terms({ rateBps: 0 });
    const quote = computeFee(usdc(100n * UNIT), zero, 100);
    expect(quote.amount).toEqual(usdc(0n));
    expect(quote.terms).toBe(zero);
    expect(quote.bound).toBe('rate');
  });

  it('applies the rate, rounded down', () => {
    // 12.3456789 USDC at 90 bps is 0.111111110 USDC, so 1111111 minor units.
    const quote = computeFee(usdc(123_456_789n), terms(), 100);
    expect(quote.amount).toEqual(usdc(1_111_111n));
    expect(quote.bound).toBe('rate');
  });

  describe('the minimum', () => {
    const min = terms({ minimum: usdc(UNIT / 10n) });

    it('raises a fee below it', () => {
      // 1 USDC at 90 bps is 0.009, below the 0.1 minimum. A 100 bps cap
      // would take it back to 0.01, so no cap is read here.
      const quote = computeFee(usdc(UNIT), min, null);
      expect(quote.amount).toEqual(usdc(UNIT / 10n));
      expect(quote.bound).toBe('minimum');
    });

    it('leaves a fee exactly at it to the rate', () => {
      // 0.1 / 0.009 of a unit: 11.1111112 USDC gives 0.1000000008, floored to 0.1.
      const quote = computeFee(usdc(111_111_112n), min, 100);
      expect(quote.amount).toEqual(usdc(UNIT / 10n));
      expect(quote.bound).toBe('rate');
    });

    it('leaves a fee one unit above it alone', () => {
      // The first total whose rate part is 0.1000001: 111.1111223 USDC.
      const quote = computeFee(usdc(111_111_223n), min, 100);
      expect(quote.amount).toEqual(usdc(UNIT / 10n + 1n));
      expect(quote.bound).toBe('rate');
    });
  });

  describe('the maximum', () => {
    const max = terms({ maximum: usdc(5n * UNIT) });

    it('lowers a fee above it', () => {
      // 1000 USDC at 90 bps is 9 USDC, above the 5 USDC maximum.
      const quote = computeFee(usdc(1_000n * UNIT), max, 100);
      expect(quote.amount).toEqual(usdc(5n * UNIT));
      expect(quote.bound).toBe('maximum');
    });

    it('leaves a fee exactly at it to the rate', () => {
      // 5 / 0.009 USDC: 555.5555556 gives 5.0000000004, floored to 5.
      const quote = computeFee(usdc(5_555_555_556n), max, 100);
      expect(quote.amount).toEqual(usdc(5n * UNIT));
      expect(quote.bound).toBe('rate');
    });

    it('wins over the minimum when both apply, which equal terms make exact', () => {
      const flat = terms({ minimum: usdc(UNIT), maximum: usdc(UNIT) });
      expect(computeFee(usdc(2n * UNIT), flat, null).amount).toEqual(usdc(UNIT));
      expect(computeFee(usdc(10_000n * UNIT), flat, null).amount).toEqual(usdc(UNIT));
    });
  });

  describe("the mandate's cap", () => {
    it('lowers a rate above it', () => {
      const quote = computeFee(usdc(100n * UNIT), terms({ rateBps: 90 }), 50);
      expect(quote.amount).toEqual(usdc(feeCap(100n * UNIT, 50)));
      expect(quote.bound).toBe('mandate_cap');
      expect(quote.mandateMaxFeeBps).toBe(50);
    });

    it('wins over the minimum, so the fee never passes what the principal allowed', () => {
      const quote = computeFee(usdc(UNIT), terms({ minimum: usdc(UNIT) }), 100);
      expect(quote.amount).toEqual(usdc(UNIT / 100n));
      expect(quote.bound).toBe('mandate_cap');
    });

    it('takes every fee to zero at a cap of zero', () => {
      const quote = computeFee(usdc(UNIT), terms({ minimum: usdc(1n) }), 0);
      expect(quote.amount).toEqual(usdc(0n));
      expect(quote.bound).toBe('mandate_cap');
    });

    it('is not applied when the chain was not read', () => {
      const quote = computeFee(usdc(UNIT), terms({ minimum: usdc(UNIT) }), null);
      expect(quote.amount).toEqual(usdc(UNIT));
      expect(quote.mandateMaxFeeBps).toBeNull();
    });
  });

  it('refuses terms in another token', () => {
    const fiatLike = { ...usdc(0n), asset: 'EURC' } as unknown as TokenAmount;
    expect(() => computeFee(usdc(UNIT), terms({ minimum: fiatLike }), 100)).toThrow(FeeTermsError);
  });

  it('refuses a maximum below the minimum', () => {
    const bad = terms({ minimum: usdc(2n), maximum: usdc(1n) });
    expect(() => computeFee(usdc(UNIT), bad, 100)).toThrow(FeeTermsError);
  });

  it.each([-1, MAX_FEE_BPS + 1])('refuses a rate of %s', (rateBps) => {
    expect(() => computeFee(usdc(UNIT), terms({ rateBps }), 100)).toThrow(FeeTermsError);
  });

  it('refuses a cap outside the contract domain', () => {
    expect(() => computeFee(usdc(UNIT), terms(), 101)).toThrow(FeeTermsError);
  });

  it('refuses a zero total', () => {
    expect(() => computeFee(usdc(0n), terms(), 100)).toThrow(FeeTermsError);
  });
});

describe('allocateFee', () => {
  it('gives a single leg the whole fee', () => {
    expect(allocateFee(usdc(7n), [usdc(10n)])).toEqual([usdc(7n)]);
  });

  it('shares in proportion, rounded down, with the remainder on leg 0', () => {
    // 10 over 1:1:1 is 3.33 each, so 4, 3, 3.
    expect(allocateFee(usdc(10n), [usdc(1n), usdc(1n), usdc(1n)])).toEqual([
      usdc(4n),
      usdc(3n),
      usdc(3n),
    ]);
  });

  it('shares a zero fee as zeros', () => {
    expect(allocateFee(usdc(0n), [usdc(3n), usdc(5n)])).toEqual([usdc(0n), usdc(0n)]);
  });

  it('refuses legs that pay nothing or are in another token', () => {
    expect(() => allocateFee(usdc(1n), [])).toThrow(FeeTermsError);
    const other = { ...usdc(1n), asset: 'EURC' } as unknown as TokenAmount;
    expect(() => allocateFee(usdc(1n), [other])).toThrow(FeeTermsError);
  });
});

describe('chargeBlock', () => {
  const config = {
    maxFeeBps: 100,
    limits: {
      totalBudget: 500n * UNIT,
      perPaymentCap: 50n * UNIT,
      perRecipientDailyCap: 100n * UNIT,
      approvalThreshold: 20n * UNIT,
      payoutTtlSeconds: 86_400n,
      expiresAt: 1_900_000_000n,
    },
  };
  const state = { spent: 0n, pending: 0n, committed: 0n, free: 500n * UNIT };

  it('lets a charge that fits through', () => {
    expect(chargeBlock(config, state, 49n * UNIT, UNIT / 4n)).toBeNull();
  });

  it('counts the fee against the per payment cap: a total at the cap with any fee is refused', () => {
    expect(chargeBlock(config, state, 50n * UNIT, 0n)).toBeNull();
    expect(chargeBlock(config, state, 50n * UNIT, 1n)).toBe('PAYMENT_CAP_EXCEEDED');
  });

  it('counts the fee against the budget left', () => {
    const used = { ...state, spent: 460n * UNIT, committed: 10n * UNIT };
    expect(chargeBlock(config, used, 30n * UNIT, 0n)).toBeNull();
    expect(chargeBlock(config, used, 30n * UNIT, 1n)).toBe('BUDGET_EXCEEDED');
  });

  it('counts the fee against free funds', () => {
    const low = { ...state, free: 10n * UNIT };
    expect(chargeBlock(config, low, 10n * UNIT, 0n)).toBeNull();
    expect(chargeBlock(config, low, 10n * UNIT, 1n)).toBe('INSUFFICIENT_FUNDS');
  });

  it('refuses a fee above the fee cap first, as the contract does', () => {
    // 10 USDC at 100 bps caps the fee at 0.1 USDC.
    expect(chargeBlock(config, state, 10n * UNIT, UNIT / 10n)).toBeNull();
    expect(chargeBlock(config, state, 10n * UNIT, UNIT / 10n + 1n)).toBe('FEE_EXCEEDS_CAP');
    expect(chargeBlock({ ...config, maxFeeBps: 0 }, state, 50n * UNIT, 1n)).toBe('FEE_EXCEEDS_CAP');
  });
});
