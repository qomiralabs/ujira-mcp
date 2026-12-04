// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What another package's tests need to run against a real database: a fresh
// database per file and a Database logged in as the real service roles. The
// container itself starts in this package's global setup, which a test project
// names in the root vitest config.

export { testAccount, testAccounts, testContract, testHex32 } from './accounts.js';
export { createTestDatabase, roleUrl, type TestDatabase } from './harness.js';
export { databaseAsServiceRoles, testDatabaseConfig, testRecipientLabels } from './databases.js';
export { ownerQuery } from './owner.js';
export { queueFixture, type QueueFixture, type QueueRow } from './queue-fixture.js';
export {
  newPayout,
  payoutWorld,
  TESTNET,
  usdc,
  type PayoutWorld,
  type PayoutWorldOptions,
} from './payout-fixture.js';
