// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { amountInput, networkName, showsFunded, showsTakenBack } from './funding';
import type { TokenAmount, V1Mandate } from './v1Schemas';

const usdc = (amount: bigint): TokenAmount => ({
  amount,
  asset: 'USDC',
  network: 'stellar:testnet',
  scale: 7,
});
const UNIT = 10_000_000n;

function mandate(balance: bigint, spent = 0n): V1Mandate {
  return {
    id: 'm1',
    name: 'Grants',
    contractId: 'C'.padEnd(56, 'A'),
    network: 'stellar:testnet',
    asset: 'USDC',
    status: 'active',
    depositAddress: 'C'.padEnd(56, 'A'),
    createdAt: '2026-11-01T00:00:00.000Z',
    config: {
      principal: 'G'.padEnd(56, 'A'),
      agents: [],
      approvers: [],
      approvalsRequired: 1,
      executors: [],
      limits: {
        totalBudget: usdc(1_000n * UNIT),
        perPaymentCap: usdc(100n * UNIT),
        perRecipientDailyCap: usdc(200n * UNIT),
        approvalThreshold: usdc(50n * UNIT),
        payoutTtlSeconds: 86_400,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    },
    state: {
      balance: usdc(balance),
      committed: usdc(0n),
      spent: usdc(spent),
      pending: usdc(0n),
      free: usdc(balance),
      paused: false,
      revoked: false,
      expired: false,
    },
  };
}

describe('the typed amount', () => {
  it('reads decimals into minor units at the mandate scale', () => {
    expect(amountInput('12.5', 7)).toEqual({ minor: 125_000_000n });
    expect(amountInput('1,000', 7)).toEqual({ minor: 10_000_000_000n });
  });

  it('refuses zero, junk and more decimals than the asset has', () => {
    expect(amountInput('0', 7)).toEqual({ error: 'Enter more than zero.' });
    expect(amountInput('', 7)).toEqual({ error: 'Enter an amount.' });
    expect(amountInput('ten', 7)).toEqual({
      error: 'Use digits and one decimal point, like 12.50.',
    });
    expect(amountInput('1.00000001', 7)).toEqual({ error: 'Use at most 7 decimal places.' });
  });

  it('caps a take back at what is free, to the last minor unit', () => {
    const free = usdc(25n * UNIT);
    expect(amountInput('25', 7, free)).toEqual({ minor: 25n * UNIT });
    expect(amountInput('25.0000001', 7, free)).toEqual({
      error: 'The most you can take back now is 25.00 USDC.',
    });
  });
});

describe('reading a funding change back', () => {
  it('waits until the added amount shows', () => {
    const before = mandate(10n * UNIT);
    expect(showsFunded(before, mandate(10n * UNIT), 5n * UNIT)).toBe(false);
    expect(showsFunded(before, mandate(15n * UNIT), 5n * UNIT)).toBe(true);
  });

  it('is not fooled by a payout that went out in the meantime', () => {
    const before = mandate(10n * UNIT);
    // Funded 5, and 3 was paid out: held is 12, not 15.
    expect(showsFunded(before, mandate(12n * UNIT, 3n * UNIT), 5n * UNIT)).toBe(true);
    // Not funded yet, and 3 was paid out.
    expect(showsFunded(before, mandate(7n * UNIT, 3n * UNIT), 5n * UNIT)).toBe(false);
  });

  it('waits until the amount taken back has left', () => {
    const before = mandate(10n * UNIT);
    expect(showsTakenBack(before, mandate(10n * UNIT), 4n * UNIT)).toBe(false);
    expect(showsTakenBack(before, mandate(6n * UNIT), 4n * UNIT)).toBe(true);
  });
});

describe('the network name', () => {
  it('names the Stellar network in words', () => {
    expect(networkName('stellar:testnet')).toBe('Stellar testnet');
    expect(networkName('stellar:pubnet')).toBe('Stellar');
    expect(networkName('stellar')).toBe('Stellar');
  });
});
