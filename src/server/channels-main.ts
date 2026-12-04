#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Runs the channel upkeep once, now, rather than waiting for the worker's
// next tick: makes and funds the channel accounts UJIRA_CHANNELS asks for and
// tops up any that are low. Reads the same settings the worker does, as the
// worker login, and takes the same lock, so it never runs alongside the
// worker's own pass. `npm run channels:upkeep`.
//
// Prints one JSON line per step and a summary; never a key.

import { createDatabase, loadServiceDatabaseConfig } from '../db/index.js';
import { EngineError } from '../errors.js';
import { jsonLog, logLine } from '../log.js';
import { channelUpkeepFromEnv } from './worker-tasks.js';

const log = jsonLog({
  service: 'ujira-channels',
  write: (json) => process.stdout.write(`${json}\n`),
});

const db = createDatabase(loadServiceDatabaseConfig(process.env));
try {
  const upkeep = channelUpkeepFromEnv(process.env, log, db);
  if (upkeep === undefined) {
    throw new EngineError('config_invalid', 'set UJIRA_CHANNELS to how many channels to keep');
  }
  const run = await upkeep.run();
  log(logLine('channel_upkeep_once', { ...run }));
  process.exitCode = run.failed === 0 ? 0 : 1;
} catch (error) {
  // Settings and codes only: these messages never carry a value.
  const message = error instanceof EngineError ? error.message : 'the upkeep failed';
  process.stderr.write(`ujira-channels: ${message}\n`);
  process.exitCode = 1;
} finally {
  await db.close();
}
