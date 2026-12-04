// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChainError } from './adapter.js';
import { channelPool } from './channels.js';
import { AccountBusyError, type SharedLock } from './turns.js';
import type { TxSigner } from './types.js';

const signer = (name: string): TxSigner => ({ publicKey: `G${name}`, sign: () => undefined });
const ONE = signer('ONE');
const TWO = signer('TWO');
const THREE = signer('THREE');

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * One lock table every "process" shares, as the advisory lock is: a key held
 * elsewhere refuses within the wait, and a hold ends after `holdMs`, as the
 * idle timeout ends a transaction that stalls.
 */
function sharedTable(holdMs = 60_000) {
  const holders = new Map<string, symbol>();
  const lock =
    (): SharedLock =>
    async <T>(key: string, _waitMs: number, work: () => Promise<T>): Promise<T> => {
      if (holders.has(key)) throw new AccountBusyError();
      const mine = Symbol(key);
      holders.set(key, mine);
      const expire = setTimeout(() => {
        if (holders.get(key) === mine) holders.delete(key);
      }, holdMs);
      try {
        return await work();
      } finally {
        clearTimeout(expire);
        if (holders.get(key) === mine) holders.delete(key);
      }
    };
  return { lock, holders };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('channelPool', () => {
  it('runs as many sends at once as it has channels, each on its own channel', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE, TWO, THREE]), start: 0 });
    const hold = gate();
    const using: string[] = [];
    const sends = [1, 2, 3].map(() =>
      pool.run(async (channel) => {
        using.push(channel?.publicKey ?? 'none');
        await hold.opened;
        return channel?.publicKey;
      }),
    );
    await tick();
    // All three are in flight together, none waiting on another's sequence number.
    expect([...using].sort()).toEqual(['GONE', 'GTHREE', 'GTWO']);
    hold.open();
    expect(new Set(await Promise.all(sends)).size).toBe(3);
  });

  it('holds a fourth send until a channel comes free, then gives it that one', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE, TWO]), start: 0, pollMs: 1_000 });
    const first = gate();
    const second = gate();
    const a = pool.run(async (c) => {
      await first.opened;
      return c?.publicKey;
    });
    const b = pool.run(async (c) => {
      await second.opened;
      return c?.publicKey;
    });
    await tick();
    let thirdOn: string | undefined;
    const c = pool.run((ch) => {
      thirdOn = ch?.publicKey;
      return Promise.resolve();
    });
    await tick();
    expect(thirdOn).toBeUndefined();
    second.open();
    await b;
    await c;
    expect(thirdOn).toBe('GTWO');
    first.open();
    await a;
  });

  it('shares the work round robin when sends come one after another', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE, TWO, THREE]), start: 0 });
    const used: (string | undefined)[] = [];
    for (let i = 0; i < 6; i += 1) {
      await pool.run((c) => {
        used.push(c?.publicKey);
        return Promise.resolve();
      });
    }
    expect(used).toEqual(['GONE', 'GTWO', 'GTHREE', 'GONE', 'GTWO', 'GTHREE']);
  });

  it('sends from the caller own account when there are no channels', async () => {
    const pool = channelPool({ load: () => Promise.resolve([]) });
    expect(await pool.run((c) => Promise.resolve(c))).toBeUndefined();
  });

  it('skips a channel another instance holds and takes the next free one', async () => {
    const table = sharedTable();
    const other = channelPool({ load: () => Promise.resolve([ONE]), shared: table.lock() });
    const mine = channelPool({
      load: () => Promise.resolve([ONE, TWO]),
      shared: table.lock(),
      start: 0,
    });
    const held = gate();
    const elsewhere = other.run(() => held.opened);
    await tick();
    expect(await mine.run((c) => Promise.resolve(c?.publicKey))).toBe('GTWO');
    held.open();
    await elsewhere;
  });

  it('answers AccountBusyError, running nothing, when no channel comes free within the wait', async () => {
    const table = sharedTable();
    const other = channelPool({ load: () => Promise.resolve([ONE]), shared: table.lock() });
    const mine = channelPool({
      load: () => Promise.resolve([ONE]),
      shared: table.lock(),
      waitMs: 30,
      pollMs: 10,
    });
    const held = gate();
    const elsewhere = other.run(() => held.opened);
    await tick();
    let ran = false;
    const error = await refusal(() =>
      mine.run(() => {
        ran = true;
        return Promise.resolve();
      }),
    );
    expect(error).toBeInstanceOf(AccountBusyError);
    expect((error as ChainError).code).toBe('UNAVAILABLE');
    expect(ran).toBe(false);
    held.open();
    await elsewhere;
  });

  it('lets a channel go once its lease ends, here and across instances, while the send hangs', async () => {
    vi.useFakeTimers();
    const table = sharedTable(1_000);
    const pool = channelPool({
      load: () => Promise.resolve([ONE]),
      shared: table.lock(),
      leaseMs: 1_000,
      pollMs: 100,
      waitMs: 5_000,
      start: 0,
    });
    const other = channelPool({
      load: () => Promise.resolve([ONE]),
      shared: table.lock(),
      pollMs: 100,
      waitMs: 5_000,
    });
    const stuck = gate();
    const hung = pool.run(() => stuck.opened);
    await vi.advanceTimersByTimeAsync(10);

    let local: string | undefined;
    let remote: string | undefined;
    const here = pool.run((c) => {
      local = c?.publicKey;
      return Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(local).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    await here;
    expect(local).toBe('GONE');

    const there = other.run((c) => {
      remote = c?.publicKey;
      return Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(200);
    await there;
    expect(remote).toBe('GONE');

    // The hung send finishing late frees nothing a newer hold has.
    stuck.open();
    await hung;
  });

  it('does not let a lease that ended free a newer hold when the old send finishes', async () => {
    vi.useFakeTimers();
    const pool = channelPool({
      load: () => Promise.resolve([ONE]),
      leaseMs: 100,
      pollMs: 10,
      waitMs: 10_000,
    });
    const old = gate();
    const oldSend = pool.run(() => old.opened);
    await vi.advanceTimersByTimeAsync(150);
    const fresh = gate();
    const freshSend = pool.run(() => fresh.opened);
    await vi.advanceTimersByTimeAsync(1);
    old.open();
    await oldSend;
    let third = false;
    const thirdSend = pool.run(() => {
      third = true;
      return Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(third).toBe(false);
    fresh.open();
    await freshSend;
    await vi.advanceTimersByTimeAsync(20);
    await thirdSend;
    expect(third).toBe(true);
  });

  it('passes on the work own failure and lets the channel go', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE]) });
    const boom = new ChainError('TX_FAILED', 'failed');
    expect(await refusal(() => pool.run(() => Promise.reject(boom)))).toBe(boom);
    expect(await pool.run((c) => Promise.resolve(c?.publicKey))).toBe('GONE');
  });

  it('passes on an AccountBusyError the work itself threw, rather than trying another channel', async () => {
    const table = sharedTable();
    const pool = channelPool({
      load: () => Promise.resolve([ONE, TWO]),
      shared: table.lock(),
    });
    let runs = 0;
    const error = await refusal(() =>
      pool.run(() => {
        runs += 1;
        return Promise.reject(new AccountBusyError());
      }),
    );
    expect(error).toBeInstanceOf(AccountBusyError);
    expect(runs).toBe(1);
  });

  it('answers TIMEOUT and runs nothing when the caller already gave up', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE]) });
    const controller = new AbortController();
    controller.abort();
    const error = await refusal(() => pool.run(() => Promise.resolve(), controller.signal));
    expect((error as ChainError).code).toBe('TIMEOUT');
  });

  it('answers TIMEOUT when the caller gives up while it waits for a channel', async () => {
    const pool = channelPool({ load: () => Promise.resolve([ONE]), pollMs: 1_000 });
    const held = gate();
    const busy = pool.run(() => held.opened);
    await tick();
    const controller = new AbortController();
    const waiting = refusal(() => pool.run(() => Promise.resolve(), controller.signal));
    await tick();
    controller.abort();
    expect(((await waiting) as ChainError).code).toBe('TIMEOUT');
    held.open();
    await busy;
  });

  it('reads the list again after the refresh interval, and keeps the last list when a read fails', async () => {
    let clock = 0;
    const lists: (readonly TxSigner[] | Error)[] = [[ONE], new Error('down'), [TWO]];
    const failures: unknown[] = [];
    const pool = channelPool({
      load: () => {
        const next = lists.shift() ?? [];
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
      refreshMs: 100,
      now: () => clock,
      onLoadFailed: (e) => failures.push(e),
    });
    const on = () => pool.run((c) => Promise.resolve(c?.publicKey));
    expect(await on()).toBe('GONE');
    clock = 50;
    expect(await on()).toBe('GONE');
    clock = 150;
    expect(await on()).toBe('GONE');
    expect(failures).toHaveLength(1);
    clock = 300;
    expect(await on()).toBe('GTWO');
  });
});
