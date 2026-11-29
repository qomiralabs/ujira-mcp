// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The payout tasks the worker runs: payout.advance on the project's agent
// queue, payout.execute and payout.cancel on the executor queue, and
// payout.reconcile on no queue. Each runs one workflow step under the job's
// tenant. The two that move a payout forward share one dead letter path,
// needs_attention where the status allows it; the two that mend share
// another, which leaves the payout as it is for the next sweep. The
// receipt.issue jobs they queue are handled by the receipts module.

import type { TenantSession } from '../db/index.js';
import { logLine, type Log } from '../log.js';
import type {
  PayoutJobContext,
  PayoutStore,
  PayoutWorkflow,
  StepOutcome,
} from '../payouts/workflow.js';
import {
  JobTargetMissingError,
  type PayoutTaskDefinition,
  type WorkerTransaction,
} from './payout-jobs.js';
import { deadLetterPayout, leavePayout, tenantPayoutStore } from './payout-store.js';

type DeadLetter = (tx: WorkerTransaction, payoutId: string) => Promise<string | null>;

export interface PayoutTaskOptions {
  readonly workflow: PayoutWorkflow;
  readonly log: Log;
  /** The store a job's tenant session opens; the database one unless a test sets one. */
  readonly storeFor?: (tenant: TenantSession) => PayoutStore;
  /** For advance and execute. */
  readonly deadLetter?: DeadLetter;
  /** For reconcile and cancel. */
  readonly leave?: DeadLetter;
}

type Step = (job: PayoutJobContext, store: PayoutStore) => Promise<StepOutcome>;

export function payoutTasks(o: PayoutTaskOptions): readonly PayoutTaskDefinition[] {
  const storeFor = o.storeFor ?? tenantPayoutStore;
  const forward = o.deadLetter ?? deadLetterPayout;
  const leave = o.leave ?? leavePayout;
  const define = (
    task: PayoutTaskDefinition['task'],
    step: Step,
    deadLetter: DeadLetter,
  ): PayoutTaskDefinition => ({
    task,
    run: async (job, tenant) => {
      const outcome = await step(
        {
          principalId: job.principalId,
          projectId: job.projectId,
          payoutId: job.payoutId,
          signal: job.signal,
        },
        storeFor(tenant),
      );
      if (outcome === 'missing') throw new JobTargetMissingError();
      o.log(
        logLine('payout_step', {
          principalId: job.principalId,
          projectId: job.projectId,
          payoutId: job.payoutId,
          task,
          outcome,
          attempt: job.attempt,
        }),
      );
    },
    deadLetter: async (tx, job) => deadLetter(tx, job.payoutId),
  });
  const w = o.workflow;
  return [
    define('payout.advance', async (job, store) => w.advance(job, store), forward),
    define('payout.execute', async (job, store) => w.execute(job, store), forward),
    define('payout.reconcile', async (job, store) => w.reconcile(job, store), leave),
    define('payout.cancel', async (job, store) => w.cancelLapsed(job, store), leave),
  ];
}
