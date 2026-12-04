// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Channel accounts: accounts of UJIRA's own that stand in as the source of a
// transaction, so independent sends stop queueing on one sequence number.
// The executor still authorizes every payout as the operation's source; a
// channel only supplies the sequence number and pays the network fee in the
// chain's native coin. It never holds principal funds, has no trustline for
// the asset mandates hold, and the contract never sees it.
//
// A channel is used by one send at a time. Inside a process the pool keeps a
// set of the channels in use. Processes that share the pool, such as two
// instances overlapping during a deploy, also take the shared lock of
// ./turns.ts on the channel's account, so a channel another instance holds is
// skipped rather than waited on. A send that hangs past the lease lets the
// channel go in both places; should it still land, the next send on that
// channel finds its sequence number used, builds again on a fresh load and
// sends once more.

import { ChainError, type CallOptions, type NetworkId } from './adapter.js';
import { AccountBusyError, type SharedLock } from './turns.js';
import type { TxSigner } from './types.js';

/**
 * How long one send may hold a channel. Above the longest send the payout
 * jobs allow (two minutes), so a lease ends only for a send that is stuck.
 */
export const CHANNEL_LEASE_MS = 3 * 60_000;

/** How long a send waits for a free channel before giving up with AccountBusyError. */
export const CHANNEL_WAIT_MS = 30_000;

/**
 * How long the pool waits on another instance's hold of one channel before
 * it tries the next. Short: a held channel is busy for a whole send, so
 * moving on is nearly always quicker than waiting.
 */
export const CHANNEL_TRY_MS = 50;

/** How often the pool reads the channel list again, so a channel added or retired is seen. */
export const CHANNEL_REFRESH_MS = 60_000;

/** How long the pool sleeps when every channel is in use elsewhere, before it looks again. */
const CHANNEL_POLL_MS = 200;

