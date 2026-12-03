#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The server's migration step, alone in a process of its own. The image's
// entrypoint runs it before the server and then starts the server without
// UJIRA_DB_MIGRATOR_URL or UJIRA_DB_BOOTSTRAP_URL in its environment, so the
// web role, which faces the internet, never holds a login that owns the
// schema. A login deleted inside the server would still be readable in its
// /proc environ; one it was never given is not.
//
// It logs and fails exactly as the step does inside src/server/main.ts: one
// JSON line per event as ujira-server, and on failure one plain line on stderr
// and exit 1, so the deploy fails before anything listens.

import { MigrationStartError, migrateBeforeStart } from '../db/index.js';
import { jsonLog } from '../log.js';

const log = jsonLog({
  service: 'ujira-server',
  write: (json) => process.stdout.write(`${json}\n`),
});

try {
  await migrateBeforeStart(process.env, { log });
  // Explicit, so a handle the driver leaves open can never hold the server
  // back from starting. Writes to a pipe or a file are synchronous on Linux,
  // so every line above is out by now.
  process.exit(0);
} catch (error) {
  // The step's messages name a setting, never a URL; anything else is not
  // printed, since a driver error can carry its connection settings.
  const message = error instanceof MigrationStartError ? error.message : 'migrations failed';
  process.stderr.write(`ujira-server: ${message}\n`);
  process.exit(1);
}
