// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the funding panel works out from a /v1 mandate: the amount a person
// typed, and whether a mandate read back shows money added or taken back.
// Everything is bigint minor units from the server.

import { formatToken, parseAmount } from './money';
import type { TokenAmount, V1Mandate } from './v1Schemas';

export type AmountInput = { readonly minor: bigint } | { readonly error: string };

/** The typed amount in minor units, or what is wrong with it. */
export function amountInput(input: string, scale: number, most?: TokenAmount): AmountInput {
  const p = parseAmount(input, scale);
  if (!p.ok) return { error: p.error };
  const minor = BigInt(p.minor);
  if (minor === 0n) return { error: 'Enter more than zero.' };
  if (most !== undefined && minor > most.amount) {
    return { error: `The most you can take back now is ${formatToken(most)}.` };
  }
  return { minor };
}

// Held plus paid out only grows as money comes in, and only falls when the
// owner takes some back, so a payout made in the meantime cannot hide either.
function inAndOut(m: V1Mandate): bigint {
  return m.state.balance.amount + m.state.spent.amount;
}

/** True once the mandate read back shows `amount` added since `before`. */
export function showsFunded(before: V1Mandate, after: V1Mandate, amount: bigint): boolean {
  return inAndOut(after) >= inAndOut(before) + amount;
}

/** True once the mandate read back shows `amount` returned since `before`. */
export function showsTakenBack(before: V1Mandate, after: V1Mandate, amount: bigint): boolean {
  return inAndOut(after) <= inAndOut(before) - amount;
}

/** "Stellar testnet" for "stellar:testnet"; plain "Stellar" for the public network. */
export function networkName(network: string): string {
  const [chain, name] = network.split(':');
  if (chain !== 'stellar') return network;
  return name === undefined || name === 'pubnet' || name === 'mainnet' || name === 'public'
    ? 'Stellar'
    : `Stellar ${name}`;
}
