// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Turns on the fee sponsor's account for this process, which the sponsored
// prepare and the keep alive pass share. With a database they also hold
// across every instance on it, so two containers overlapping during a deploy
// never send from the sponsor at once.

import { ChainError } from '../chain/adapter.js';
import {
  ACCOUNT_TURN_HOLD_MS,
  AccountBusyError,
  accountTurns,
  type AccountTurns,
  type SharedLock,
} from '../chain/turns.js';
import { accountLocks, LockWaitTimeoutError, type Database } from '../db/index.js';

/**
 * The lock as a Postgres advisory lock, held in a transaction for as long as
 * the work runs. The work does not use the transaction; it only keeps it
 * open. `role` is the login it runs as: the worker holds its locks on its
 * own pool, so a process without the app login can take them too. The lock
 * is the same whichever login takes it.
 */
export function postgresSharedLock(
  db: Database,
  holdMs: number = ACCOUNT_TURN_HOLD_MS,
  role: 'app' | 'worker' = 'app',
): SharedLock {
  return async <T>(key: string, waitMs: number, work: () => Promise<T>): Promise<T> => {
    const run: { started: boolean; finished?: { value: T } } = { started: false };
    try {
      return await db.unscoped(async (tx) => {
        await accountLocks.take(tx, key, { waitMs, holdMs });
        run.started = true;
        const value = await work();
        run.finished = { value };
        return value;
      }, role);
    } catch (error) {
      // The work's own failure is the answer, and so is its success when only
      // the commit after it failed: the lock went with the connection, and
      // whatever was sent has been sent.
      if (run.finished !== undefined) return run.finished.value;
      if (run.started) throw error;
      if (error instanceof LockWaitTimeoutError) throw new AccountBusyError({ cause: error });
      // Without the lock nothing is sent: a send that overlapped another
      // instance's could pay twice, and a retry shortly costs nothing.
      throw new ChainError(
        'UNAVAILABLE',
        "The paying account's turn could not be taken; try again shortly",
        { reason: 'account_lock_unavailable', cause: error },
      );
    }
  };
}

/** The sponsor's turns: in this process only without a database, across instances with one. */
export function sponsorTurns(db: Database | undefined): AccountTurns {
  return accountTurns(db === undefined ? {} : { shared: postgresSharedLock(db) });
}
