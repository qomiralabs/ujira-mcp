// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The QR encoder, read back by a separate reader written from the standard:
// every size it makes scans to the exact text, the format bits match the
// standard's own table, and an address picks the smallest code that fits.

import { describe, expect, it } from 'vitest';

import { gridFromPath, readQr } from '../test/qrRead';
import { encodeQr, formatBits, qrPath } from './qr';
import { encodeAddress } from './strkey';

const CONTRACT = encodeAddress(
  'contract',
  new Uint8Array(32).map((_, i) => i * 7 + 3),
);
const ACCOUNT = encodeAddress(
  'account',
  new Uint8Array(32).map((_, i) => 255 - i),
);

// Byte capacity at level M for versions 1 to 10.
const CAPACITY = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];

function text(length: number): string {
  return Array.from({ length }, (_, i) => String.fromCharCode(33 + ((i * 31) % 94))).join('');
}

describe('the QR encoder', () => {
  it('encodes a contract address that reads back exactly, at version 4', () => {
    const qr = encodeQr(CONTRACT);
    expect(qr.version).toBe(4);
    expect(qr.size).toBe(33);
    expect(readQr(qr.modules)).toEqual({ text: CONTRACT, version: 4, level: 'M', mask: qr.mask });
  });

  it('reads back an account address too', () => {
    expect(readQr(encodeQr(ACCOUNT).modules).text).toBe(ACCOUNT);
  });

  it('reads back at the edge of every version from 1 to 10', () => {
    CAPACITY.forEach((most, i) => {
      const version = i + 1;
      for (const length of [most, most - 1]) {
        const qr = encodeQr(text(length));
        expect(qr.version, `length ${String(length)}`).toBe(version);
        expect(readQr(qr.modules).text).toBe(text(length));
      }
      if (version < 10) expect(encodeQr(text(most + 1)).version).toBe(version + 1);
    });
  });

  it('keeps UTF-8 text whole', () => {
    expect(readQr(encodeQr('Café ₦20,000.00 UJIRA').modules).text).toBe('Café ₦20,000.00 UJIRA');
  });

  it('refuses text longer than version 10 holds', () => {
    expect(() => encodeQr(text(214))).toThrow('too long');
  });

  it('writes the format bits from the standard table for level M', () => {
    const table = [
      '101010000010010',
      '101000100100101',
      '101111001111100',
      '101101101001011',
      '100010111111001',
      '100000011001110',
      '100111110010111',
      '100101010100000',
    ];
    table.forEach((bits, mask) => {
      expect(formatBits(mask).toString(2).padStart(15, '0')).toBe(bits);
    });
  });

  it('draws one SVG path that maps back to the same grid', () => {
    const qr = encodeQr(CONTRACT);
    const grid = gridFromPath(qrPath(qr), qr.size + 8);
    expect(grid).toEqual(qr.modules);
    expect(readQr(grid).text).toBe(CONTRACT);
  });

  it('a reader catches a flipped data module', () => {
    const qr = encodeQr(CONTRACT);
    const grid = qr.modules.map((row) => [...row]);
    const row = grid[qr.size - 1];
    if (row === undefined) throw new Error('no row');
    row[qr.size - 1] = row[qr.size - 1] !== true;
    expect(() => readQr(grid)).toThrow();
  });
});
