// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How long each pool keeps a connection nobody is using. No database is
// reached here: the settings are what the pools are built from.

import { describe, expect, it } from 'vitest';

import { loadDatabaseConfig } from './config.js';
import {
  IDLE_TIMEOUT_MS,
  KEEP_ALIVE_DELAY_MS,
  poolSettings,
  type DatabaseRole,
} from './database.js';

const config = loadDatabaseConfig({
  UJIRA_DB_APP_URL: 'postgresql://ujira_app:pw@db.example:6432/ujira',
  UJIRA_DB_WORKER_URL: 'postgresql://ujira_worker:pw@db.example:5432/ujira',
  UJIRA_DB_MIGRATOR_URL: 'postgresql://ujira_migrator:pw@db.example:5432/ujira',
  UJIRA_DB_POOL_SIZE: '4',
});

describe('poolSettings', () => {
  it('keeps one connection of the app pool open however quiet it gets', () => {
    expect(poolSettings('app', config.app)).toEqual({
      max: 4,
      min: 1,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
    });
  });

  it.each<[DatabaseRole, number]>([
    ['worker', 4],
    ['reader', 2],
    ['migration', 1],
  ])('lets every %s connection go once it has been idle long enough', (role, max) => {
    expect(poolSettings(role, config[role])).toEqual({
      max,
      min: 0,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
    });
  });

  it('keeps an idle connection longer than the driver default of 10 s, and probes it sooner', () => {
    expect(IDLE_TIMEOUT_MS).toBeGreaterThan(10_000);
    expect(KEEP_ALIVE_DELAY_MS).toBeLessThan(IDLE_TIMEOUT_MS);
  });

  it('never keeps more connections open than the pool may hold', () => {
    const smallest = loadDatabaseConfig({
      UJIRA_DB_APP_URL: 'postgresql://ujira_app:pw@db.example:6432/ujira',
      UJIRA_DB_WORKER_URL: 'postgresql://ujira_worker:pw@db.example:5432/ujira',
      UJIRA_DB_MIGRATOR_URL: 'postgresql://ujira_migrator:pw@db.example:5432/ujira',
      UJIRA_DB_POOL_SIZE: '1',
    });
    for (const role of ['app', 'worker', 'reader', 'migration'] as const) {
      const settings = poolSettings(role, smallest[role]);
      expect(settings.min).toBeLessThanOrEqual(settings.max);
    }
  });
});
