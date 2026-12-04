// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Accounts the sponsor opens for principals whose wallet has none. Each
// method runs inside a transaction that db.tenant() opened and takes no
// tenant id: the principal and the project come from the context, so a
// project only ever prepares, reserves and closes its own opening.
//
// One account per principal and one per wallet are the database's to hold,
// by two unique indexes over the rows that hold a reserve. A reservation
// that would be a second one fails with 23505 and the transaction with it,
// and the caller reads that as the sponsorship being taken.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { RepositoryInputError, bytesHex32, hex32Bytes } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT = /^G[A-Z2-7]{55}$/;
const INT64_MAX = (1n << 63n) - 1n;
const ENVELOPE_MAX = 20_000;

export type AccountSponsorshipStatus = 'prepared' | 'reserved' | 'created' | 'released';

export interface AccountSponsorship {
  readonly id: string;
  readonly projectId: string;
  readonly account: string;
  readonly envelope: string;
  readonly txHash: string;
  readonly expiresAt: Date;
  readonly day: string;
  readonly reserve: bigint;
  readonly maxFee: bigint;
  readonly status: AccountSponsorshipStatus;
}

export interface NewAccountOpening {
  readonly account: string;
  readonly envelope: string;
  readonly txHash: string;
  readonly expiresAt: Date;
  // The UTC day it was prepared on, as YYYY-MM-DD; a reservation moves it.
  readonly day: string;
  // What the sponsor locks for the account, in stroops.
  readonly reserve: bigint;
  readonly maxFee: bigint;
}

export type PreparedOpening =
  // Stored, replacing a prepared or released opening of this project.
  | { readonly kind: 'prepared'; readonly sponsorship: AccountSponsorship }
  // This project's opening already holds a reserve; nothing was written.
  | { readonly kind: 'held'; readonly sponsorship: AccountSponsorship };

export type OpeningReservation =
  | { readonly kind: 'reserved' }
  // Past the day's total for everyone; nothing was written. `used` is that total.
  | { readonly kind: 'capped'; readonly used: bigint }
  // No prepared opening of this project under that id, or it ran out of time.
  | { readonly kind: 'stale' };

interface Row {
  id: string;
  project_id: string;
  account: string;
  envelope: string;
  tx_hash: Buffer;
  expires_at: Date;
  day: string;
  reserve: string;
  max_fee: string;
  status: AccountSponsorshipStatus;
}

const COLUMNS = sql`id, project_id, account, envelope, tx_hash, expires_at, day::text as day,
  reserve_stroops::text as reserve, max_fee_stroops::text as max_fee, status`;

function toSponsorship(row: Row): AccountSponsorship {
  return {
    id: row.id,
    projectId: row.project_id,
    account: row.account,
    envelope: row.envelope,
    txHash: bytesHex32(row.tx_hash),
    expiresAt: row.expires_at,
    day: row.day,
    reserve: BigInt(row.reserve),
    maxFee: BigInt(row.max_fee),
    status: row.status,
  };
}

function stroops(value: bigint, field: string): bigint {
  if (value < 1n || value > INT64_MAX) throw new RepositoryInputError(field);
  return value;
}

function day(value: string): string {
  if (!DAY.test(value)) throw new RepositoryInputError('day');
  return value;
}

// This project's opening, locked until the transaction ends.
async function own(db: Tx): Promise<AccountSponsorship | undefined> {
  const found = await sql<Row>`
    select ${COLUMNS} from ujira.account_sponsorships
     where principal_id = ${CURRENT_PRINCIPAL} and project_id = ${CURRENT_PROJECT}
       for update
  `.execute(db);
  const row = found.rows[0];
  return row === undefined ? undefined : toSponsorship(row);
}

