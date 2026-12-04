// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A Database for one test database that connects as the real service roles,
// so row level security applies exactly as in production. The migration
// pool logs in as the superuser that owns the test database, because a test
// that needs it is setting up, not exercising the policies.

import { randomBytes } from 'node:crypto';

import { createRecipientLabelProtector } from '../../keys/recipient-labels.js';
import { createSealer } from '../../keys/sealer.js';
import { loadDatabaseConfig, type FullDatabaseConfig } from '../config.js';
import { createDatabase, type Database, type DatabaseKeys } from '../database.js';
import { roleUrl, type TestDatabase } from './harness.js';

// Throwaway keys, made once per test process, so every Database a test file
// opens reads what the others wrote.
export const testRecipientLabels = createRecipientLabelProtector({
  sealer: createSealer(randomBytes(32).toString('base64')),
  current: { version: 1, key: randomBytes(32) },
});

// Every login as a full config, for a command that takes one, such as the
// label backfill.
export function testDatabaseConfig(
  roleUrls: Readonly<Record<string, string>>,
  database: TestDatabase,
  poolSize = 2,
): FullDatabaseConfig {
  return loadDatabaseConfig({
    UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
    UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
    UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', database.name),
    UJIRA_DB_MIGRATOR_URL: database.url,
    UJIRA_DB_TLS: 'off',
    UJIRA_DB_POOL_SIZE: String(poolSize),
  });
}

export function databaseAsServiceRoles(
  roleUrls: Readonly<Record<string, string>>,
  database: TestDatabase,
  poolSize = 2,
  keys: DatabaseKeys = { recipientLabels: testRecipientLabels },
): Database {
  return createDatabase(testDatabaseConfig(roleUrls, database, poolSize), {}, keys);
}
