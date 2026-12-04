// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The take rate: what UJIRA charges on a payout, on top of what the recipient
// receives. It travels to the mandate as the request's one fee, which the
// contract pays to its fee address last in the same execute as the legs, so
// the fee and the payout land together or not at all.
//
// The fee is worked out once, from the project's fee terms in force when the
// payout is quoted or created, and stored with the payout. The worker sends
// the stored fee, so what a quote showed is what settles, and new terms never
// reach a payout that already exists.
//
// Rounding is down, at every step. The rate part uses the contract's own fee
// cap expression, so the most the terms can ask and the most the mandate takes
// are computed the same way and can never disagree by a unit. The principal's
// mandate has the last word: its max_fee_bps bounds the fee even when the
// terms' minimum asks for more.

import type { MandateConfigView, MandateStateView } from '../chain/types.js';
import { tokenAmount, type TokenAmount } from '../money/index.js';

/** The contract's ceiling on any mandate's fee rate, in basis points. */
export const MAX_FEE_BPS = 100;

const BPS = 10_000n;

/** The project's fee terms for one settlement token, one version of them. */
export interface FeeTerms {
  readonly id: string;
  // Counts up from 1 per project and token; a new version is a new row.
  readonly version: number;
  readonly network: string;
  readonly rateBps: number;
  // Per payout, in the token's minor units.
  readonly minimum: TokenAmount;
  // Null when the terms set no maximum.
  readonly maximum: TokenAmount | null;
  readonly validFrom: Date;
}

/**
 * Which rule decided the fee: the rate itself, the terms' minimum or maximum,
 * or the mandate's own fee cap, which wins over the others.
 */
export const FEE_BOUNDS = ['rate', 'minimum', 'maximum', 'mandate_cap'] as const;

export type FeeBound = (typeof FEE_BOUNDS)[number];

export interface FeeQuote {
  readonly amount: TokenAmount;
  // Null when the project has no terms for this token, and then no fee.
  readonly terms: FeeTerms | null;
  readonly bound: FeeBound | null;
  // The mandate's cap the fee was held to; null when the chain was not read.
  readonly mandateMaxFeeBps: number | null;
}

export class FeeTermsError extends Error {
  override readonly name = 'FeeTermsError';
}

function checkedBps(bps: number, what: string): bigint {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > MAX_FEE_BPS) {
    throw new FeeTermsError(`${what} must be a whole number of basis points from 0 to 100`);
  }
  return BigInt(bps);
}

/**
 * The contract's fee cap, in the exact form it computes it: floor(total * bps
 * / 10000), split so the product never forms. A bigint cannot overflow, but
 * the same expression keeps the two provably equal at every total.
 */
export function feeCap(total: bigint, bps: number): bigint {
  if (total < 0n) throw new FeeTermsError('a fee is worked out on a total of zero or more');
  const rate = checkedBps(bps, 'the rate');
  return (total / BPS) * rate + ((total % BPS) * rate) / BPS;
}

function sameUnit(a: TokenAmount, b: TokenAmount): boolean {
  // Read as plain strings, so the check still holds once the token table
  // has a second token or chain.
  const [assetA, assetB, chainA, chainB]: string[] = [a.asset, b.asset, a.chain, b.chain];
  return assetA === assetB && chainA === chainB && a.scale === b.scale;
}

/** Refuses terms that could never be applied as written. */
export function checkTerms(terms: FeeTerms): void {
  checkedBps(terms.rateBps, 'the rate');
  if (terms.minimum.amount < 0n) throw new FeeTermsError('the minimum fee cannot be negative');
  if (terms.maximum !== null) {
    if (!sameUnit(terms.minimum, terms.maximum)) {
      throw new FeeTermsError('the minimum and maximum fee must be in one token');
    }
    if (terms.maximum.amount < terms.minimum.amount) {
      throw new FeeTermsError('the maximum fee cannot be below the minimum');
    }
  }
}

