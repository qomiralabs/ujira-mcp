// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { StellarChannelAccounts } from '../chain/stellar/channel-accounts.js';
import type { SealedChannelAccount } from '../db/index.js';
import {
  channelSecretAssociatedData,
  openChannelKey,
  openChannelKeys,
  sealChannelKey,
} from './channel-keys.js';
import { createSealer, SealError } from './sealer.js';

const NETWORK = 'stellar:testnet';
const accounts = new StellarChannelAccounts({
  network: NETWORK,
  chain: {
    account: () => Promise.reject(new Error('unused')),
    loadAccount: () => Promise.reject(new Error('unused')),
    submit: () => Promise.reject(new Error('unused')),
  },
});
const sealer = createSealer(randomBytes(32).toString('base64'));

function stored(row: ReturnType<typeof sealChannelKey>): SealedChannelAccount {
  return {
    ...row,
    id: randomUUID(),
    status: 'active',
    balanceStroops: null,
    balanceCheckedAt: null,
    createdAt: new Date(),
  };
}

describe('channel keys', () => {
  it('seals a new key, zeroes the plaintext, and opens it as a signer for its account', () => {
    const key = accounts.generate();
    const secret = Buffer.from(key.secret);
    const row = sealChannelKey(sealer, NETWORK, key);
    expect(key.secret.equals(Buffer.alloc(32))).toBe(true);
    expect(row.ciphertext.includes(secret)).toBe(false);
    expect(openChannelKey(sealer, accounts, row).publicKey).toBe(key.publicKey);
  });

  it('binds the secret to its network and account', () => {
    expect(channelSecretAssociatedData(NETWORK, 'GABC')).toBe(
      'ujira/channel-key/v1:stellar:testnet:GABC',
    );
    const one = sealChannelKey(sealer, NETWORK, accounts.generate());
    const two = sealChannelKey(sealer, NETWORK, accounts.generate());
    // A ciphertext moved onto another channel's row does not open there.
    expect(() =>
      openChannelKey(sealer, accounts, { ...two, ciphertext: one.ciphertext, nonce: one.nonce }),
    ).toThrow(SealError);
    expect(() => openChannelKey(sealer, accounts, { ...one, network: 'stellar:pubnet' })).toThrow(
      SealError,
    );
  });

  it('opens every row it can and reports the others by id only', () => {
    const good = stored(sealChannelKey(sealer, NETWORK, accounts.generate()));
    const other = createSealer(randomBytes(32).toString('base64'));
    const bad = stored(sealChannelKey(other, NETWORK, accounts.generate()));
    const reported: string[] = [];
    const signers = openChannelKeys(sealer, accounts, [bad, good], (id, error) => {
      expect(error).toBeInstanceOf(SealError);
      reported.push(id);
    });
    expect(signers.map((s) => s.publicKey)).toEqual([good.publicKey]);
    expect(reported).toEqual([bad.id]);
  });
});
