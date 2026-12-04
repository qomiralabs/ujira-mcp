// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How the take rate reads in the console. Rates arrive as whole basis points
// and are turned into a percentage as text, so no rate is ever a float.

/** 90 as "0.90%", 5 as "0.05%", 100 as "1.00%". */
export function rateText(bps: number): string {
  if (!Number.isSafeInteger(bps) || bps < 0) return '';
  const digits = String(bps).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}%`;
}

const BOUND_WORDS: Readonly<Record<string, string>> = {
  rate: '',
  minimum: 'minimum fee',
  maximum: 'maximum fee',
  mandate_cap: "mandate's fee cap",
};

export interface FeeTermsApplied {
  readonly termsVersion: number;
  readonly rateBps: number;
  readonly bound: string;
}

/** "0.90%, terms v2", or with the rule that set it, "0.90%, minimum fee, terms v2". */
export function feeTermsText(terms: FeeTermsApplied | null | undefined): string {
  if (terms === null || terms === undefined) return 'No fee terms';
  const rule = Object.hasOwn(BOUND_WORDS, terms.bound) ? (BOUND_WORDS[terms.bound] ?? '') : '';
  const parts = [rateText(terms.rateBps), rule, `terms v${String(terms.termsVersion)}`];
  return parts.filter((part) => part !== '').join(', ');
}
