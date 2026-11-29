// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The worker role's scheduled tasks, with the queue and the database stood
// in for: each is handed to the runner as a handler and a cron line, and its
// heartbeat is expected from the moment the role starts until it stops.

import { describe, expect, it } from 'vitest';

import {
  DatabaseUnavailableError,
  type Database,
  type JobRunner,
  type JobRunnerOptions,
  type QueuedJob,
} from '../src/db/index.js';
import { Heartbeats, RECONCILE_MAX_AGE_MS } from '../src/worker/heartbeat.js';
import { startWorker, type ScheduledTask } from '../src/worker/index.js';
import { RECONCILE_SCHEDULE } from '../src/worker/reconcile-sweep.js';

const LOCAL = 'postgresql://login:local-only@127.0.0.1:54329/ujira';
const DB_ENV = {
  UJIRA_DB_APP_URL: LOCAL,
  UJIRA_DB_WORKER_URL: LOCAL,
  UJIRA_DB_MIGRATOR_URL: LOCAL,
  UJIRA_DB_TLS: 'off',
};

function fakeDatabase(): Database & { readonly closed: () => number } {
  let closes = 0;
  const refuse = () => Promise.reject(new Error('not used here'));
  return {
    withTenant: refuse,
    tenant: () => ({ transaction: refuse }),
    principal: () => ({ transaction: refuse }),
    unscoped: refuse,
    close: () => {
      closes += 1;
      return Promise.resolve();
    },
    closed: () => closes,
  };
}

const runner = (): JobRunner => ({ stop: () => Promise.resolve() });

function sweep(signals: AbortSignal[]): ScheduledTask {
  return {
    schedule: RECONCILE_SCHEDULE,
    run: (signal) => {
      signals.push(signal);
      return Promise.resolve();
    },
    heartbeat: { name: 'reconcile', maxAgeMs: RECONCILE_MAX_AGE_MS },
  };
}

describe('scheduled tasks in the worker role', () => {
  it('hands each to the runner as a handler and a cron line, and expects its heartbeat', async () => {
    const seen: JobRunnerOptions[] = [];
    const signals: AbortSignal[] = [];
    const heartbeats = new Heartbeats();
    const lines: string[] = [];
    const worker = await startWorker(DB_ENV, (line) => lines.push(line), {
      openDatabase: fakeDatabase,
      scheduledFor: () => [sweep(signals)],
      heartbeats,
      startRunner: (_config, options) => {
        seen.push(options);
        return Promise.resolve(runner());
      },
    });
    const options = seen[0];
    expect(options?.cron).toEqual([RECONCILE_SCHEDULE]);
    expect(Object.keys(options?.tasks ?? {})).toEqual(['payouts.reconcile']);
    expect(lines).toEqual(['ready, tasks payouts.reconcile, concurrency 4']);
    expect(heartbeats.state('reconcile').status).toBe('ok');

    // A tick runs the task with the job's own stop signal.
    const stop = new AbortController();
    const tick: QueuedJob = {
      id: '1',
      task: 'payouts.reconcile',
      payload: { _cron: { ts: '2026-11-28T10:02:00Z' } },
      attempt: 1,
      maxAttempts: 1,
      signal: stop.signal,
    };
    await options?.tasks['payouts.reconcile']?.(tick);
    expect(signals).toEqual([stop.signal]);

    // A stop on purpose is not a sweep gone quiet.
    await worker.stop();
    expect(heartbeats.state('reconcile').status).toBe('not_configured');
  });

  it('expects the heartbeat even while the queue waits for the database', async () => {
    const heartbeats = new Heartbeats();
    const worker = await startWorker(DB_ENV, () => undefined, {
      openDatabase: fakeDatabase,
      scheduledFor: () => [sweep([])],
      heartbeats,
      retryMs: 60_000,
      startRunner: () => Promise.reject(new DatabaseUnavailableError('ECONNREFUSED')),
    });
    expect(heartbeats.state('reconcile').status).toBe('ok');
    expect(heartbeats.state('reconcile').lastAt).toBeNull();
    await worker.stop();
  });

  it('forgets the heartbeat when the role refuses to start', async () => {
    const heartbeats = new Heartbeats();
    const db = fakeDatabase();
    await expect(
      startWorker(DB_ENV, () => undefined, {
        openDatabase: () => db,
        scheduledFor: () => [sweep([])],
        heartbeats,
        startRunner: () => Promise.reject(new Error('a bad schedule')),
      }),
    ).rejects.toThrow('a bad schedule');
    expect(heartbeats.state('reconcile').status).toBe('not_configured');
    expect(db.closed()).toBe(1);
  });

  it('closes the database again when building the scheduled tasks throws', async () => {
    const db = fakeDatabase();
    await expect(
      startWorker(DB_ENV, () => undefined, {
        openDatabase: () => db,
        scheduledFor: () => {
          throw new Error('no sweep');
        },
        startRunner: () => Promise.resolve(runner()),
      }),
    ).rejects.toThrow('no sweep');
    expect(db.closed()).toBe(1);
  });

  it('passes no cron at all when nothing is scheduled', async () => {
    const seen: JobRunnerOptions[] = [];
    const worker = await startWorker(DB_ENV, () => undefined, {
      openDatabase: fakeDatabase,
      startRunner: (_config, options) => {
        seen.push(options);
        return Promise.resolve(runner());
      },
    });
    expect(seen[0]).not.toHaveProperty('cron');
    await worker.stop();
  });
});
