// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The worker role: runs queued payout jobs, and the scheduled sweeps, on the
// job queue in src/db. It never listens on a port.
//
// Without UJIRA_DB_WORKER_URL the queue is off and the role only keeps the
// process alive, as it did before the queue existed, so the image deploys
// ahead of its database. With it, every database setting must be valid or the
// role refuses to start. A database that is down at start does not stop the
// process: the web role in the same process keeps serving, and the queue tries
// again until it connects or the role is stopped.

import {
  createDatabase,
  DatabaseUnavailableError,
  loadServiceDatabaseConfig,
  startJobRunner,
  type CronJob,
  type Database,
  type DatabaseConfig,
  type DatabaseKeys,
  type JobHandler,
  type JobRunner,
  type JobRunnerOptions,
} from '../db/index.js';
import type { HeartbeatName, Heartbeats } from './heartbeat.js';
import { errorCode, payoutJobHandler, type PayoutTaskDefinition } from './payout-jobs.js';
import { loadWorkerSettings } from './settings.js';

export {
  errorCode,
  JobTargetMissingError,
  payoutJobHandler,
  payoutJobPayload,
  type PayoutJob,
  type PayoutJobPayload,
  type PayoutTaskDefinition,
  type WorkerTransaction,
} from './payout-jobs.js';
export { DEFAULT_CONCURRENCY, loadWorkerSettings, type WorkerSettings } from './settings.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface Worker {
  /** Takes no new jobs, hands back the ones in flight, and resolves when done. */
  stop(): Promise<void>;
}

/** Long, since the timer only keeps the event loop alive; it does no work. */
const KEEP_ALIVE_MS = 60 * 60 * 1000;

/** How long a queue that could not reach the database waits before it tries again. */
export const RETRY_START_MS = 10_000;

/** A task the queue runs on a schedule rather than for one payout. */
export interface ScheduledTask {
  readonly schedule: CronJob;
  /** One tick. A throw fails that tick; the next one runs all the same. */
  readonly run: (signal: AbortSignal) => Promise<void>;
  /** The heartbeat its ticks beat, expected from the moment the worker starts. */
  readonly heartbeat?: { readonly name: HeartbeatName; readonly maxAgeMs: number };
}

/** A task that is not about one payout, such as a webhook delivery, with its own handler. */
export interface WorkerJob {
  readonly task: string;
  readonly handler: JobHandler;
}

export interface WorkerDependencies {
  /** The tasks this process runs. A job of any other task waits in the queue. */
  readonly tasks?: readonly PayoutTaskDefinition[];
  /** As tasksFor, for the tasks that bring their own handler. */
  readonly jobsFor?: (db: Database) => readonly WorkerJob[];
  /**
   * Builds the tasks over the worker's database, only once the queue is on,
   * so a deployment without a database needs none of their keys. A throw
   * refuses the role, with the database closed again.
   */
  readonly tasksFor?: (db: Database) => readonly PayoutTaskDefinition[];
  /** As tasksFor, for the scheduled tasks. */
  readonly scheduledFor?: (db: Database) => readonly ScheduledTask[];
  /** Where the scheduled tasks beat; the web role's deep health check reads it. */
  readonly heartbeats?: Heartbeats;
  /**
   * The keys the worker's database hands its transactions, read only once
   * the queue is on, as tasksFor is. A throw refuses the role before anything
   * opens.
   */
  readonly databaseKeys?: () => DatabaseKeys;
  readonly openDatabase?: (config: DatabaseConfig, keys: DatabaseKeys) => Database;
  readonly startRunner?: (config: DatabaseConfig, options: JobRunnerOptions) => Promise<JobRunner>;
  readonly retryMs?: number;
}

function scheduledHandler(task: ScheduledTask): JobHandler {
  // The payload is the queue's own tick record; nothing in it is used.
  return async (queued) => task.run(queued.signal);
}

function keepAlive(): Worker {
  const alive = setInterval(() => undefined, KEEP_ALIVE_MS);
  let stopped = false;
  return {
    stop() {
      if (!stopped) {
        stopped = true;
        clearInterval(alive);
      }
      return Promise.resolve();
    },
  };
}

