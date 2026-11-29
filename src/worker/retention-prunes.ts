// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The retention prunes the queue runs every hour: wallet challenges that never
// proved a destination, two days after they lapse, and embed sessions a week
// past their end. Each prune is one definer function in the database that
// removes those rows and nothing else, across every tenant, so the rule for
// what a tenant still needs lives in one place and this file only calls it.
//
// - Each call removes one batch in its own transaction, so no delete holds
//   locks for long, and a run keeps calling until a batch comes back short.
// - A run stops after MAX_BATCHES batches. A backlog, say after the worker
//   was off for a week, is cleared over a few hours instead of in one run that
//   outlasts the tick.
// - Each prune has its own queue, so a slow run is never overtaken by the
//   next tick, and its own minute, so the two never start together.
// - A finished run beats its heartbeat and logs how many rows went, never
//   which, so a prune that stops shows as stale in /healthz/deep.

import {
  embedRetention,
  walletChallengeRetention,
  type CronJob,
  type Database,
} from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';
import { PRUNE_MAX_AGE_MS, type HeartbeatName, type Heartbeats } from './heartbeat.js';
import type { ScheduledTask } from './index.js';

export const WALLET_CHALLENGE_PRUNE_TASK = 'wallet_challenges.prune';
export const EMBED_SESSION_PRUNE_TASK = 'embed_sessions.prune';

/** At minute 17 of every hour, off the hour that other schedules favour. */
export const WALLET_CHALLENGE_PRUNE_SCHEDULE: CronJob = {
  task: WALLET_CHALLENGE_PRUNE_TASK,
  match: '17 * * * *',
  queue: 'prune:wallet_challenges',
  // The next tick is the retry; a failed run must not stack up behind it.
  maxAttempts: 1,
};

/** At minute 47, half an hour from the other prune. */
export const EMBED_SESSION_PRUNE_SCHEDULE: CronJob = {
  task: EMBED_SESSION_PRUNE_TASK,
  match: '47 * * * *',
  queue: 'prune:embed_sessions',
  maxAttempts: 1,
};

/** Well inside the statement timeout on an indexed delete. */
export const BATCH_SIZE = 1_000;
export const MAX_BATCHES = 100;

/** One batch removed, answering how many rows went. */
export type DeleteBatch = (batchSize: number) => Promise<number>;

export interface PruneOptions {
  readonly deleteBatch: DeleteBatch;
  /** The run's log event; a failed run logs it with `_failed` after it. */
  readonly event: string;
  readonly heartbeat: HeartbeatName;
  readonly log: Log;
  readonly heartbeats?: Heartbeats;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly now?: () => number;
}

export interface PruneRun {
  readonly removed: number;
  /** False when the run stopped at its batch limit with rows still to go. */
  readonly complete: boolean;
}

export class RetentionPrune {
  private readonly o: PruneOptions;
  private readonly now: () => number;

  constructor(options: PruneOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  /** One run. Throws, after its failure line, when a batch failed or the worker is stopping. */
  async run(signal: AbortSignal): Promise<PruneRun> {
    const started = this.now();
    const batchSize = this.o.batchSize ?? BATCH_SIZE;
    const maxBatches = this.o.maxBatches ?? MAX_BATCHES;
    let removed = 0;
    let complete = false;
    try {
      for (let batches = 0; batches < maxBatches; batches += 1) {
        signal.throwIfAborted();
        const batch = await this.o.deleteBatch(batchSize);
        removed += batch;
        if (batch < batchSize) {
          complete = true;
          break;
        }
      }
    } catch (error) {
      this.o.log(
        logLine(`${this.o.event}_failed`, {
          level: 'error',
          removed,
          error: errorCode(error),
          ms: this.now() - started,
        }),
      );
      throw error;
    }
    this.o.heartbeats?.beat(this.o.heartbeat);
    this.o.log(logLine(this.o.event, { removed, complete, ms: this.now() - started }));
    return { removed, complete };
  }
}

/** Batch sizes for a test; production runs with the defaults. */
export interface PruneTuning {
  readonly batchSize?: number;
  readonly maxBatches?: number;
}

function pruneTask(
  schedule: CronJob,
  heartbeat: HeartbeatName,
  event: string,
  deleteBatch: DeleteBatch,
  log: Log,
  heartbeats: Heartbeats | undefined,
  tuning: PruneTuning,
): ScheduledTask {
  const prune = new RetentionPrune({
    deleteBatch,
    event,
    heartbeat,
    log,
    ...(heartbeats === undefined ? {} : { heartbeats }),
    ...tuning,
  });
  return {
    schedule,
    run: async (signal) => {
      await prune.run(signal);
    },
    heartbeat: { name: heartbeat, maxAgeMs: PRUNE_MAX_AGE_MS },
  };
}

/** The wallet challenge prune as the worker role schedules it. */
export function walletChallengePruneTask(
  db: Database,
  log: Log,
  heartbeats?: Heartbeats,
  tuning: PruneTuning = {},
): ScheduledTask {
  return pruneTask(
    WALLET_CHALLENGE_PRUNE_SCHEDULE,
    'wallet_challenge_prune',
    'wallet_challenge_prune_run',
    (batchSize) =>
      db.unscoped((tx) => walletChallengeRetention.deleteExpired(tx, batchSize), 'worker'),
    log,
    heartbeats,
    tuning,
  );
}

/** The embed session prune as the worker role schedules it. */
export function embedSessionPruneTask(
  db: Database,
  log: Log,
  heartbeats?: Heartbeats,
  tuning: PruneTuning = {},
): ScheduledTask {
  return pruneTask(
    EMBED_SESSION_PRUNE_SCHEDULE,
    'embed_session_prune',
    'embed_session_prune_run',
    (batchSize) => db.unscoped((tx) => embedRetention.deleteExpired(tx, batchSize), 'worker'),
    log,
    heartbeats,
    tuning,
  );
}
