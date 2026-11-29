// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Adding a payout's job. It runs in the transaction that writes the payout, so
// a rolled back write leaves no job and a committed one always has its job.
// No method takes a tenant id, a queue or a job key: the database function
// builds all three from the transaction's tenant and the task.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import type { PayoutJobQueue } from './payout-jobs.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

/**
 * The queued work on one payout. Each names its queue in the database:
 * `payout.advance` runs on `agent:<project id>`, one at a time per agent key;
 * `payout.execute` and `payout.cancel` on `executor`, one at a time for the
 * one executor key; `receipt.issue` and `payout.reconcile` on no queue, and
 * `payout.reconcile` after any payout work that is due, since it only reads.
 */
export const PAYOUT_JOB_TASKS = [
  'payout.advance',
  'payout.execute',
  'receipt.issue',
  'payout.reconcile',
  'payout.cancel',
] as const;
export type PayoutJobTask = (typeof PAYOUT_JOB_TASKS)[number];

/** Tries per job, the last of which moves the payout to needs_attention. */
export const MAX_JOB_ATTEMPTS = 10;

/** The longest a job may be put off, as the database bounds it. */
export const MAX_JOB_DELAY_SECONDS = 3600;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const jobs = {
  /**
   * Queues `task` for the payout. A second call for the same payout and task
   * while the first job waits replaces it, so a retried request makes one
   * job; one that finds it running queues the next run behind it.
   */
  enqueuePayout: async (db: Tx, task: PayoutJobTask, payoutId: string): Promise<bigint> => {
    if (!(PAYOUT_JOB_TASKS as readonly string[]).includes(task)) {
      throw new RepositoryInputError('task');
    }
    if (!UUID.test(payoutId)) throw new RepositoryInputError('payoutId');
    const { rows } = await sql<{ job_id: string }>`
      select ujira_jobs.enqueue_payout(${task}, ${payoutId}::uuid)::text as job_id
    `.execute(db);
    const [row] = rows;
    if (row === undefined) throw new Error('enqueue_payout returned no job');
    return BigInt(row.job_id);
  },

  /**
   * As enqueuePayout, to run `delaySeconds` from now, 1 to 3600. The worker
   * login only: it is how a job comes back to a payout that is waiting on
   * someone else, without spending a retry.
   */
  enqueuePayoutLater: async (
    db: Tx,
    task: PayoutJobTask,
    payoutId: string,
    delaySeconds: number,
  ): Promise<bigint> => {
    if (!(PAYOUT_JOB_TASKS as readonly string[]).includes(task)) {
      throw new RepositoryInputError('task');
    }
    if (!UUID.test(payoutId)) throw new RepositoryInputError('payoutId');
    if (
      !Number.isInteger(delaySeconds) ||
      delaySeconds < 1 ||
      delaySeconds > MAX_JOB_DELAY_SECONDS
    ) {
      throw new RepositoryInputError('delaySeconds');
    }
    const { rows } = await sql<{ job_id: string }>`
      select ujira_jobs.enqueue_payout_later(${task}, ${payoutId}::uuid, ${delaySeconds}::integer)::text as job_id
    `.execute(db);
    const [row] = rows;
    if (row === undefined) throw new Error('enqueue_payout_later returned no job');
    return BigInt(row.job_id);
  },
};

/** One payout the reconcile sweep should look at, with the tenant to look under. */
export interface ReconcileTarget {
  readonly principalId: string;
  readonly projectId: string;
  readonly payoutId: string;
  /**
   * When the payout last moved, to the microsecond, in UTC. A Date would
   * drop the microseconds, and a cursor that sorts before its own row would
   * hand that row back on every page.
   */
  readonly position: string;
}

/** Where a page of the sweep starts: after this payout, in the sweep's order. */
export interface ReconcileCursor {
  readonly position: string;
  readonly payoutId: string;
}

const POSITION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** The most targets one page may hold, as the database bounds it. */
export const MAX_RECONCILE_PAGE = 500;

/**
 * The one read across tenants the sweep makes, inside db.unscoped(), as the
 * worker. It runs one security definer function that answers ids and the
 * time each payout last moved, nothing else, so the sweep can only learn
 * which tenant to open next. Everything it then reads or writes about a
 * payout happens under that payout's own tenant.
 */
export const reconcileTargets = {
  page: async (
    db: Tx,
    request: {
      /** Only payouts no job has moved for at least this long. */
      readonly quietSeconds: number;
      readonly after?: ReconcileCursor;
      readonly limit: number;
    },
  ): Promise<readonly ReconcileTarget[]> => {
    const { quietSeconds, after, limit } = request;
    if (!Number.isInteger(quietSeconds) || quietSeconds < 60 || quietSeconds > 86_400) {
      throw new RepositoryInputError('quietSeconds');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECONCILE_PAGE) {
      throw new RepositoryInputError('limit');
    }
    if (after !== undefined && (!UUID.test(after.payoutId) || !POSITION.test(after.position))) {
      throw new RepositoryInputError('after');
    }
    const { rows } = await sql<{
      principal_id: string;
      project_id: string;
      payout_id: string;
      position: string;
    }>`
      select principal_id, project_id, payout_id,
             to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as position
        from ujira.reconcile_targets(
          ${quietSeconds}::integer,
          ${after?.position ?? null}::timestamptz,
          ${after?.payoutId ?? null}::uuid,
          ${limit}::integer
        )
    `.execute(db);
    return rows.map((row) => ({
      principalId: row.principal_id,
      projectId: row.project_id,
      payoutId: row.payout_id,
      position: row.position,
    }));
  },
};

/**
 * The job queue payouts.create writes a payout's first job to. Only the task
 * and the payout id are passed on: the database takes the tenant from the
 * transaction and builds the queue and the key itself, with the project in
 * front of the key, so whatever else a caller put in the job cannot reach
 * another tenant or another tenant's queue.
 */
export const payoutJobQueue: PayoutJobQueue = {
  enqueue: async (db, job) => {
    await jobs.enqueuePayout(db, job.task, job.payload.payoutId);
  },
};
