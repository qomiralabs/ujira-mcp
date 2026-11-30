// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The testnet demo's test wallets, by address, with each secret key held only
// as ciphertext the caller sealed. Nothing here sees a key in the clear, and
// nothing here can open one: that takes the key encryption key, which the
// database never holds.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import type { UpsertResult } from './console-store.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

export interface SealedTestWallet {
  readonly address: string;
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly createdAt: Date;
}

export interface TestWalletAddress {
  readonly address: string;
  readonly createdAt: Date;
}

export const testWallets = {
  // A wallet already held is left as it is: its address is derived from its
  // key, so a second copy of the same address is the same key sealed again.
  add: async (db: Tx, wallet: SealedTestWallet): Promise<Exclude<UpsertResult, 'updated'>> => {
    const row = await db
      .insertInto('demo.test_wallets')
      .values({
        address: wallet.address,
        secret_ciphertext: wallet.ciphertext,
        secret_nonce: wallet.nonce,
        created_at: wallet.createdAt,
      })
      .onConflict((conflict) => conflict.column('address').doNothing())
      .returning('address')
      .executeTakeFirst();
    return row === undefined ? 'unchanged' : 'inserted';
  },

  // Oldest first, the order the file keeps them in.
  all: async (db: Tx): Promise<SealedTestWallet[]> => {
    const rows = await db
      .selectFrom('demo.test_wallets')
      .select(['address', 'secret_ciphertext', 'secret_nonce', 'created_at'])
      .orderBy('created_at')
      .orderBy('address')
      .execute();
    return rows.map((row) => ({
      address: row.address,
      ciphertext: row.secret_ciphertext,
      nonce: row.secret_nonce,
      createdAt: row.created_at,
    }));
  },

  // What the recycler walks: no ciphertext is read until a wallet signs.
  addresses: async (db: Tx): Promise<TestWalletAddress[]> => {
    const rows = await db
      .selectFrom('demo.test_wallets')
      .select(['address', 'created_at'])
      .orderBy('created_at')
      .orderBy('address')
      .execute();
    return rows.map((row) => ({ address: row.address, createdAt: row.created_at }));
  },

  find: async (db: Tx, address: string): Promise<SealedTestWallet | undefined> => {
    const row = await db
      .selectFrom('demo.test_wallets')
      .select(['address', 'secret_ciphertext', 'secret_nonce', 'created_at'])
      .where('address', '=', address)
      .executeTakeFirst();
    return row === undefined
      ? undefined
      : {
          address: row.address,
          ciphertext: row.secret_ciphertext,
          nonce: row.secret_nonce,
          createdAt: row.created_at,
        };
  },

  // Past its cap the demo forgets its oldest wallets, as the file did, so the
  // recycler's walk stays bounded. Answers how many went.
  forgetOldest: async (db: Tx, keep: number): Promise<bigint> => {
    if (!Number.isSafeInteger(keep) || keep < 1) throw new RepositoryInputError('keep');
    const result = await db
      .deleteFrom('demo.test_wallets')
      .where('address', 'in', (eb) =>
        eb
          .selectFrom('demo.test_wallets')
          .select('address')
          .orderBy('created_at', 'desc')
          .orderBy('address', 'desc')
          .offset(keep),
      )
      .executeTakeFirst();
    return result.numDeletedRows;
  },

  count: async (db: Tx): Promise<number> => {
    const row = await db
      .selectFrom('demo.test_wallets')
      .select(sql<string>`count(*)`.as('count'))
      .executeTakeFirstOrThrow();
    return Number.parseInt(row.count, 10);
  },
};
