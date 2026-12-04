// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sends from one paying account, one at a time. Each transaction an account
// sends carries its next sequence number, so two built from the same reading
// of the account collide and the network refuses one, and two senders that
// both find an entry to restore both pay for it.
//
// Inside one process the turns are a promise queue per account, which costs
// nothing and keeps every waiter but one off the database. Processes that
// share an account, such as two server instances overlapping during a
// deploy, also take a lock the composition root supplies, held from loading
// the account until the send is final. Without one, turns hold in this
// process only.

import { ChainError } from './adapter.js';

/**
 * How long a sender waits for its turn on an account before giving up with
 * AccountBusyError. Long enough for a restore and a renewal ahead of it to
 * land, and well inside a prepare's own deadline.
 */
export const ACCOUNT_TURN_WAIT_MS = 30_000;

/**
 * The longest a process may hold the shared lock. A turn that runs this long
 * is stuck, and the lock is let go so the other processes are not held up
 * forever; a send of the stuck one that still lands is then seen by the
 * others as a sequence number already used.
 */
export const ACCOUNT_TURN_HOLD_MS = 10 * 60_000;

/** The account's turn did not come in time. Retryable: the sends ahead of it finish on their own. */
export class AccountBusyError extends ChainError {
  constructor(options: { cause?: unknown } = {}) {
    super('UNAVAILABLE', 'The paying account is busy with another transaction; try again shortly', {
      reason: 'account_busy',
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = 'AccountBusyError';
  }
}

/**
 * Runs `work` while holding the lock named `key` in every process that shares
 * it. Throws AccountBusyError when the lock is not had within `waitMs`, and
 * never runs `work` then.
 */
export type SharedLock = <T>(key: string, waitMs: number, work: () => Promise<T>) => Promise<T>;

export interface AccountTurns {
  /**
   * Runs `work` on `account`'s turn. Throws AccountBusyError when the turn
   * does not come within the wait, and TIMEOUT when `signal` aborts first;
   * `work` does not run in either case.
   */
  run<T>(account: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export interface AccountTurnsOptions {
  /** The lock across processes; without one turns hold in this process only. */
  readonly shared?: SharedLock;
  readonly waitMs?: number;
}

const aborted = () =>
  new ChainError('TIMEOUT', "The caller's deadline passed while it waited for the account's turn");

/** Resolves once `ahead` settles, or throws when the time left or the signal runs out first. */
async function wait(ahead: Promise<void>, ms: number, signal: AbortSignal | undefined) {
  if (signal?.aborted === true) throw aborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const giveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AccountBusyError());
    }, ms);
    onAbort = () => {
      reject(aborted());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([ahead, giveUp]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}

export function accountTurns(options: AccountTurnsOptions = {}): AccountTurns {
  const waitMs = options.waitMs ?? ACCOUNT_TURN_WAIT_MS;
  const tails = new Map<string, Promise<void>>();
  return {
    async run<T>(account: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const deadline = Date.now() + waitMs;
      const ahead = tails.get(account) ?? Promise.resolve();
      let done: () => void = () => undefined;
      const mine = new Promise<void>((resolve) => {
        done = resolve;
      });
      // Chained on the one ahead, so a caller that gives up early never lets
      // the next one in while the send ahead is still running.
      const tail = ahead.then(() => mine);
      tails.set(account, tail);
      try {
        await wait(ahead, deadline - Date.now(), signal);
        const guarded = () => (signal?.aborted === true ? Promise.reject(aborted()) : work());
        if (options.shared === undefined) return await guarded();
        // What is left of the one wait, so queueing here and in the database
        // together never runs past it.
        return await options.shared(account, Math.max(1, deadline - Date.now()), guarded);
      } finally {
        done();
        // Forgotten only once everything ahead has finished too: a caller
        // that gave up early must not leave the next one a free account
        // while the send ahead of it still runs.
        void tail.then(() => {
          if (tails.get(account) === tail) tails.delete(account);
        });
      }
    },
  };
}
