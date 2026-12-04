// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// webhooks.dispatch, the sweep the queue runs every minute. It finds the
// projects with a dispatch waiting, in every tenant, and queues a delivery job
// for each waiting dispatch under that project's own tenant. It reaches no
// receiver and reads no payload: sending is the jobs' work.
//
// - The only read across tenants is the database's webhook_dispatch_targets,
//   which answers tenant ids and nothing else.
// - A dispatch is marked queued in the same transaction that queues its job,
//   so two sweeps at once, or a sweep and a replay, queue it once.
// - Each run takes a bounded number of projects and of dispatches per project,
//   and remembers where it stopped, so one busy project cannot hold every
//   other project's deliveries back.

import type { CronJob, WebhookDispatchTarget } from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';

export const WEBHOOK_DISPATCH_TASK = 'webhooks.dispatch';

/** Every minute, the finest a schedule goes; a delivery waits at most about that long. */
export const WEBHOOK_DISPATCH_SCHEDULE: CronJob = {
  task: WEBHOOK_DISPATCH_TASK,
  match: '* * * * *',
  queue: 'webhooks-dispatch',
  // The next tick is the retry.
  maxAttempts: 1,
};

export const TARGET_PAGE = 100;
export const MAX_TARGETS_PER_RUN = 1000;
/** One transaction's worth of jobs. */
export const ENQUEUE_BATCH = 100;
export const MAX_PER_TARGET_PER_RUN = 2000;

export interface DispatchPorts {
  readonly targets: (
    after: WebhookDispatchTarget | undefined,
    limit: number,
  ) => Promise<readonly WebhookDispatchTarget[]>;
  /** Queues up to `limit` of the target's waiting dispatches; answers how many. */
  readonly enqueue: (target: WebhookDispatchTarget, limit: number) => Promise<number>;
}

export interface DispatchSweepOptions {
  readonly ports: DispatchPorts;
  readonly log: Log;
  readonly targetPage?: number;
  readonly maxTargets?: number;
  readonly batch?: number;
  readonly maxPerTarget?: number;
  readonly now?: () => number;
}

export interface DispatchRun {
  readonly projects: number;
  readonly queued: number;
  readonly complete: boolean;
}

export class WebhookDispatchSweep {
  private readonly o: DispatchSweepOptions;
  private readonly now: () => number;
  private cursor: WebhookDispatchTarget | undefined;

  constructor(options: DispatchSweepOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  async run(signal: AbortSignal): Promise<DispatchRun> {
    const started = this.now();
    const page = this.o.targetPage ?? TARGET_PAGE;
    const maxTargets = this.o.maxTargets ?? MAX_TARGETS_PER_RUN;
    const batch = this.o.batch ?? ENQUEUE_BATCH;
    const maxPerTarget = this.o.maxPerTarget ?? MAX_PER_TARGET_PER_RUN;
    let projects = 0;
    let queued = 0;
    let complete = false;
    try {
      while (projects < maxTargets) {
        signal.throwIfAborted();
        const limit = Math.min(page, maxTargets - projects);
        const targets = await this.o.ports.targets(this.cursor, limit);
        for (const target of targets) {
          let mine = 0;
          for (;;) {
            signal.throwIfAborted();
            const added = await this.o.ports.enqueue(target, batch);
            mine += added;
            if (added < batch || mine >= maxPerTarget) break;
          }
          queued += mine;
          projects += 1;
          this.cursor = target;
        }
        if (targets.length < limit) {
          complete = true;
          this.cursor = undefined;
          break;
        }
      }
    } catch (error) {
      this.o.log(
        logLine('webhook_dispatch_run_failed', {
          level: 'error',
          projects,
          queued,
          error: errorCode(error),
          ms: this.now() - started,
        }),
      );
      throw error;
    }
    this.o.log(
      logLine('webhook_dispatch_run', { projects, queued, complete, ms: this.now() - started }),
    );
    return { projects, queued, complete };
  }
}
