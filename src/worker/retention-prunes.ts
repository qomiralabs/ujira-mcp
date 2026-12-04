// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The retention prunes the queue runs every hour, one per table:
//
//   auth_challenges.prune     sign in challenges, once they lapse
//   wallet_challenges.prune   wallet challenges that proved nothing, two days after they lapse
//   sessions.prune            sign in sessions, 30 days after they end
//   rate_limit_buckets.prune  buckets no request touched for two days, full again under any limit
//   security_events.prune     security events, after 90 days
//   embed_sessions.prune      embed sessions, a week after they end
//   signing_requests.prune    signing requests nobody signed, 30 days after they lapse
//   idempotency_keys.prune    idempotency keys, once their answer lapses
//
// Each prune is one definer function in the database that removes those rows
// and nothing else, so the rule for what is still needed lives in one place
// and this file only calls it.
//
// - Each call removes one batch in its own transaction, so no delete holds
//   locks for long, and a run keeps calling until a batch comes back short.
// - A run stops after MAX_BATCHES batches. A backlog, say after the worker
//   was off for a week, is cleared over a few hours instead of in one run that
//   outlasts the tick.
// - Each prune has its own queue, so a slow run is never overtaken by the
//   next tick, and its own minute, so no two start together.
// - A finished run beats its heartbeat and logs how many rows went, never
//   which, so a prune that stops shows as stale in /healthz/deep.

import {
  authRetention,
  embedRetention,
  idempotencyRetention,
  rateLimitRetention,
  securityEventRetention,
  signingRequestRetention,
  walletChallengeRetention,
  type CronJob,
  type Database,
} from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';
import { PRUNE_MAX_AGE_MS, type Heartbeats, type PruneHeartbeat } from './heartbeat.js';
import type { ScheduledTask } from './index.js';

/** A transaction as db.unscoped hands it to the work. */
type UnscopedTransaction = Parameters<Parameters<Database['unscoped']>[0]>[0];

/** Well inside the statement timeout on an indexed delete. */
export const BATCH_SIZE = 1_000;
export const MAX_BATCHES = 100;

/** One batch removed, answering how many rows went. */
export type DeleteBatch = (batchSize: number) => Promise<number>;

export interface PruneDefinition {
  readonly schedule: CronJob;
  readonly heartbeat: PruneHeartbeat;
  /** The run's log event; a failed run logs it with `_failed` after it. */
  readonly event: string;
  readonly deleteBatch: (tx: UnscopedTransaction, batchSize: number) => Promise<number>;
  /** Rows per call, when a table needs other than BATCH_SIZE. */
  readonly batchSize?: number;
}

function hourly(table: string, minute: number): CronJob {
  return {
    task: `${table}.prune`,
    match: `${String(minute)} * * * *`,
    queue: `prune:${table}`,
    // The next tick is the retry; a failed run must not stack up behind it.
    maxAttempts: 1,
  };
}

/**
 * Every prune, ten minutes apart and off the hour that other schedules
 * favour, with the rate limit buckets in the one gap left.
 */
export const PRUNES: readonly PruneDefinition[] = [
  {
    schedule: hourly('auth_challenges', 7),
    heartbeat: 'auth_challenge_prune',
    event: 'auth_challenge_prune_run',
    deleteBatch: (tx, n) => authRetention.deleteExpiredChallenges(tx, n),
  },
  {
    schedule: hourly('wallet_challenges', 17),
    heartbeat: 'wallet_challenge_prune',
    event: 'wallet_challenge_prune_run',
    deleteBatch: (tx, n) => walletChallengeRetention.deleteExpired(tx, n),
  },
  {
    schedule: hourly('sessions', 27),
    heartbeat: 'session_prune',
    event: 'session_prune_run',
    deleteBatch: (tx, n) => authRetention.deleteExpiredSessions(tx, n),
  },
  {
    schedule: hourly('rate_limit_buckets', 32),
    heartbeat: 'rate_limit_bucket_prune',
    event: 'rate_limit_bucket_prune_run',
    deleteBatch: (tx, n) => rateLimitRetention.deleteRefilled(tx, n),
    // The table has no index on age, since every request would pay to keep
    // one, so each call reads it; fewer, larger calls read it less often.
    batchSize: 10_000,
  },
  {
    schedule: hourly('security_events', 37),
    heartbeat: 'security_event_prune',
    event: 'security_event_prune_run',
    deleteBatch: (tx, n) => securityEventRetention.deleteExpired(tx, n),
  },
  {
    schedule: hourly('embed_sessions', 47),
    heartbeat: 'embed_session_prune',
    event: 'embed_session_prune_run',
    deleteBatch: (tx, n) => embedRetention.deleteExpired(tx, n),
  },
  {
    schedule: hourly('signing_requests', 52),
    heartbeat: 'signing_request_prune',
    event: 'signing_request_prune_run',
    deleteBatch: (tx, n) => signingRequestRetention.deleteLapsed(tx, n),
  },
  {
    schedule: hourly('idempotency_keys', 57),
    heartbeat: 'idempotency_key_prune',
    event: 'idempotency_key_prune_run',
    deleteBatch: (tx, n) => idempotencyRetention.deleteExpired(tx, n),
  },
];

export interface PruneOptions {
  readonly deleteBatch: DeleteBatch;
  readonly event: string;
  readonly heartbeat: PruneHeartbeat;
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

/** Batch sizes for a test; production runs with each prune's own. */
export interface PruneTuning {
  readonly batchSize?: number;
  readonly maxBatches?: number;
}

/** One prune as the worker role schedules it, deleting through the worker login. */
export function pruneTask(
  definition: PruneDefinition,
  db: Database,
  log: Log,
  heartbeats?: Heartbeats,
  tuning: PruneTuning = {},
): ScheduledTask {
  const batchSize = tuning.batchSize ?? definition.batchSize;
  const prune = new RetentionPrune({
    deleteBatch: (n) => db.unscoped((tx) => definition.deleteBatch(tx, n), 'worker'),
    event: definition.event,
    heartbeat: definition.heartbeat,
    log,
    ...(heartbeats === undefined ? {} : { heartbeats }),
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(tuning.maxBatches === undefined ? {} : { maxBatches: tuning.maxBatches }),
  });
  return {
    schedule: definition.schedule,
    run: async (signal) => {
      await prune.run(signal);
    },
    heartbeat: { name: definition.heartbeat, maxAgeMs: PRUNE_MAX_AGE_MS },
  };
}

/** Every prune, as the worker role schedules them. */
export function retentionPruneTasks(
  db: Database,
  log: Log,
  heartbeats?: Heartbeats,
  tuning: PruneTuning = {},
): ScheduledTask[] {
  return PRUNES.map((definition) => pruneTask(definition, db, log, heartbeats, tuning));
}