export async function startWorker(
  env: Env,
  log: (line: string) => void,
  dependencies: WorkerDependencies = {},
): Promise<Worker> {
  const settings = loadWorkerSettings(env);
  if (!settings.queue) {
    log('ready, queue off: UJIRA_DB_WORKER_URL is not set');
    return keepAlive();
  }
  const config = loadServiceDatabaseConfig(env);
  const start = dependencies.startRunner ?? startJobRunner;
  const retryMs = dependencies.retryMs ?? RETRY_START_MS;
  const keys = dependencies.databaseKeys?.() ?? {};
  const db =
    dependencies.openDatabase === undefined
      ? createDatabase(config, {}, keys)
      : dependencies.openDatabase(config, keys);
  let tasks: readonly PayoutTaskDefinition[];
  let jobs: readonly WorkerJob[];
  let scheduled: readonly ScheduledTask[];
  try {
    tasks = dependencies.tasks ?? dependencies.tasksFor?.(db) ?? [];
    jobs = dependencies.jobsFor?.(db) ?? [];
    scheduled = dependencies.scheduledFor?.(db) ?? [];
  } catch (error) {
    await db.close();
    throw error;
  }
  const entries: [string, JobHandler][] = [
    ...tasks.map((definition): [string, JobHandler] => [
      definition.task,
      payoutJobHandler(db, definition, log),
    ]),
    ...jobs.map((job): [string, JobHandler] => [job.task, job.handler]),
    ...scheduled.map((task): [string, JobHandler] => [task.schedule.task, scheduledHandler(task)]),
  ];
  const handlers: Record<string, JobHandler> = Object.fromEntries(entries);
  const options: JobRunnerOptions = {
    tasks: handlers,
    concurrency: settings.concurrency,
    log,
    ...(scheduled.length === 0 ? {} : { cron: scheduled.map((task) => task.schedule) }),
  };
  const named =
    [
      ...tasks.map((d) => d.task),
      ...jobs.map((j) => j.task),
      ...scheduled.map((t) => t.schedule.task),
    ].join(',') || 'none';
  // From the start, not from the first run: a queue that cannot reach the
  // database is exactly when a missing sweep has to show.
  const beats = scheduled.flatMap((task) => (task.heartbeat === undefined ? [] : [task.heartbeat]));
  for (const beat of beats) dependencies.heartbeats?.expect(beat.name, beat.maxAgeMs);
  const forget = (): void => {
    for (const beat of beats) dependencies.heartbeats?.forget(beat.name);
  };

  let runner: JobRunner | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  // The role keeps the process alive whatever the queue is doing, so a worker
  // alone never exits early while it waits for the database.
  const alive = keepAlive();

  const ready = (started: JobRunner): void => {
    runner = started;
    log(`ready, tasks ${named}, concurrency ${String(settings.concurrency)}`);
  };
  const later = (error: unknown): void => {
    log(`queue waiting for the database (${errorCode(error)}), next try in ${String(retryMs)} ms`);
    retry = setTimeout(() => {
      retry = undefined;
      void attempt();
    }, retryMs);
  };
  // Read through a call, since a stop can land while a start is awaited.
  const isStopped = (): boolean => stopped;
  const attempt = async (): Promise<void> => {
    if (isStopped()) return;
    try {
      const started = await start(config, options);
      if (isStopped()) {
        await started.stop();
        return;
      }
      ready(started);
    } catch (error) {
      if (!isStopped()) later(error);
    }
  };

  try {
    ready(await start(config, options));
  } catch (error) {
    // Anything but an outage is a fault in this deployment, which a retry
    // would only repeat, so the role refuses to start and says why.
    if (!(error instanceof DatabaseUnavailableError)) {
      forget();
      await alive.stop();
      await db.close();
      throw error;
    }
    later(error);
  }

  let stopping: Promise<void> | undefined;
  return {
    stop() {
      stopping ??= (async () => {
        stopped = true;
        if (retry !== undefined) clearTimeout(retry);
        // A stop on purpose is not a sweep gone quiet.
        forget();
        try {
          await runner?.stop();
        } finally {
          await alive.stop();
          await db.close();
        }
      })();
      return stopping;
    },
  };
}
