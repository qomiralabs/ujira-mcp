// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// receipts.seal, the sweep the queue runs every hour. For each project with
// work, oldest first, it gathers the seals in no batch yet into batches,
// signs each batch root with the receipt key, and publishes every root not
// yet published on chain from the receipt key's account.
//
// - The only read across tenants is the database's receipt_seal_targets,
//   which answers tenant ids and nothing else. Everything else runs under the
//   project's own tenant, so a bug here can at worst batch nothing.
// - Publishing is outside every database transaction and outside the payout
//   path: a chain that is down leaves batches waiting, and no receipt or
//   payout is held up. Each failure is counted on its batch; after
//   PUBLISH_ATTEMPTS the batch is given up on with an error line, and its
//   seals still check by their signatures. Roots go out one at a time,
//   since they share one account's sequence.
// - A publication whose answer was lost may still have landed. It counts as
//   a failure and goes out again next time: a root on chain twice proves the
//   same thing, and costs one more fee.

import {
  ChainError,
  callOptions,
  type DigestPublisher,
  type MessageSigner,
  type TxSigner,
} from '../chain/adapter.js';
import {
  MAX_SEAL_BATCH,
  receiptSeals,
  receiptSealTargets,
  type CronJob,
  type Database,
  type PublishOutcome,
  type SealBatch,
  type SealTarget,
} from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';
import { batchFor } from '../receipts/seal.js';
import type { ScheduledTask } from './index.js';
import type { WorkerTransaction } from './payout-jobs.js';

export const SEAL_TASK = 'receipts.seal';

/** Hourly, off the hour, so it does not start with every other job that runs on it. */
export const SEAL_SCHEDULE: CronJob = {
  task: SEAL_TASK,
  match: '17 * * * *',
  queue: 'receipt-seals',
  // The next tick is the retry; a failed run must not stack up behind it.
  maxAttempts: 1,
};

/** Two days of hourly tries before a batch is given up on. */
export const PUBLISH_ATTEMPTS = 48;
export const MAX_PROJECTS_PER_RUN = 100;
/** Batches one project may add in one run; the rest wait for the next. */
export const BATCHES_PER_PROJECT = 4;
/** Publications in one run, so a run ends well inside its hour. */
export const MAX_PUBLISHED_PER_RUN = 100;
/** A send and the wait for its ledger. */
export const PUBLISH_TIMEOUT_MS = 100_000;

export interface SealSweepPorts {
  readonly targets: (limit: number) => Promise<readonly SealTarget[]>;
  /** Batches the project's waiting seals, at most `max` batches; answers how many it wrote. */
  readonly batch: (target: SealTarget, signer: MessageSigner, max: number) => Promise<number>;
  readonly unpublished: (target: SealTarget, limit: number) => Promise<readonly SealBatch[]>;
  readonly record: (
    target: SealTarget,
    batchId: string,
    outcome: PublishOutcome,
  ) => Promise<SealBatch | undefined>;
}

export interface SealSweepOptions {
  readonly ports: SealSweepPorts;
  readonly chain: Pick<DigestPublisher, 'network' | 'publishDigest'>;
  /** Signs batch roots. */
  readonly signer: MessageSigner;
  /** Sends the publications; the same key as `signer`, so its account is the one known. */
  readonly publisher: TxSigner;
  readonly log: Log;
  readonly now?: () => number;
}

export interface SealSweepRun {
  readonly projects: number;
  readonly batched: number;
  readonly published: number;
  readonly failed: number;
}

export class ReceiptSealSweep {
  private readonly o: SealSweepOptions;
  private readonly now: () => number;

