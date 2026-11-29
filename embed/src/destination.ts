// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Reads a Stellar wallet destination the way UJIRA's onboarding does, so a
// recipient hears about a mistake while they still have their wallet open.
// The server reads it again and is the authority: anything this lets through
// that the server refuses comes back as a refusal and is shown the same way.
//
// The rules follow the server's:
//   - a G address only, with a valid checksum: a wallet payout pays an
//     account, never a muxed (M) or contract (C) address;
//   - never the all zero key, which nobody can sign for;
//   - never an address a payout would burn, such as the USDC issuer, which
//     the session lists.
//
// There is no memo. A wallet payout never carries one, so the server refuses
// an address that needs one, and the widget never asks for it.

import type { MessageKey } from './i18n/catalogue.js';

export type DestinationReading = { ok: true; address: string } | { ok: false; problem: MessageKey };

const VERSION = { account: 6 << 3, muxed: 12 << 3, contract: 2 << 3 } as const;
const KEY_BYTES = 32;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** The bytes of a base32 strkey, or undefined when it is not one. */
function base32(text: string): Uint8Array | undefined {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of text) {
    const value = ALPHABET.indexOf(character);
    if (value < 0) return undefined;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  // Leftover bits must be zero, or two spellings would decode alike.
  if ((buffer & ((1 << bits) - 1)) !== 0) return undefined;
  return Uint8Array.from(bytes);
}

/** The payload of a strkey of this version and size, or undefined. */
function readStrkey(text: string, version: number, payloadBytes: number): Uint8Array | undefined {
  // The exact length first: a trailing character can carry only zero bits
  // and still decode to the same bytes.
  if (text.length !== Math.ceil(((1 + payloadBytes + 2) * 8) / 5)) return undefined;
  const bytes = base32(text);
  if (bytes?.length !== 1 + payloadBytes + 2) return undefined;
  const body = 1 + payloadBytes;
  const crc = crc16(bytes.subarray(0, body));
  if (bytes[body] !== (crc & 0xff) || bytes[body + 1] !== crc >> 8) return undefined;
  if (bytes[0] !== version) return undefined;
  return bytes.subarray(1, body);
}

/** A strkey: the version byte, the payload and its checksum, in base32. */
function encodeStrkey(version: number, payload: Uint8Array): string {
  const bytes = new Uint8Array(1 + payload.length + 2);
  bytes[0] = version;
  bytes.set(payload, 1);
  const crc = crc16(bytes.subarray(0, 1 + payload.length));
  bytes[1 + payload.length] = crc & 0xff;
  bytes[2 + payload.length] = crc >> 8;
  let text = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += ALPHABET.charAt((buffer >> bits) & 31);
    }
  }
  if (bits > 0) text += ALPHABET.charAt((buffer << (5 - bits)) & 31);
  return text;
}

/** The G address for a public key. */
export function encodeAccountAddress(key: Uint8Array): string {
  return encodeStrkey(VERSION.account, key);
}

/** The M address for a public key and a muxed id. */
export function encodeMuxedAddress(key: Uint8Array, id: bigint): string {
  const payload = new Uint8Array(KEY_BYTES + 8);
  payload.set(key);
  new DataView(payload.buffer).setBigUint64(KEY_BYTES, id);
  return encodeStrkey(VERSION.muxed, payload);
}

/** The C address for a contract id. */
export function encodeContractAddress(id: Uint8Array): string {
  return encodeStrkey(VERSION.contract, id);
}

/** A well formed G address, checksum and all: what the server's account check accepts. */
export function isAccountAddress(text: string): boolean {
  return readStrkey(text, VERSION.account, KEY_BYTES) !== undefined;
}

/** A well formed M or C address: real, but not one a wallet payout can pay. */
function isOtherAddress(text: string): boolean {
  if (text.startsWith('M')) return readStrkey(text, VERSION.muxed, KEY_BYTES + 8) !== undefined;
  if (text.startsWith('C')) return readStrkey(text, VERSION.contract, KEY_BYTES) !== undefined;
  return false;
}

/**
 * Reads what the recipient typed. Spaces around the address are dropped,
 * since a copied address often carries one; anything inside is a mistake.
 * `neverPayable` comes from the session: the addresses a payout would burn.
 */
export function readWalletDestination(
  addressText: string,
  neverPayable: readonly string[],
): DestinationReading {
  const address = addressText.trim();
  if (address === '') return { ok: false, problem: 'destination.wallet.missing' };
  const key = readStrkey(address, VERSION.account, KEY_BYTES);
  if (key === undefined) {
    return {
      ok: false,
      problem: isOtherAddress(address)
        ? 'destination.wallet.notAccount'
        : 'destination.wallet.invalid',
    };
  }
  if (key.every((byte) => byte === 0)) {
    return { ok: false, problem: 'destination.wallet.invalid' };
  }
  if (neverPayable.includes(address)) {
    return { ok: false, problem: 'destination.wallet.unpayable' };
  }
  return { ok: true, address };
}
