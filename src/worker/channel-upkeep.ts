// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Keeps the pool of channel accounts the executor's sends go out from: makes
// as many as UJIRA_CHANNELS asks for, funds each from the fee sponsor, and
// tops up any that runs low on XLM for fees. Channels hold that XLM and
// nothing else; no principal's funds ever reach one.
//
// A run reads what is stored and what the chain shows before it sends, so a
// repeated or overlapping run does no harm: a pending channel whose account
// already exists is only marked active, and the create sends nothing then.
// Runs also take one lock across instances, so two never make channels at
// once. Each step is recorded as it lands: the key is stored, sealed, before
// its account is created, so a run that dies in between leaves a pending row
// the next run finishes, never an account whose key is lost.

import { z } from 'zod';

import { callOptions, type CallOptions } from '../chain/adapter.js';
import type { ChannelAccounts } from '../chain/channels.js';
import { AccountBusyError, type SharedLock } from '../chain/turns.js';
import type { TxSigner } from '../chain/types.js';
import type {
  ChannelAccount,
  CronJob,
  NewChannelAccount,
  SealedChannelAccount,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import { openChannelKey, sealChannelKey } from '../keys/channel-keys.js';
import type { Sealer } from '../keys/sealer.js';
import { errorCode, logLine, type Log } from '../log.js';
import type { ScheduledTask } from './index.js';

export const CHANNEL_UPKEEP_TASK = 'channels.upkeep';

/** Every five minutes: a channel spends well under a hundredth of its float in that time. */
export const CHANNEL_UPKEEP_SCHEDULE: CronJob = {
  task: CHANNEL_UPKEEP_TASK,
  match: '*/5 * * * *',
  queue: 'channels',
  // The next tick is the retry.
  maxAttempts: 1,
};

/** Three missed runs and the health check calls the pool's state stale. */
export const CHANNEL_UPKEEP_MAX_AGE_MS = 15 * 60_000;

/** The lock name runs take across instances. */
export const CHANNEL_UPKEEP_LOCK = 'ujira.channel_upkeep';

/** Funding a new account waits for its ledger. */
const SEND_TIMEOUT_MS = 120_000;
const READ_TIMEOUT_MS = 10_000;

/** Channels made in one run at most, so a large count fills in over a few runs. */
export const MAX_NEW_PER_RUN = 10;

export interface ChannelSettings {
  /** How many channels to keep; 0 turns channels off. */
  readonly count: number;
  /** What a new channel starts with, and what a top up brings one back to, in stroops. */
  readonly fundStroops: bigint;
  /** A channel under this is topped up, in stroops. */
  readonly lowStroops: bigint;
}

type Env = Readonly<Record<string, string | undefined>>;

const stroops = (min: bigint, max: bigint) =>
  z
    .string()
    .regex(/^\d{1,15}$/)
    .transform((s) => BigInt(s))
    .refine((n) => n >= min && n <= max);

const settingsSchema = z
  .object({
    UJIRA_CHANNELS: z
      .string()
      .regex(/^\d{1,3}$/)
      .transform((s) => Number.parseInt(s, 10))
      .pipe(z.int().min(0).max(100))
      .default(0),
    // 5 XLM: a payout execute costs about 0.01 XLM in fees on testnet, so a
    // channel goes hundreds of payouts between top ups.
    UJIRA_CHANNEL_FUND_STROOPS: stroops(20_000_000n, 10_000_000_000n).default(50_000_000n),
    // 2 XLM: one base reserve of 1 XLM is locked, so this leaves a full XLM for fees.
    UJIRA_CHANNEL_LOW_STROOPS: stroops(10_000_001n, 10_000_000_000n).default(20_000_000n),
  })
  .refine((s) => s.UJIRA_CHANNEL_FUND_STROOPS > s.UJIRA_CHANNEL_LOW_STROOPS, {
    path: ['UJIRA_CHANNEL_FUND_STROOPS'],
  });

export function loadChannelSettings(env: Env): ChannelSettings {
  const present = Object.fromEntries(
    Object.keys(settingsSchema.shape).flatMap((k) =>
      env[k] === undefined || env[k] === '' ? [] : [[k, env[k]]],
    ),
  );
  const parsed = settingsSchema.safeParse(present);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(', ');
    throw new EngineError(
      'config_invalid',
      `${names} must be a whole number in range: UJIRA_CHANNELS 0 to 100, the stroop amounts above the base reserve, and the fund above the low line`,
    );
  }
  return {
    count: parsed.data.UJIRA_CHANNELS,
    fundStroops: parsed.data.UJIRA_CHANNEL_FUND_STROOPS,
    lowStroops: parsed.data.UJIRA_CHANNEL_LOW_STROOPS,
  };
}

