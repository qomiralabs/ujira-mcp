// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Whether forwarding accounts are offered, and the smallest deposit worth a
// sponsored forward. Off by default: each account holds about two XLM of the
// fee sponsor's in reserves for as long as it exists, so turning it on is a
// decision about the sponsor's balance, not a default.

import { z } from 'zod';

import { EngineError } from '../errors.js';

type Env = Readonly<Record<string, string | undefined>>;

/** One USDC at seven decimals: below it a forward's fee is a real share of the deposit. */
export const DEFAULT_FORWARDING_MINIMUM = 10_000_000n;

// i128 has at most 39 digits; the bound keeps BigInt off hostile input.
const minor = z
  .string()
  .regex(/^[1-9][0-9]{0,38}$/)
  .transform((s) => BigInt(s));

const schema = z.object({
  UJIRA_FORWARDING: z.enum(['on', 'off']).optional(),
  UJIRA_FORWARDING_MIN_AMOUNT: minor.optional(),
});

export type ForwardingSettings =
  { readonly enabled: false } | { readonly enabled: true; readonly minimum: bigint };

export function loadForwardingSettings(env: Env): ForwardingSettings {
  const present = Object.fromEntries(
    Object.keys(schema.shape).flatMap((k) =>
      env[k] === undefined || env[k] === '' ? [] : [[k, env[k]]],
    ),
  );
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(', ');
    throw new EngineError(
      'config_invalid',
      `${names}: UJIRA_FORWARDING is on or off, UJIRA_FORWARDING_MIN_AMOUNT a whole number of minor units above 0`,
    );
  }
  if (parsed.data.UJIRA_FORWARDING !== 'on') return { enabled: false };
  return {
    enabled: true,
    minimum: parsed.data.UJIRA_FORWARDING_MIN_AMOUNT ?? DEFAULT_FORWARDING_MINIMUM,
  };
}
