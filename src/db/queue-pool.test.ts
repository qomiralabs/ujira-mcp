// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The pool the queue library is handed. The library checks it for a listener
// on the pool and one on every client it connects, warns at start when either
// is missing, and installs its own, which log the driver's message whole. A
// lost connection, idle or in use, must be logged by code and never take the
// process down.

import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadQueueInstallConfig, loadServiceDatabaseConfig } from './config.js';
import { jobRunnerPoolSize, queuePool, startJobRunner } from './queue.js';
import { DatabaseUnavailableError } from './unavailable.js';

// Port 9 on loopback is the discard port; nothing listens there in CI.
const CLOSED = 'postgresql://ujira_worker:s@127.0.0.1:9/nothing';

const config = loadQueueInstallConfig({ UJIRA_DB_WORKER_URL: CLOSED, UJIRA_DB_TLS: 'off' });

const withHost = (code?: string): Error =>
  Object.assign(new Error('connect failed for user ujira_worker at db.internal.example'), {
    ...(code === undefined ? {} : { code, syscall: 'read' }),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the queue pool', () => {
  it('logs an idle connection the server ended by its code, and does not throw', async () => {
    const lines: string[] = [];
    const pool = queuePool(config, 2, (line) => lines.push(line));
    try {
      expect(() => pool.emit('error', withHost('ECONNRESET'))).not.toThrow();
      expect(lines).toEqual(['queue connection lost while idle (ECONNRESET)']);
    } finally {
      await pool.end();
    }
  });

  it('gives every client it connects a listener, so one lost while in use is logged and does not throw', async () => {
    const lines: string[] = [];
    const pool = queuePool(config, 2, (line) => lines.push(line));
    try {
      // pg takes its own listener off a client while it is checked out.
      const client = new EventEmitter();
      pool.emit('connect', client);
      expect(client.listenerCount('error')).toBe(1);
      expect(() => client.emit('error', withHost())).not.toThrow();
      expect(lines).toEqual(['queue connection lost while in use (unknown)']);
      expect(lines.join('\n')).not.toContain('db.internal.example');
    } finally {
      await pool.end();
    }
  });

  it('is sized two above the jobs the runner takes at once', () => {
    expect(jobRunnerPoolSize(4)).toBe(6);
    expect(jobRunnerPoolSize(1)).toBe(3);
  });
});

describe('starting the job runner', () => {
  it('draws no warning about missing error handlers from the library', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lines: string[] = [];
    // The library checks the pool before its first connection, so a database
    // that is not there still shows whether the warning would be printed.
    const service = loadServiceDatabaseConfig({
      UJIRA_DB_APP_URL: CLOSED,
      UJIRA_DB_WORKER_URL: CLOSED,
      UJIRA_DB_TLS: 'off',
    });
    const start = startJobRunner(service, {
      tasks: {},
      concurrency: 1,
      log: (line) => lines.push(line),
    });
    await expect(start).rejects.toBeInstanceOf(DatabaseUnavailableError);
    const warnings = warn.mock.calls.map((call) => call.map(String).join(' '));
    expect(warnings.filter((line) => line.includes('err.red/wpeh'))).toEqual([]);
    expect(lines.filter((line) => line.includes('error handlers'))).toEqual([]);
  });
});