/** The database side, as the worker login reaches it. */
export interface ChannelStore {
  list(network: string): Promise<ChannelAccount[]>;
  add(account: NewChannelAccount): Promise<ChannelAccount>;
  sealed(id: string): Promise<SealedChannelAccount | undefined>;
  activate(id: string): Promise<boolean>;
  recordBalance(id: string, stroops: bigint): Promise<void>;
}

/** What the deep health check says about the channels. */
export interface ChannelReport {
  readonly status: 'ok' | 'low' | 'failing' | 'stale' | 'not_configured';
  readonly desired?: number;
  readonly active?: number;
  /** Active channels still under the low line after the run. */
  readonly low?: number;
  /** ISO 8601 of the last run, or null before the first. */
  readonly checkedAt?: string | null;
  readonly code?: string;
}

interface Recorded {
  readonly at: number;
  readonly active: number;
  readonly low: number;
  readonly code?: string;
}

/**
 * The pool's state as the last upkeep run found it, in process, as the
 * heartbeats are: testnet runs the web and worker roles in one service.
 */
export class ChannelHealth {
  private desired: number | undefined;
  private since = 0;
  private last: Recorded | undefined;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  expect(desired: number): void {
    this.desired = desired;
    this.since = this.now();
  }

  record(r: { readonly active: number; readonly low: number; readonly code?: string }): void {
    this.last = { at: this.now(), ...r };
  }

  forget(): void {
    this.desired = undefined;
    this.last = undefined;
  }

  state(): ChannelReport {
    const desired = this.desired;
    if (desired === undefined) return { status: 'not_configured' };
    const last = this.last;
    const age = this.now() - (last?.at ?? this.since);
    const base = {
      desired,
      active: last?.active ?? 0,
      low: last?.low ?? 0,
      checkedAt: last === undefined ? null : new Date(last.at).toISOString(),
    };
    if (age > CHANNEL_UPKEEP_MAX_AGE_MS) return { status: 'stale', ...base };
    if (last === undefined) return { status: 'ok', ...base };
    if (last.code !== undefined) return { status: 'failing', ...base, code: last.code };
    return { status: last.active < desired || last.low > 0 ? 'low' : 'ok', ...base };
  }
}

export interface ChannelUpkeepOptions {
  readonly settings: ChannelSettings;
  readonly network: string;
  readonly store: ChannelStore;
  readonly accounts: ChannelAccounts;
  readonly sealer: Sealer;
  /** Pays for every channel and top up: the fee sponsor. */
  readonly funder: TxSigner;
  readonly log: Log;
  readonly health?: ChannelHealth;
  /** Keeps runs on several instances apart; without it they are kept apart in this process only. */
  readonly exclusive?: SharedLock;
  readonly readTimeoutMs?: number;
  readonly sendTimeoutMs?: number;
}

export interface UpkeepRun {
  /** False when another instance was running the upkeep, so this one did nothing. */
  readonly ran: boolean;
  readonly created: number;
  readonly toppedUp: number;
  readonly active: number;
  readonly low: number;
  /** Channels a step failed on this run; each is tried again on the next. */
  readonly failed: number;
}

const SKIPPED: UpkeepRun = { ran: false, created: 0, toppedUp: 0, active: 0, low: 0, failed: 0 };

export class ChannelUpkeep {
  private readonly o: ChannelUpkeepOptions;
  private running: Promise<UpkeepRun> | undefined;

  constructor(options: ChannelUpkeepOptions) {
    this.o = options;
  }

  private read(signal?: AbortSignal): CallOptions {
    const o = callOptions('channels', this.o.readTimeoutMs ?? READ_TIMEOUT_MS);
    return signal === undefined ? o : { ...o, signal: AbortSignal.any([o.signal, signal]) };
  }

  private send(signal?: AbortSignal): CallOptions {
    const o = callOptions('channels', this.o.sendTimeoutMs ?? SEND_TIMEOUT_MS);
    return signal === undefined ? o : { ...o, signal: AbortSignal.any([o.signal, signal]) };
  }

  /** One run, or nothing when another instance holds the upkeep. */
  async run(signal?: AbortSignal): Promise<UpkeepRun> {
    if (this.running !== undefined) return SKIPPED;
    this.running = this.guarded(signal);
    try {
      const result = await this.running;
      if (result.ran) {
        this.o.health?.record({ active: result.active, low: result.low });
      }
      return result;
    } catch (error) {
      this.o.health?.record({ active: 0, low: 0, code: errorCode(error) });
      this.o.log(logLine('channel_upkeep_failed', { level: 'error', error: errorCode(error) }));
      throw error;
    } finally {
      this.running = undefined;
    }
  }

