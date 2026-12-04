// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How many server backends this process can hold, counted before any role
// starts. Each role opens databases of its own: the web role one for its
// routes and one for the deep health probe, the worker role one for its
// tasks and the job runner's pool beside it. Each database has an app, a
// worker and a reader pool, and only the ones that reach the server directly
// hold a backend each; the ones behind the transaction pooler do not. The
// migration step is counted too, as the database settings count it.
//
// The shares are ceilings: a pool opens a connection only when it is used,
// and the web role opens its own database only when sign in or the Postgres
// store needs one. Counting it either way keeps the check true for any
// combination of those settings.

import {
  checkConnectionBudget,
  databaseServerBackends,
  DatabaseConfigError,
  jobRunnerPoolSize,
  loadServiceDatabaseConfig,
  MIGRATION_STEP_SHARE,
  onLoopback,
  serverBackends,
  type ConnectionShare,
  type DatabaseConfig,
} from '../db/index.js';
import { loadWorkerSettings } from '../worker/settings.js';
import type { Role } from './roles.js';

type Env = Readonly<Record<string, string | undefined>>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

/**
 * Every part of the process that can hold a server backend, with its share.
 * Empty when the process has no database, when its database is on this
 * machine, or when the database settings are invalid: the roles refuse or
 * report those themselves, as they did before this count existed, so the
 * web role still serves with a probe that says `config_invalid`.
 */
export function connectionShares(roles: readonly Role[], env: Env): readonly ConnectionShare[] {
  const web = roles.includes('web') && isSet(env['UJIRA_DB_APP_URL']);
  const worker = roles.includes('worker') && loadWorkerSettings(env).queue;
  if (!web && !worker) return [];
  let config: DatabaseConfig;
  try {
    config = loadServiceDatabaseConfig(env);
  } catch (error) {
    if (error instanceof DatabaseConfigError) return [];
    throw error;
  }
  // The budget is the hosted database's. A Postgres on this machine has no
  // pooler in front of it, so every pool reaches it directly, and its limits
  // are its own: a local run with the defaults would otherwise be refused.
  if ([config.app, config.worker, config.reader].every(onLoopback)) return [];
  const database = databaseServerBackends(config);
  const shares: ConnectionShare[] = [];
  if (web) {
    shares.push(
      { openedBy: 'web role', backends: database },
      { openedBy: 'deep health probe', backends: database },
    );
  }
  if (worker) {
    const runner = serverBackends({
      url: config.worker.url,
      poolSize: jobRunnerPoolSize(loadWorkerSettings(env).concurrency),
    });
    shares.push(
      { openedBy: 'worker role', backends: database },
      { openedBy: 'job runner', backends: runner },
    );
  }
  shares.push(MIGRATION_STEP_SHARE);
  return shares;
}

/** Refuses to start a process whose roles can hold more server backends than the budget. */
export function checkProcessConnectionBudget(roles: readonly Role[], env: Env): void {
  checkConnectionBudget(connectionShares(roles, env));
}
