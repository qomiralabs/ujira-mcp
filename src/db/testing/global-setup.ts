// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Starts one Postgres for the whole run, migrates a template database once,
// and hands the admin URL to the test workers. Vitest runs this before any
// test file and tears it down after the last one.
//
// The URL travels through `provide`, not through process.env: each test file
// runs in its own worker process, which does not see a change made to the
// environment here.

import { loadQueueInstallConfig } from '../config.js';
import { runMigrations } from '../migrate.js';
import { installJobQueue } from '../queue.js';
import { startHarness } from './container.js';
import { ADMIN_URL_KEY, ROLE_URLS_KEY } from './harness.js';
import { harnessStartupError } from './startup-error.js';

// vitest 5 does not export the global setup context type, so the one method
// used here is declared rather than imported.
interface SetupContext {
  readonly provide: <K extends 'dbAdminUrl' | 'dbRoleUrls'>(
    key: K,
    value: K extends 'dbAdminUrl' ? string : Record<string, string>,
  ) => void;
}

// How many of the migration runner's last lines a failure shows: enough for
// the file that failed and the statement it was running.
const MIGRATION_LOG_TAIL = 20;

export default async function setup({ provide }: SetupContext): Promise<() => Promise<void>> {
  const migrationLog: string[] = [];
  let harness: Awaited<ReturnType<typeof startHarness>>;
  try {
    harness = await startHarness(
      async (url) => {
        await runMigrations({
          databaseUrl: url,
          direction: 'up',
          log: (message) => {
            migrationLog.push(message);
          },
        });
      },
      // As a deployment does it: the worker login installs the queue it owns,
      // holding no right on the database beyond what the migrations gave it.
      async (templateUrlOf) => {
        await installJobQueue(
          loadQueueInstallConfig({
            UJIRA_DB_WORKER_URL: templateUrlOf('ujira_worker'),
            UJIRA_DB_TLS: 'off',
          }),
        );
      },
    );
  } catch (error) {
    throw harnessStartupError(error, migrationLog.slice(-MIGRATION_LOG_TAIL));
  }
  provide(ADMIN_URL_KEY, harness.adminUrl);
  provide(ROLE_URLS_KEY, { ...harness.roleUrls });
  return async () => {
    await harness.stop();
  };
}

declare module 'vitest' {
  interface ProvidedContext {
    dbAdminUrl: string;
    dbRoleUrls: Record<string, string>;
  }
}