// Moves this project's opening `id` from reserved to `to`. False when it is
// not reserved, or not this project's.
async function close(db: Tx, id: string, to: 'created' | 'released'): Promise<boolean> {
  const moved = await sql<{ id: string }>`
    update ujira.account_sponsorships set status = ${to}
     where id = ${id}::uuid and status = 'reserved'
       and principal_id = ${CURRENT_PRINCIPAL} and project_id = ${CURRENT_PROJECT}
    returning id
  `.execute(db);
  return moved.rows.length > 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uuid(value: string): string {
  if (!UUID.test(value)) throw new RepositoryInputError('id');
  return value;
}

export const accountSponsorships = {
  // The openings the context can see: this project's, or every project's of
  // the principal under scope all.
  visible: async (db: Tx): Promise<AccountSponsorship[]> => {
    const found = await sql<Row>`
      select ${COLUMNS} from ujira.account_sponsorships
       where principal_id = ${CURRENT_PRINCIPAL}
       order by created_at, id
    `.execute(db);
    return found.rows.map(toSponsorship);
  },

  // Stores what the wallet is asked to sign, in this project's one row.
  prepare: async (db: Tx, input: NewAccountOpening): Promise<PreparedOpening> => {
    if (!ACCOUNT.test(input.account)) throw new RepositoryInputError('account');
    if (input.envelope.length === 0 || input.envelope.length > ENVELOPE_MAX) {
      throw new RepositoryInputError('envelope');
    }
    const hash = hex32Bytes(input.txHash, 'txHash');
    const on = day(input.day);
    const reserve = stroops(input.reserve, 'reserve');
    const maxFee = stroops(input.maxFee, 'maxFee');
    const existing = await own(db);
    if (existing?.status === 'reserved' || existing?.status === 'created') {
      return { kind: 'held', sponsorship: existing };
    }
    const found =
      existing === undefined
        ? await sql<Row>`
            insert into ujira.account_sponsorships (
              principal_id, project_id, account, envelope, tx_hash, expires_at, day,
              reserve_stroops, max_fee_stroops
            ) values (
              ${CURRENT_PRINCIPAL}, ${CURRENT_PROJECT}, ${input.account}, ${input.envelope},
              ${hash}, ${input.expiresAt}, ${on}::date, ${reserve.toString()}::bigint,
              ${maxFee.toString()}::bigint
            )
            returning ${COLUMNS}
          `.execute(db)
        : await sql<Row>`
            update ujira.account_sponsorships
               set status = 'prepared', account = ${input.account}, envelope = ${input.envelope},
                   tx_hash = ${hash}, expires_at = ${input.expiresAt}, day = ${on}::date,
                   reserve_stroops = ${reserve.toString()}::bigint,
                   max_fee_stroops = ${maxFee.toString()}::bigint
             where id = ${existing.id}::uuid
            returning ${COLUMNS}
          `.execute(db);
    const row = found.rows[0];
    // The insert or the update above wrote it, so only a broken policy hides it.
    if (row === undefined) throw new Error('the account sponsorship is out of reach');
    return { kind: 'prepared', sponsorship: toSponsorship(row) };
  },

  // Counts a prepared opening against the day's total for everyone, or says
  // the total is reached. A second account for the principal or the wallet
  // fails here with 23505.
  reserve: async (
    db: Tx,
    input: {
      readonly id: string;
      readonly day: string;
      readonly globalDailyCap: bigint;
      readonly now: Date;
    },
  ): Promise<OpeningReservation> => {
    const id = uuid(input.id);
    const on = day(input.day);
    const cap = stroops(input.globalDailyCap, 'globalDailyCap');
    const mine = await own(db);
    if (mine?.id !== id || mine.status !== 'prepared' || mine.expiresAt <= input.now) {
      return { kind: 'stale' };
    }
    const total = await sql<{ used: string }>`
      select ujira.account_sponsor_global_used(${on}::date)::text as used
    `.execute(db);
    const used = BigInt(total.rows[0]?.used ?? '0');
    if (used + mine.reserve > cap) return { kind: 'capped', used };
    await sql`
      update ujira.account_sponsorships set status = 'reserved', day = ${on}::date
       where id = ${id}::uuid
    `.execute(db);
    return { kind: 'reserved' };
  },

  // The account exists: the reserve is the sponsor's for good.
  settle: async (db: Tx, input: { readonly id: string }): Promise<boolean> =>
    close(db, uuid(input.id), 'created'),

  // The network never took it, or it failed: nothing is locked, and the
  // project may prepare it again.
  release: async (db: Tx, input: { readonly id: string }): Promise<boolean> =>
    close(db, uuid(input.id), 'released'),
};
