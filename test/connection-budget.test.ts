// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The connection budget a process is held to before any role starts: every
// pool its roles open, counted as server backends, so the direct pools and
// the job runner count and the pools behind the transaction pooler do not.

import { describe, expect, it } from 'vitest';

import { CONNECTION_BUDGET, DatabaseConfigError } from '../src/db/index.js';
import { checkProcessConnectionBudget, connectionShares } from '../src/server/connection-budget.js';

// As the hosted database is reached: the app through PgBouncer on 6432, the
// worker on the server itself.
const HOSTED = {
  UJIRA_DB_APP_URL: 'postgresql://ujira_app:s@db.example:6432/ujira',
  UJIRA_DB_WORKER_URL: 'postgresql://ujira_worker:s@db.example:5432/ujira',
};

const BOTH = ['web', 'worker'] as const;

describe('the connection shares of a process', () => {
  it('counts every pool both roles open, with the defaults, inside the budget', () => {
    // Three databases, each with a direct worker pool of 5, the job runner's
    // 4 plus 2, and the migration step's 1. The app and reader pools sit
    // behind the pooler and hold no backend of their own.
    expect(connectionShares(BOTH, HOSTED)).toEqual([
      { openedBy: 'web role', backends: 5 },
      { openedBy: 'deep health probe', backends: 5 },
      { openedBy: 'worker role', backends: 5 },
      { openedBy: 'job runner', backends: 6 },
      { openedBy: 'migration step', backends: 1 },
    ]);
    expect(() => {
      checkProcessConnectionBudget(BOTH, HOSTED);
    }).not.toThrow();
  });

  it('counts only the pools of the roles this process runs', () => {
    expect(connectionShares(['web'], HOSTED).map((s) => s.openedBy)).toEqual([
      'web role',
      'deep health probe',
      'migration step',
    ]);
    expect(connectionShares(['worker'], HOSTED).map((s) => s.openedBy)).toEqual([
      'worker role',
      'job runner',
      'migration step',
    ]);
  });

  it('counts the job runner by UJIRA_WORKER_CONCURRENCY', () => {
    const shares = connectionShares(['worker'], { ...HOSTED, UJIRA_WORKER_CONCURRENCY: '10' });
    expect(shares).toContainEqual({ openedBy: 'job runner', backends: 12 });
  });

  it('counts the app and reader pools when they reach the server directly', () => {
    const direct = {
      ...HOSTED,
      UJIRA_DB_APP_URL: 'postgresql://ujira_app:s@db.example:5432/ujira',
      UJIRA_DB_POOL_SIZE: '2',
    };
    // App 2, worker 2 and reader 2 in each of the three databases.
    expect(connectionShares(BOTH, direct)).toEqual([
      { openedBy: 'web role', backends: 6 },
      { openedBy: 'deep health probe', backends: 6 },
      { openedBy: 'worker role', backends: 6 },
      { openedBy: 'job runner', backends: 6 },
      { openedBy: 'migration step', backends: 1 },
    ]);
  });

  it('refuses a pool size that fits one database but not the three a process opens', () => {
    // 8 passes the settings' own check for one database (8 direct plus the
    // migration step's 1), but three worker pools of 8, the runner's 6 and
    // the migration step's 1 come to 31.
    const env = { ...HOSTED, UJIRA_DB_POOL_SIZE: '8' };
    expect(() => {
      checkProcessConnectionBudget(BOTH, env);
    }).toThrow(DatabaseConfigError);
    expect(() => {
      checkProcessConnectionBudget(BOTH, env);
    }).toThrow(
      `this process can hold 31 direct database connections (web role 8, deep health probe 8, worker role 8, job runner 6, migration step 1), over the ${String(CONNECTION_BUDGET.reservedForUs)} it may use of the database's ${String(CONNECTION_BUDGET.maxConnections)}; lower UJIRA_DB_POOL_SIZE or UJIRA_WORKER_CONCURRENCY`,
    );
    // The same size in a web only process: 8 + 8 + 1.
    expect(() => {
      checkProcessConnectionBudget(['web'], env);
    }).not.toThrow();
  });

  it('refuses a concurrency whose runner pushes the process over', () => {
    expect(() => {
      checkProcessConnectionBudget(BOTH, { ...HOSTED, UJIRA_WORKER_CONCURRENCY: '16' });
    }).toThrow('this process can hold 34 direct database connections');
  });

  it('never quotes a URL or a password in the refusal', () => {
    try {
      checkProcessConnectionBudget(BOTH, { ...HOSTED, UJIRA_DB_POOL_SIZE: '9' });
      expect.unreachable('the budget should refuse');
    } catch (error) {
      expect(String(error)).not.toMatch(/db\.example|ujira_worker|:s@/);
    }
  });

  it('counts nothing for a process with no database', () => {
    expect(connectionShares(BOTH, {})).toEqual([]);
    expect(connectionShares(['web'], { UJIRA_DB_WORKER_URL: HOSTED.UJIRA_DB_WORKER_URL })).toEqual(
      [],
    );
  });

  it('leaves a Postgres on this machine to its own limits', () => {
    const local = {
      UJIRA_DB_TLS: 'off',
      UJIRA_DB_APP_URL: 'postgresql://ujira_app:s@127.0.0.1:54329/ujira',
      UJIRA_DB_WORKER_URL: 'postgresql://ujira_worker:s@localhost:54329/ujira',
    };
    expect(connectionShares(BOTH, local)).toEqual([]);
  });

  it('leaves invalid database settings to the roles, which report them as before', () => {
    expect(connectionShares(BOTH, { ...HOSTED, UJIRA_DB_APP_URL: 'not a url' })).toEqual([]);
  });
});
