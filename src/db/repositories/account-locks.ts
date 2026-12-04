// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A lock every process sharing the database sees, for work outside it that
// must not overlap, such as two sends from one chain account. It is a
// transaction level advisory lock, taken in db.unscoped(): it reads and
// writes no table, so it belongs to no tenant, and it goes when the
// transaction ends or its connection drops, so a process that dies cannot
// leave it held. Session level locks are not used, since a pooled backend
// would carry one to the next client.

import { sql, type Kysely } from 'kysely';
import pg from 'pg';

import type { Schema } from '../schema.js';

type Tx = Kysely<Schema>;

/** The lock was held elsewhere for longer than the caller would wait. */
export class LockWaitTimeoutError extends Error {
  override readonly name = 'LockWaitTimeoutError';

  constructor() {
    super('The lock was not free within the wait');
  }
}

// Room for the round trip on top of the wait, so the lock timeout, not the
// statement timeout, is what ends a wait that runs out.
const STATEMENT_MARGIN_MS = 2_000;

function wholeMs(value: number, name: string): string {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a whole number of milliseconds above 0`);
  }
  return String(value);
}

export const accountLocks = {
  /**
   * Waits up to `waitMs` for the lock named `name`, then holds it until the
   * transaction ends. The transaction may then sit idle for up to `holdMs`
   * while the caller works outside the database; past that the server ends
   * it, which lets the lock go, so a process that hangs cannot hold everyone
   * else up for longer. Throws LockWaitTimeoutError when the wait runs out.
   */
  take: async (
    db: Tx,
    name: string,
    o: { readonly waitMs: number; readonly holdMs: number },
  ): Promise<void> => {
    const wait = wholeMs(o.waitMs, 'waitMs');
    const statement = String(o.waitMs + STATEMENT_MARGIN_MS);
    const hold = wholeMs(o.holdMs, 'holdMs');
    await sql`
      select set_config('lock_timeout', ${wait}, true),
             set_config('statement_timeout', ${statement}, true),
             set_config('idle_in_transaction_session_timeout', ${hold}, true)
    `.execute(db);
    try {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`ujira.account_lock|${name}`}, 0))`.execute(
        db,
      );
    } catch (error) {
      if (error instanceof pg.DatabaseError && error.code === '55P03') {
        throw new LockWaitTimeoutError();
      }
      throw error;
    }
  },
};