  private async guarded(signal?: AbortSignal): Promise<UpkeepRun> {
    const exclusive = this.o.exclusive;
    if (exclusive === undefined) return this.once(signal);
    try {
      // A short wait: another instance running it is the answer, not a fault.
      return await exclusive(CHANNEL_UPKEEP_LOCK, 50, () => this.once(signal));
    } catch (error) {
      if (error instanceof AccountBusyError) return SKIPPED;
      throw error;
    }
  }

  private async once(signal?: AbortSignal): Promise<UpkeepRun> {
    const s = this.o.settings;
    const stored = await this.o.store.list(this.o.network);
    let created = 0;
    let failed = 0;
    const active: ChannelAccount[] = stored.filter((c) => c.status === 'active');
    // Finish the ones an earlier run stored and did not get onto the chain.
    for (const pending of stored.filter((c) => c.status === 'pending')) {
      if (await this.bringUp(pending, signal)) {
        active.push(pending);
      } else {
        failed += 1;
      }
    }
    const wanted = Math.min(MAX_NEW_PER_RUN, s.count - active.length - failed);
    for (let i = 0; i < wanted; i += 1) {
      const key = this.o.accounts.generate();
      const row = await this.o.store.add(sealChannelKey(this.o.sealer, this.o.network, key));
      if (await this.bringUp(row, signal)) {
        active.push(row);
        created += 1;
      } else {
        failed += 1;
      }
    }
    let toppedUp = 0;
    let low = 0;
    for (const channel of active) {
      const outcome = await this.keepFunded(channel, signal);
      if (outcome === 'topped_up') toppedUp += 1;
      if (outcome === 'low') low += 1;
      if (outcome === 'failed') {
        failed += 1;
        low += 1;
      }
    }
    const result = { ran: true, created, toppedUp, active: active.length, low, failed };
    this.o.log(logLine('channel_upkeep', { ...result, desired: s.count }));
    return result;
  }

  /** Creates the account of a stored key and marks it active; false when a step failed. */
  private async bringUp(channel: ChannelAccount, signal?: AbortSignal): Promise<boolean> {
    try {
      const sealed = await this.o.store.sealed(channel.id);
      if (sealed === undefined) return false;
      // Opening it proves the stored key is the account's before any XLM goes to it.
      openChannelKey(this.o.sealer, this.o.accounts, sealed);
      await this.o.accounts.create(
        channel.publicKey,
        this.o.settings.fundStroops,
        this.o.funder,
        this.send(signal),
      );
      await this.o.store.activate(channel.id);
      await this.o.store.recordBalance(channel.id, this.o.settings.fundStroops);
      this.o.log(logLine('channel_created', { channel: channel.id }));
      return true;
    } catch (error) {
      this.o.log(
        logLine('channel_create_failed', {
          level: 'warn',
          channel: channel.id,
          error: errorCode(error),
        }),
      );
      return false;
    }
  }

  private async keepFunded(
    channel: ChannelAccount,
    signal?: AbortSignal,
  ): Promise<'ok' | 'topped_up' | 'low' | 'failed'> {
    const s = this.o.settings;
    try {
      const balance = await this.o.accounts.balance(channel.publicKey, this.read(signal));
      if (balance === null) {
        // An active channel whose account is gone cannot send; a person
        // retires it, and the next run makes a replacement.
        this.o.log(logLine('channel_missing', { level: 'error', channel: channel.id }));
        return 'low';
      }
      await this.o.store.recordBalance(channel.id, balance);
      if (balance >= s.lowStroops) return 'ok';
      await this.o.accounts.topUp(
        channel.publicKey,
        s.fundStroops - balance,
        this.o.funder,
        this.send(signal),
      );
      await this.o.store.recordBalance(channel.id, s.fundStroops);
      this.o.log(
        logLine('channel_topped_up', {
          channel: channel.id,
          fromStroops: balance,
          toStroops: s.fundStroops,
        }),
      );
      return 'topped_up';
    } catch (error) {
      this.o.log(
        logLine('channel_top_up_failed', {
          level: 'warn',
          channel: channel.id,
          error: errorCode(error),
        }),
      );
      return 'failed';
    }
  }
}

/** The upkeep as a scheduled task of the worker. */
export function channelUpkeepTask(upkeep: ChannelUpkeep): ScheduledTask {
  return {
    schedule: CHANNEL_UPKEEP_SCHEDULE,
    run: async (signal) => {
      await upkeep.run(signal);
    },
  };
}