/**
 * The fee on a payout of `total`, under `terms` and the mandate's cap.
 *
 * With no terms there is no fee. Otherwise the rate part is rounded down, then
 * raised to the minimum, then lowered to the maximum, and last lowered to the
 * mandate's cap when it is known. A fee exactly at the minimum or maximum is
 * reported as decided by the rate, since neither clamp moved it.
 */
export function computeFee(
  total: TokenAmount,
  terms: FeeTerms | null,
  mandateMaxFeeBps: number | null,
): FeeQuote {
  if (total.amount < 1n) throw new FeeTermsError('a payout total is above zero');
  if (mandateMaxFeeBps !== null) checkedBps(mandateMaxFeeBps, 'the cap');
  const capBps = mandateMaxFeeBps;
  const zero = tokenAmount(0n, total.asset, total.chain);
  if (terms === null) return { amount: zero, terms: null, bound: null, mandateMaxFeeBps: capBps };
  checkTerms(terms);
  if (!sameUnit(terms.minimum, total)) {
    throw new FeeTermsError("the fee terms are not in the payout's token");
  }

  let fee = feeCap(total.amount, terms.rateBps);
  let bound: FeeBound = 'rate';
  if (fee < terms.minimum.amount) {
    fee = terms.minimum.amount;
    bound = 'minimum';
  }
  if (terms.maximum !== null && fee > terms.maximum.amount) {
    fee = terms.maximum.amount;
    bound = 'maximum';
  }
  if (capBps !== null) {
    const cap = feeCap(total.amount, capBps);
    if (fee > cap) {
      fee = cap;
      bound = 'mandate_cap';
    }
  }
  return {
    amount: tokenAmount(fee, total.asset, total.chain),
    terms,
    bound,
    mandateMaxFeeBps: capBps,
  };
}

/**
 * Each leg's share of the fee, for the receipt's per leg view: in proportion
 * to the leg's amount, rounded down, with the remainder on leg 0, the leg
 * that already carries the payout's own rounding remainder. The shares add up
 * to the fee exactly.
 */
export function allocateFee(
  fee: TokenAmount,
  legs: readonly TokenAmount[],
): readonly TokenAmount[] {
  const total = legs.reduce((sum, leg) => sum + leg.amount, 0n);
  if (legs.length === 0 || total < 1n) {
    throw new FeeTermsError('a fee is shared over legs that pay something');
  }
  if (legs.some((leg) => !sameUnit(leg, fee))) {
    throw new FeeTermsError("a leg is not in the fee's token");
  }
  const shares = legs.map((leg) => (fee.amount * leg.amount) / total);
  const remainder = fee.amount - shares.reduce((sum, share) => sum + share, 0n);
  return shares.map((share, index) =>
    tokenAmount(index === 0 ? share + remainder : share, fee.asset, fee.chain),
  );
}

/**
 * The first mandate limit a payout and its fee together would break, by the
 * spec error the contract refuses it with, in the contract's own order; null
 * when the charge fits. The mandate counts `total + fee` against its fee cap,
 * per payment cap, budget and free funds, so a fee can never carry a payout
 * past a limit the total alone fits inside. The daily cap counts the total
 * only, so it is left to the chain.
 */
export function chargeBlock(
  config: Pick<MandateConfigView, 'limits' | 'maxFeeBps'>,
  state: Pick<MandateStateView, 'spent' | 'pending' | 'committed' | 'free'>,
  total: bigint,
  fee: bigint,
): string | null {
  const charged = total + fee;
  if (fee > feeCap(total, config.maxFeeBps)) return 'FEE_EXCEEDS_CAP';
  if (charged > config.limits.perPaymentCap) return 'PAYMENT_CAP_EXCEEDED';
  const reserved = state.spent + state.pending + state.committed;
  if (charged > config.limits.totalBudget - reserved) return 'BUDGET_EXCEEDED';
  if (charged > state.free) return 'INSUFFICIENT_FUNDS';
  return null;
}
