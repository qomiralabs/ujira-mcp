// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The messages a recipient signs to prove a payout destination is theirs. As
// everywhere, no method takes a tenant id: the transaction's context is the
// only tenant any query here runs under.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { bytesHex32, hex32Bytes, RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

/** The longest a challenge may live, as the database holds it. */
export const WALLET_CHALLENGE_MAX_SECONDS = 10 * 60;

/** The longest message the database keeps. */
export const WALLET_CHALLENGE_MAX_MESSAGE = 1024;

export interface WalletChallenge {
  readonly id: string;
  readonly projectId: string;
  readonly payoutMethodId: string;
  readonly message: string;
  readonly expiresAt: Date;
  readonly consumedAt: Date | null;
  // The SHA-256 of the signature that checked out, as 64 lowercase hex digits.
  readonly proofSha256: string | null;
  readonly provenAt: Date | null;
  // When this proof marked its method verified, or null.
  readonly acceptedAt: Date | null;
  readonly createdAt: Date;
}

export interface NewWalletChallenge {
  readonly payoutMethodId: string;
  readonly message: string;
  // Counted from the database's clock, so the expiry and the creation time
  // come from one clock.
  readonly lifetimeSeconds: number;
}

/** A challenge just spent: the text it was issued with, and whether it was still live. */
export interface SpentWalletChallenge {
  readonly message: string;
  readonly live: boolean;
}

const columns = [
  'id',
  'project_id',
  'payout_method_id',
  'message',
  'expires_at',
  'consumed_at',
  'proof_sha256',
  'proven_at',
  'accepted_at',
  'created_at',
] as const;

function toChallenge(row: {
  id: string;
  project_id: string;
  payout_method_id: string;
  message: string;
  expires_at: Date;
  consumed_at: Date | null;
  proof_sha256: Buffer | null;
  proven_at: Date | null;
  accepted_at: Date | null;
  created_at: Date;
}): WalletChallenge {
  return {
    id: row.id,
    projectId: row.project_id,
    payoutMethodId: row.payout_method_id,
    message: row.message,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    proofSha256: row.proof_sha256 === null ? null : bytesHex32(row.proof_sha256),
    provenAt: row.proven_at,
    acceptedAt: row.accepted_at,
    createdAt: row.created_at,
  };
}

export const walletChallenges = {
  // A method outside the transaction's project fails its key, 23503. A
  // lifetime or a message outside the bounds is refused here, before the
  // row's checks would.
  create: async (db: Tx, input: NewWalletChallenge): Promise<WalletChallenge> => {
    const seconds = input.lifetimeSeconds;
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > WALLET_CHALLENGE_MAX_SECONDS) {
      throw new RepositoryInputError('lifetimeSeconds');
    }
    if (input.message.length < 1 || input.message.length > WALLET_CHALLENGE_MAX_MESSAGE) {
      throw new RepositoryInputError('message');
    }
    const row = await db
      .insertInto('ujira.wallet_challenges')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        payout_method_id: input.payoutMethodId,
        message: input.message,
        expires_at: sql<Date>`now() + make_interval(secs => ${seconds}::integer)`,
      })
      .returning(columns)
      .executeTakeFirstOrThrow();
    return toChallenge(row);
  },

  get: async (db: Tx, id: string): Promise<WalletChallenge | undefined> => {
    const row = await db
      .selectFrom('ujira.wallet_challenges')
      .select(columns)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toChallenge(row);
  },

  // Spends the challenge, whether or not it has lapsed, so that a challenge is
  // used up by the first attempt at it. Undefined when it is unknown, already
  // spent, or issued for another method. Whether it was still live is read
  // from the same clock that set its expiry.
  consume: async (
    db: Tx,
    id: string,
    payoutMethodId: string,
  ): Promise<SpentWalletChallenge | undefined> => {
    const row = await db
      .updateTable('ujira.wallet_challenges')
      .set({ consumed_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('payout_method_id', '=', payoutMethodId)
      .where('consumed_at', 'is', null)
      .returning(['message', sql<boolean>`expires_at > now()`.as('live')])
      .executeTakeFirst();
    return row === undefined ? undefined : { message: row.message, live: row.live };
  },

  // Remembers the signature that checked out, by its hash. True when this call
  // recorded it; a challenge not yet spent, or already proven, is left alone.
  recordProof: async (db: Tx, id: string, proofSha256: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.wallet_challenges')
      .set({ proof_sha256: hex32Bytes(proofSha256, 'proofSha256'), proven_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('consumed_at', 'is not', null)
      .where('proof_sha256', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },

  // True when this call marked the proof as the one that verified its method.
  accept: async (db: Tx, id: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.wallet_challenges')
      .set({ accepted_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('proven_at', 'is not', null)
      .where('accepted_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

// The daily prune, as the worker. Each call removes one batch and says how
// many, so the job calls again until it says none.
export const walletChallengeRetention = {
  deleteExpired: async (db: Tx, batchSize: number): Promise<number> => {
    const result = await sql<{ removed: number }>`
      select ujira.wallet_challenges_delete_expired(${batchSize}::integer)::integer as removed
    `.execute(db);
    return result.rows[0]?.removed ?? 0;
  },
};

// For the cross-tenant matrix, which requires a case for each method here.
export const walletChallengeRepositories = { walletChallenges } as const;
