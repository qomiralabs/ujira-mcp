// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { ChainError } from './adapter.js';
import { AccountBusyError, accountTurns, type SharedLock } from './turns.js';

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

/** A promise and the function that settles it. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('accountTurns', () => {
  it('runs the work for one account one at a time, in the order it came', async () => {
    const turns = accountTurns();
    const order: string[] = [];
    const first = gate();
    const one = turns.run(A, async () => {
      order.push('one starts');
      await first.opened;
      order.push('one ends');
    });
    const two = turns.run(A, () => {
      order.push('two');
      return Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(['one starts']);

    first.open();
    await Promise.all([one, two]);
    expect(order).toEqual(['one starts', 'one ends', 'two']);
  });

  it('lets another account go at once', async () => {
    const turns = accountTurns();
    const held = gate();
    const blocking = turns.run(A, () => held.opened);
    expect(await turns.run(B, () => Promise.resolve('b'))).toBe('b');
    held.open();
    await blocking;
  });

  it('takes the next turn after a failed one', async () => {
    const turns = accountTurns();
    const failure = new Error('send failed');
    await expect(turns.run(A, () => Promise.reject(failure))).rejects.toBe(failure);
    expect(await turns.run(A, () => Promise.resolve('next'))).toBe('next');
  });

  it('gives up with a typed retryable error when the turn does not come in time', async () => {
    const turns = accountTurns({ waitMs: 20 });
    const held = gate();
    const blocking = turns.run(A, () => held.opened);
    let ran = false;

    const error = await refusal(() =>
      turns.run(A, () => {
        ran = true;
        return Promise.resolve();
      }),
    );

    expect(error).toBeInstanceOf(AccountBusyError);
    expect([(error as ChainError).code, (error as ChainError).reason]).toEqual([
      'UNAVAILABLE',
      'account_busy',
    ]);
    expect(ran).toBe(false);

    // The one that gave up does not let the next in ahead of the holder.
    const order: string[] = [];
    const third = turns.run(A, () => {
      order.push('third');
      return Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual([]);
    held.open();
    await blocking;
    await third;
    expect(order).toEqual(['third']);
  });

  it("gives up without running the work once the caller's deadline passes", async () => {
    const turns = accountTurns();
    const held = gate();
    const blocking = turns.run(A, () => held.opened);
    const caller = new AbortController();
    let ran = false;

    const waiting = refusal(() =>
      turns.run(
        A,
        () => {
          ran = true;
          return Promise.resolve();
        },
        caller.signal,
      ),
    );
    caller.abort();
    const error = await waiting;

    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).code).toBe('TIMEOUT');
    held.open();
    await blocking;
    expect(ran).toBe(false);
  });

  it('refuses at once for a deadline already past', async () => {
    const turns = accountTurns();
    const error = await refusal(() =>
      turns.run(A, () => Promise.resolve(), AbortSignal.abort(new Error('late'))),
    );
    expect((error as ChainError).code).toBe('TIMEOUT');
  });

  it('takes the shared lock for the account with the wait that is left, after its own turn', async () => {
    const calls: { key: string; waitMs: number }[] = [];
    const shared: SharedLock = (key, waitMs, work) => {
      calls.push({ key, waitMs });
      return work();
    };
    const turns = accountTurns({ shared, waitMs: 1_000 });

    expect(await turns.run(A, () => Promise.resolve('sent'))).toBe('sent');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.key).toBe(A);
    expect(calls[0]?.waitMs).toBeGreaterThan(0);
    expect(calls[0]?.waitMs).toBeLessThanOrEqual(1_000);
  });

  it('does not run work the shared lock hands back after the deadline passed', async () => {
    const caller = new AbortController();
    const shared: SharedLock = (_key, _waitMs, work) => {
      caller.abort();
      return work();
    };
    const turns = accountTurns({ shared });
    let ran = false;

    const error = await refusal(() =>
      turns.run(
        A,
        () => {
          ran = true;
          return Promise.resolve();
        },
        caller.signal,
      ),
    );

    expect((error as ChainError).code).toBe('TIMEOUT');
    expect(ran).toBe(false);
  });

  it('passes on the shared lock refusing, and runs nothing', async () => {
    const shared: SharedLock = () => Promise.reject(new AccountBusyError());
    const turns = accountTurns({ shared });
    let ran = false;
    const error = await refusal(() =>
      turns.run(A, () => {
        ran = true;
        return Promise.resolve();
      }),
    );
    expect(error).toBeInstanceOf(AccountBusyError);
    expect(ran).toBe(false);
  });
});
