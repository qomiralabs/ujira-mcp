// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// payouts.reconcile, the sweep the queue runs every two minutes. It finds
// payouts no job has moved for ten minutes, in every tenant, and queues a
// payout.reconcile job for each under that payout's own tenant. It reaches no
// chain and signs nothing: comparing a payout with the chain, and cancelling
// one that lapsed, are the jobs it queues.
//
// - The only read across tenants is the database's reconcile_targets, which
//   answers ids and positions and nothing else, so a bug here can at worst
//   queue a check on the wrong payout id, which that tenant's policies then
//   find nothing under.
// - Each run takes at most MAX_PER_RUN payouts and remembers where it stopped,
//   so a backlog is walked round by round, oldest move first, rather than the
//   same oldest payouts on every run.
// - A payout's check job is keyed by the payout, so a payout found again
//   before its check ran is queued once.
// - Each finished run beats the reconcile heartbeat, so a sweep that stops
//   running, or keeps failing, shows as stale in /healthz/deep and writes
//   reconcile_stale.

import {
  jobs,
  reconcileTargets,
  type CronJob,
  type Database,
  type ReconcileCursor,
  type ReconcileTarget,
} from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';
import { RECONCILE_MAX_AGE_MS, type Heartbeats } from './heartbeat.js';
import type { ScheduledTask } from './index.js';

export const RECONCILE_TASK = 'payouts.reconcile';

/** Every two minutes, as the job table in the design says. */
export const RECONCILE_SCHEDULE: CronJob = {
  task: RECONCILE_TASK,
  match: '*/2 * * * *',
  queue: 'reconcile',
  // The next tick is the retry; a failed run must not stack up behind it.
  maxAttempts: 1,
};

/** Long enough that a payout a job is working on is never picked. */
export const QUIET_SECONDS = 600;
export const PAGE_SIZE = 100;
export const MAX_PER_RUN = 500;

export interface SweepPorts {
  /** A page of targets after `after` in the sweep's order, at most `limit`. */
  readonly targets: (
    after: ReconcileCursor | undefined,
    limit: number,
  ) => Promise<readonly ReconcileTarget[]>;
  /** Queues the check under the target's own tenant. */
  readonly enqueue: (target: ReconcileTarget) => Promise<void>;
}

export interface SweepOptions {
  readonly ports: SweepPorts;
  readonly log: Log;
  readonly heartbeats?: Heartbeats;
  readonly pageSize?: number;
  readonly maxPerRun?: number;
  readonly now?: () => number;
}

export interface SweepRun {
  readonly queued: number;
  /** True when the run reached the end of the order, so the next starts over. */
  readonly complete: boolean;
}

export class ReconcileSweep {
  private readonly o: SweepOptions;
  private readonly now: () => number;
  private cursor: ReconcileCursor | undefined;

  constructor(options: SweepOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  /** One run. Throws, after its failure line, when a read or an enqueue failed. */
  async run(signal: AbortSignal): Promise<SweepRun> {
    const started = this.now();
    const pageSize = this.o.pageSize ?? PAGE_SIZE;
    const max = this.o.maxPerRun ?? MAX_PER_RUN;
    let queued = 0;
    let complete = false;
    try {
      while (queued < max) {
        signal.throwIfAborted();
        const limit = Math.min(pageSize, max - queued);
        const page = await this.o.ports.targets(this.cursor, limit);
        for (const target of page) {
          signal.throwIfAborted();
          await this.o.ports.enqueue(target);
          queued += 1;
          this.cursor = { position: target.position, payoutId: target.payoutId };
        }
        if (page.length < limit) {
          complete = true;
          this.cursor = undefined;
          break;
        }
      }
    } catch (error) {
      this.o.log(
        logLine('reconcile_run_failed', {
          level: 'error',
          queued,
          error: errorCode(error),
          ms: this.now() - started,
        }),
      );
      throw error;
    }
    this.o.heartbeats?.beat('reconcile');
    this.o.log(logLine('reconcile_run', { queued, complete, ms: this.now() - started }));
    return { queued, complete };
  }
}

/** The sweep as the worker role schedules it, beating the reconcile heartbeat. */
export function reconcileSweepTask(db: Database, log: Log, heartbeats?: Heartbeats): ScheduledTask {
  const sweep = new ReconcileSweep({
    ports: databaseSweepPorts(db),
    log,
    ...(heartbeats === undefined ? {} : { heartbeats }),
  });
  return {
    schedule: RECONCILE_SCHEDULE,
    run: async (signal) => {
      await sweep.run(signal);
    },
    heartbeat: { name: 'reconcile', maxAgeMs: RECONCILE_MAX_AGE_MS },
  };
}

/** The sweep's ports over the worker's database. */
export function databaseSweepPorts(db: Database): SweepPorts {
  return {
    targets: (after, limit) =>
      db.unscoped(
        (tx) =>
          reconcileTargets.page(tx, {
            quietSeconds: QUIET_SECONDS,
            ...(after === undefined ? {} : { after }),
            limit,
          }),
        'worker',
      ),
    enqueue: async (target) => {
      await db.withTenant(
        'worker',
        { principalId: target.principalId, projectId: target.projectId, scope: 'project' },
        async (tx) => jobs.enqueuePayout(tx, 'payout.reconcile', target.payoutId),
      );
    },
  };
}