  constructor(options: SealSweepOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  /** One run. Throws, after its failure line, when a database read or write failed. */
  async run(signal: AbortSignal): Promise<SealSweepRun> {
    const started = this.now();
    let projects = 0;
    let batched = 0;
    let published = 0;
    let failed = 0;
    try {
      const targets = await this.o.ports.targets(MAX_PROJECTS_PER_RUN);
      for (const target of targets) {
        signal.throwIfAborted();
        projects += 1;
        batched += await this.o.ports.batch(target, this.o.signer, BATCHES_PER_PROJECT);
        const room = MAX_PUBLISHED_PER_RUN - published - failed;
        if (room <= 0) continue;
        for (const batch of await this.o.ports.unpublished(target, Math.min(room, 100))) {
          signal.throwIfAborted();
          if (await this.publish(target, batch)) published += 1;
          else failed += 1;
        }
      }
    } catch (error) {
      this.o.log(
        logLine('receipt_seal_run_failed', {
          level: 'error',
          projects,
          batched,
          published,
          error: errorCode(error),
          ms: this.now() - started,
        }),
      );
      throw error;
    }
    this.o.log(
      logLine('receipt_seal_run', {
        projects,
        batched,
        published,
        failed,
        ms: this.now() - started,
      }),
    );
    return { projects, batched, published, failed };
  }

  // Answers whether the root is now on chain. Only a chain failure is caught:
  // anything else is a fault the run reports.
  private async publish(target: SealTarget, batch: SealBatch): Promise<boolean> {
    const { chain } = this.o;
    let txHash: string;
    try {
      ({ txHash } = await chain.publishDigest(
        batch.root,
        this.o.publisher,
        callOptions(batch.id, PUBLISH_TIMEOUT_MS),
      ));
    } catch (error) {
      if (!(error instanceof ChainError)) throw error;
      const after = await this.o.ports.record(target, batch.id, { failed: true });
      const attempts = after?.publishAttempts ?? batch.publishAttempts + 1;
      const givenUp = attempts >= PUBLISH_ATTEMPTS;
      this.o.log(
        logLine(givenUp ? 'receipt_batch_dead_letter' : 'receipt_batch_publish_failed', {
          level: givenUp ? 'error' : 'warn',
          principalId: target.principalId,
          projectId: target.projectId,
          batchId: batch.id,
          attempts,
          error: error.code,
          ...(error.reason === undefined ? {} : { reason: error.reason }),
        }),
      );
      return false;
    }
    await this.o.ports.record(target, batch.id, {
      published: { network: chain.network, txHash },
    });
    this.o.log(
      logLine('receipt_batch_published', {
        principalId: target.principalId,
        projectId: target.projectId,
        batchId: batch.id,
        leaves: batch.leafCount,
        txHash,
      }),
    );
    return true;
  }
}

/** The sweep's ports over the worker's database. */
export function databaseSealPorts(db: Database): SealSweepPorts {
  const as = <T>(target: SealTarget, work: (tx: WorkerTransaction) => Promise<T>): Promise<T> =>
    db.withTenant('worker', { ...target, scope: 'project' }, work);
  return {
    targets: (limit) =>
      db.unscoped(
        (tx) => receiptSealTargets.page(tx, { maxAttempts: PUBLISH_ATTEMPTS, limit }),
        'worker',
      ),
    batch: async (target, signer, max) => {
      let written = 0;
      while (written < max) {
        const wrote = await as<boolean>(target, async (tx) => {
          const seals = await receiptSeals.unbatched(tx, MAX_SEAL_BATCH);
          if (seals.length === 0) return false;
          await receiptSeals.batch(tx, batchFor(seals, signer));
          return true;
        });
        if (!wrote) break;
        written += 1;
      }
      return written;
    },
    unpublished: (target, limit) =>
      as<readonly SealBatch[]>(target, async (tx) =>
        receiptSeals.unpublished(tx, { limit, maxAttempts: PUBLISH_ATTEMPTS }),
      ),
    record: (target, batchId, outcome) =>
      as<SealBatch | undefined>(target, async (tx) =>
        receiptSeals.recordPublication(tx, batchId, outcome),
      ),
  };
}

export interface ReceiptSealTaskOptions {
  readonly chain: Pick<DigestPublisher, 'network' | 'publishDigest'>;
  readonly signer: MessageSigner;
  readonly publisher: TxSigner;
}

/** The sweep as the worker role schedules it. */
export function receiptSealTask(db: Database, log: Log, o: ReceiptSealTaskOptions): ScheduledTask {
  const sweep = new ReceiptSealSweep({ ports: databaseSealPorts(db), log, ...o });
  return {
    schedule: SEAL_SCHEDULE,
    run: async (signal) => {
      await sweep.run(signal);
    },
  };
}
