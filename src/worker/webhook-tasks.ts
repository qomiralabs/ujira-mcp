// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The webhook work the worker role runs: the sweep that queues a delivery job
// for every waiting dispatch, and the delivery job itself, which opens the
// endpoint's sealed secret under UJIRA_KEY_ENCRYPTION_KEY, signs and sends.

import { WEBHOOK_DELIVER_TASK, type Database } from '../db/index.js';
import type { Sealer } from '../keys/sealer.js';
import type { Log } from '../log.js';
import { webhookDeliveryHandler } from '../webhooks/delivery.js';
import { WEBHOOK_DISPATCH_SCHEDULE, WebhookDispatchSweep } from '../webhooks/dispatch-sweep.js';
import { postgresDeliveryStore, postgresDispatchPorts } from '../webhooks/postgres-store.js';
import { createWebhookSender, type WebhookSender } from '../webhooks/sender.js';
import type { ScheduledTask, WorkerJob } from './index.js';

export function webhookDispatchTask(db: Database, log: Log): ScheduledTask {
  const sweep = new WebhookDispatchSweep({ ports: postgresDispatchPorts(db), log });
  return {
    schedule: WEBHOOK_DISPATCH_SCHEDULE,
    run: async (signal) => {
      await sweep.run(signal);
    },
  };
}

export function webhookDeliveryJobs(
  db: Database,
  sealer: Sealer,
  log: Log,
  sender: WebhookSender = createWebhookSender(),
): readonly WorkerJob[] {
  return [
    {
      task: WEBHOOK_DELIVER_TASK,
      handler: webhookDeliveryHandler({ store: postgresDeliveryStore(db), sealer, sender, log }),
    },
  ];
}
