// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The service's channel accounts, each key held only as ciphertext the caller
// sealed. Nothing here can open one: that takes the key encryption key, which
// the database never holds. The worker login reaches these rows, through
// db.unscoped(work, 'worker'), and no tenant session can.

import type { Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

export type ChannelStatus = 'pending' | 'active' | 'retired';

export interface ChannelAccount {
  readonly id: string;
  readonly network: string;
  readonly publicKey: string;
  readonly status: ChannelStatus;
  /** What the upkeep last read, or null before it read anything. */
  readonly balanceStroops: bigint | null;
  readonly balanceCheckedAt: Date | null;
  readonly createdAt: Date;
}

export interface SealedChannelAccount extends ChannelAccount {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
}

export interface NewChannelAccount {
  readonly network: string;
  readonly publicKey: string;
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
}

const STATUSES: readonly ChannelStatus[] = ['pending', 'active', 'retired'];

function statusOf(value: string): ChannelStatus {
  const found = STATUSES.find((status) => status === value);
  if (found === undefined) throw new Error('a channel account row has an unknown status');
  return found;
}

const COLUMNS = [
  'id',
  'network',
  'public_key',
  'status',
  'balance_stroops',
  'balance_checked_at',
  'created_at',
] as const;

type Row = {
  readonly id: string;
  readonly network: string;
  readonly public_key: string;
  readonly status: string;
  readonly balance_stroops: string | null;
  readonly balance_checked_at: Date | null;
  readonly created_at: Date;
};

function toAccount(row: Row): ChannelAccount {
  return {
    id: row.id,
    network: row.network,
    publicKey: row.public_key,
    status: statusOf(row.status),
    balanceStroops: row.balance_stroops === null ? null : BigInt(row.balance_stroops),
    balanceCheckedAt: row.balance_checked_at,
    createdAt: row.created_at,
  };
}

export const channelAccounts = {
  /** Stores a new key as pending, before its account exists on chain. */
  add: async (db: Tx, account: NewChannelAccount): Promise<ChannelAccount> => {
    const row = await db
      .insertInto('ops.channel_accounts')
      .values({
        network: account.network,
        public_key: account.publicKey,
        secret_ciphertext: account.ciphertext,
        secret_nonce: account.nonce,
      })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    return toAccount(row);
  },

  /** Every channel on the network that is not retired, oldest first, without its key. */
  list: async (db: Tx, network: string): Promise<ChannelAccount[]> => {
    const rows = await db
      .selectFrom('ops.channel_accounts')
      .select(COLUMNS)
      .where('network', '=', network)
      .where('status', '<>', 'retired')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map(toAccount);
  },

  /** The active channels with their sealed keys, oldest first, for the sends to use. */
  activeSealed: async (db: Tx, network: string): Promise<SealedChannelAccount[]> => {
    const rows = await db
      .selectFrom('ops.channel_accounts')
      .select([...COLUMNS, 'secret_ciphertext', 'secret_nonce'])
      .where('network', '=', network)
      .where('status', '=', 'active')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map((row) => ({
      ...toAccount(row),
      ciphertext: row.secret_ciphertext,
      nonce: row.secret_nonce,
    }));
  },

  /** One channel's sealed key, to open while its account is created. */
  sealed: async (db: Tx, id: string): Promise<SealedChannelAccount | undefined> => {
    const row = await db
      .selectFrom('ops.channel_accounts')
      .select([...COLUMNS, 'secret_ciphertext', 'secret_nonce'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined
      ? undefined
      : { ...toAccount(row), ciphertext: row.secret_ciphertext, nonce: row.secret_nonce };
  },

  /** Moves a channel from `from` to `to`; undefined when it was no longer in `from`. */
  move: async (
    db: Tx,
    id: string,
    from: ChannelStatus,
    to: ChannelStatus,
  ): Promise<ChannelAccount | undefined> => {
    const row = await db
      .updateTable('ops.channel_accounts')
      .set({ status: to })
      .where('id', '=', id)
      .where('status', '=', from)
      .returning(COLUMNS)
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  },

  /** Records what the chain said the channel holds, now. */
  recordBalance: async (db: Tx, id: string, stroops: bigint): Promise<void> => {
    if (stroops < 0n) throw new RepositoryInputError('stroops');
    await db
      .updateTable('ops.channel_accounts')
      .set({ balance_stroops: stroops.toString(), balance_checked_at: new Date() })
      .where('id', '=', id)
      .execute();
  },
};
