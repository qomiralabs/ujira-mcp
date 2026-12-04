#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The image's entry point. Runs the roles named in UJIRA_ROLES (web, worker
// or web,worker; unset means both) and stops them on SIGTERM. Every line is
// one JSON object on stdout through the redacting sink in src/log.ts, with
// `service` naming the part that wrote it: ujira-server, ujira-mcp-http (the
// web role, the name the HTTP server has always logged as) or ujira-worker.
// A failure to start is one plain line on stderr.
//
// Before any role starts, the pending database migrations run, when
// UJIRA_DB_MIGRATOR_URL is set (src/db/migrate-start.ts). A failed run exits 1
// before the web role listens, so a deploy with a bad migration never passes
// its health check and the previous release keeps serving. The step takes the
// migrator and bootstrap URLs out of process.env when it is done, so no role
// can read them. The image runs the step in its own process instead
// (src/server/migrate-main.ts) and starts this one without them at all.

import { DatabaseConfigError, migrateBeforeStart, MigrationStartError } from '../db/index.js';
import { EngineError } from '../errors.js';
import { requireRecipientLabels, requireSealer } from '../keys/settings.js';
import { jsonLog } from '../log.js';
import { ChannelHealth } from '../worker/channel-upkeep.js';
import { Heartbeats } from '../worker/heartbeat.js';
import { startWorker } from '../worker/index.js';
import { reconcileSweepTask } from '../worker/reconcile-sweep.js';
import { retentionPruneTasks } from '../worker/retention-prunes.js';
import { webhookDeliveryJobs, webhookDispatchTask } from '../worker/webhook-tasks.js';
import { checkProcessConnectionBudget } from './connection-budget.js';
import { parseRoles } from './roles.js';
import { runServer, type RoleHandle } from './run.js';
import { ListenError, startWeb, WEB_GRACE_MS } from './web.js';
import {
  channelTasksFromEnv,
  forwardingTasksFromEnv,
  payoutTasksFromEnv,
  receiptSealTasksFromEnv,
} from './worker-tasks.js';

const prefixed = (service: string) =>
  jsonLog({ service, write: (json) => process.stdout.write(`${json}\n`) });
const log = prefixed('ujira-server');

function failed(error: unknown): never {
  // These messages name a setting or a code, never a value or a URL.
  const message =
    error instanceof EngineError ||
    error instanceof ListenError ||
    error instanceof DatabaseConfigError ||
    error instanceof MigrationStartError
      ? error.message
      : 'failed to start';
  process.stderr.write(`ujira-server: ${message}\n`);
  process.exit(1);
}

try {
  const roles = parseRoles(process.env['UJIRA_ROLES']);
  // Before the migrations, so a process that could exhaust the database
  // changes nothing on its way to being refused.
  checkProcessConnectionBudget(roles, process.env);
  await migrateBeforeStart(process.env, { log });
  const workerLog = prefixed('ujira-worker');
  // One record for both roles, so the web role's deep health check sees the
  // sweep the worker role runs in this process.
  const heartbeats = new Heartbeats();
  const channels = new ChannelHealth();
  await runServer({
    roles,
    factories: {
      web: () =>
        startWeb(process.env, prefixed('ujira-mcp-http'), WEB_GRACE_MS, heartbeats, channels),
      worker: async (): Promise<RoleHandle> => ({
        role: 'worker',
        ...(await startWorker(process.env, workerLog, {
          // A payout job reads its recipient, whose label is sealed.
          databaseKeys: () => ({
            recipientLabels: requireRecipientLabels(process.env, 'the worker role'),
          }),
          tasksFor: (db) => payoutTasksFromEnv(process.env, workerLog, db),
          jobsFor: (db) =>
            webhookDeliveryJobs(db, requireSealer(process.env, 'the worker role'), workerLog),
          scheduledFor: (db) => [
            reconcileSweepTask(db, workerLog, heartbeats),
            ...retentionPruneTasks(db, workerLog, heartbeats),
            ...receiptSealTasksFromEnv(process.env, workerLog, db),
            webhookDispatchTask(db, workerLog),
            ...channelTasksFromEnv(process.env, workerLog, db, channels),
            ...forwardingTasksFromEnv(process.env, workerLog, db),
          ],
          heartbeats,
        })),
      }),
    },
    proc: process,
    log,
  });
} catch (error) {
  failed(error);
}
