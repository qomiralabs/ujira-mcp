// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import {
  encodeAccountAddress,
  encodeContractAddress,
  encodeMuxedAddress,
  isAccountAddress,
  readWalletDestination,
} from './destination.js';

const KEY = new Uint8Array(32).fill(7);
const WALLET = encodeAccountAddress(KEY);
const ISSUER = encodeAccountAddress(new Uint8Array(32).fill(9));
const CONTRACT = encodeContractAddress(new Uint8Array(32).fill(3));

function problemOf(address: string, neverPayable: readonly string[] = [ISSUER]) {
  const read = readWalletDestination(address, neverPayable);
  return read.ok ? undefined : read.problem;
}

describe('reading a wallet destination', () => {
  it('encodes addresses the way Stellar spells them', () => {
    // The well known all zero account, so the encoder is not only checked
    // against the decoder it shares code with.
    expect(encodeAccountAddress(new Uint8Array(32))).toBe(`G${'A'.repeat(52)}WHF`);
    expect(WALLET).toMatch(/^G[A-Z2-7]{55}$/);
    expect(encodeMuxedAddress(KEY, 1n)).toMatch(/^M[A-Z2-7]{68}$/);
    expect(CONTRACT).toMatch(/^C[A-Z2-7]{55}$/);
  });

  it('accepts an account address, trimming the spaces a copy brings', () => {
    expect(readWalletDestination(` ${WALLET}\n`, [])).toEqual({ ok: true, address: WALLET });
    expect(isAccountAddress(WALLET)).toBe(true);
  });

  it('asks for an address when there is none', () => {
    expect(problemOf('  ')).toBe('destination.wallet.missing');
  });

  it('refuses a typo, which the checksum catches', () => {
    const typo = `${WALLET.slice(0, 10)}${WALLET.charAt(10) === 'A' ? 'B' : 'A'}${WALLET.slice(11)}`;
    expect(problemOf(typo)).toBe('destination.wallet.invalid');
    expect(isAccountAddress(typo)).toBe(false);
  });

  it('refuses other strkeys, lower case and the wrong length', () => {
    for (const text of [
      `S${WALLET.slice(1)}`,
      WALLET.toLowerCase(),
      WALLET.slice(0, 55),
      `${WALLET}A`,
      `G${'A'.repeat(55)}`,
      'not an address',
    ]) {
      expect(problemOf(text), text).toBe('destination.wallet.invalid');
    }
  });

  it('says a real muxed or contract address is not one a payout can reach', () => {
    expect(problemOf(encodeMuxedAddress(KEY, 42n))).toBe('destination.wallet.notAccount');
    expect(problemOf(CONTRACT)).toBe('destination.wallet.notAccount');
    // A broken one is just wrong.
    expect(problemOf(`${CONTRACT.slice(0, 55)}A`)).toBe('destination.wallet.invalid');
    expect(isAccountAddress(CONTRACT)).toBe(false);
  });

  it('refuses the all zero key, which nobody can sign for', () => {
    expect(problemOf(encodeAccountAddress(new Uint8Array(32)))).toBe('destination.wallet.invalid');
  });

  it('refuses an address a payout would burn', () => {
    expect(problemOf(ISSUER)).toBe('destination.wallet.unpayable');
    expect(problemOf(ISSUER, [])).toBeUndefined();
  });
});