export interface ChannelPool {
  /**
   * Runs `work` with a channel no other send is using, and lets the channel
   * go when it settles or its lease ends. With no channels at all `work`
   * gets undefined and the caller sends from its own account, as before
   * channels existed. Throws AccountBusyError when no channel came free
   * within the wait, and TIMEOUT when `signal` aborts first; `work` does not
   * run in either case.
   */
  run<T>(work: (channel: TxSigner | undefined) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export interface ChannelPoolOptions {
  /** The channels to use now: active ones only, each able to sign. */
  readonly load: () => Promise<readonly TxSigner[]>;
  /** The lock across processes; without one a channel is held in this process only. */
  readonly shared?: SharedLock;
  readonly waitMs?: number;
  readonly tryMs?: number;
  readonly leaseMs?: number;
  readonly refreshMs?: number;
  readonly pollMs?: number;
  /** Told when the list could not be read; the last one read stays in use. */
  readonly onLoadFailed?: (error: unknown) => void;
  readonly now?: () => number;
  /** Where in the list this process starts; random unless a test sets it. */
  readonly start?: number;
}

const aborted = () =>
  new ChainError('TIMEOUT', "The caller's deadline passed while it waited for a channel");

/** Marks a lock that was not had, as opposed to work that ran and failed. */
class NotTaken extends Error {
  override readonly name = 'NotTaken';
}

export function channelPool(o: ChannelPoolOptions): ChannelPool {
  const now = o.now ?? Date.now;
  const waitMs = o.waitMs ?? CHANNEL_WAIT_MS;
  const tryMs = o.tryMs ?? CHANNEL_TRY_MS;
  const leaseMs = o.leaseMs ?? CHANNEL_LEASE_MS;
  const refreshMs = o.refreshMs ?? CHANNEL_REFRESH_MS;
  const pollMs = o.pollMs ?? CHANNEL_POLL_MS;
  // Each process starts somewhere else in the list, so instances that start
  // together do not all reach for the first channel.
  let cursor = o.start ?? Math.floor(Math.random() * 1_000_000);
  let channels: readonly TxSigner[] = [];
  let loadedAt: number | undefined;
  let loading: Promise<void> | undefined;
  // The channels this process holds, each with the hold it belongs to, so a
  // lease that ended and a send that finished later cannot free a newer hold.
  const held = new Map<string, symbol>();
  let freed: (() => void) | undefined;

  const refresh = (): Promise<void> => {
    if (loadedAt !== undefined && now() - loadedAt < refreshMs) return Promise.resolve();
    loading ??= o
      .load()
      .then(
        (list) => {
          channels = list;
        },
        (error: unknown) => {
          o.onLoadFailed?.(error);
        },
      )
      .finally(() => {
        // A failed read is tried again after the same interval, not on every
        // send, so an outage of the store does not add a query to each one.
        loadedAt = now();
        loading = undefined;
      });
    return loading;
  };

  const release = (key: string, hold: symbol): void => {
    if (held.get(key) !== hold) return;
    held.delete(key);
    const wake = freed;
    freed = undefined;
    wake?.();
  };

  /** Resolves when a channel this process holds is let go, or after `ms`. */
  const nextFree = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(aborted());
        return;
      }
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }
      function onAbort(): void {
        clearTimeout(timer);
        reject(aborted());
      }
      const before = freed;
      freed = () => {
        before?.();
        done();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });

  async function attempt<T>(
    channel: TxSigner,
    work: (channel: TxSigner) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const key = channel.publicKey;
    const hold = Symbol(key);
    held.set(key, hold);
    const lease = setTimeout(() => {
      release(key, hold);
    }, leaseMs);
    lease.unref();
    const state = { started: false };
    const guarded = async (): Promise<T> => {
      if (signal?.aborted === true) throw aborted();
      state.started = true;
      return work(channel);
    };
    try {
      if (o.shared === undefined) return await guarded();
      return await o.shared(key, tryMs, guarded);
    } catch (error) {
      if (!state.started && error instanceof AccountBusyError) throw new NotTaken();
      throw error;
    } finally {
      clearTimeout(lease);
      release(key, hold);
    }
  }

  return {
    async run<T>(
      work: (channel: TxSigner | undefined) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (signal?.aborted === true) throw aborted();
      await refresh();
      if (channels.length === 0) return work(undefined);
      const deadline = now() + waitMs;
      for (;;) {
        const list = channels;
        const from = cursor % list.length;
        cursor = (cursor + 1) % 1_000_000;
        // Round robin from a moving start, so every channel takes its share
        // and a channel that just finished is the last one tried again.
        const order = [...list.slice(from), ...list.slice(0, from)].filter(
          (c) => !held.has(c.publicKey),
        );
        for (const channel of order) {
          try {
            return await attempt(channel, work, signal);
          } catch (error) {
            if (!(error instanceof NotTaken)) throw error;
          }
        }
        const left = deadline - now();
        if (left <= 0) throw new AccountBusyError();
        await nextFree(Math.min(pollMs, left), signal);
      }
    },
  };
}

/** A new channel key, as the chain spells it. */
export interface GeneratedChannelKey {
  readonly publicKey: string;
  /** The raw secret. The caller seals it and then zeroes this buffer. */
  readonly secret: Buffer;
}

/**
 * What the channel upkeep needs from a chain: keys, and moving the chain's
 * native coin from a funding account to a channel for its fees. Nothing here
 * touches the asset mandates hold.
 */
export interface ChannelAccounts {
  readonly network: NetworkId;
  generate(): GeneratedChannelKey;
  /**
   * A signer holding the key. Throws ChainError SIGNATURE_INVALID when the
   * secret is not the key of `publicKey`. The buffer is not kept.
   */
  signer(secret: Buffer, publicKey: string): TxSigner;
  /** The channel's native balance in the chain's smallest unit, or null when it does not exist. */
  balance(account: string, o: CallOptions): Promise<bigint | null>;
  /**
   * Makes the account exist with `amount` from `funder`. Resolves without
   * sending when it already exists, so a run that died after the send and
   * before it was recorded can be repeated. Throws ChainError.
   */
  create(account: string, amount: bigint, funder: TxSigner, o: CallOptions): Promise<void>;
  /** Sends `amount` from `funder` to an existing account. Throws ChainError. */
  topUp(account: string, amount: bigint, funder: TxSigner, o: CallOptions): Promise<void>;
}
