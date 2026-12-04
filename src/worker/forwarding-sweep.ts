// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// forwarding.sweep, which the queue runs every minute. For each forwarding
// account with work, the one looked at longest ago first, it:
//
// - opens a pending account on chain, recording the new address and the
//   opening transaction before anything is sent, and checks the account it
//   finds afterwards: only the owner's wallet may sign for it, or it is
//   never offered;
// - reads the payments into an open account since the last read and records
//   each as a deposit, ready to forward or held, once per payment whatever
//   the read repeats;
// - settles forwards whose answer was lost, from the chain: landed, failed,
//   or shown never to have landed, which frees the deposit to be signed again.
//
// The sweep sends nothing but the opening transaction, which moves no funds:
// a forward is only ever signed by the owner and sent by the API. The only
// read across tenants is the database's forwarding_targets, which answers ids
// and nothing else; everything else runs under the account's own tenant.
//
// Every tick is a retry. An account that cannot be opened in OPEN_ATTEMPTS
// tries is given up on with an error line and never offered, which is the
// dead letter path: its owner can ask again for a new one only by a person
// clearing it, since a failed opening may mean the sponsor or the network
// needs a look.

import {
  ChainError,
  callOptions,
  type ForwardingChain,
  type IncomingPayment,
} from '../chain/adapter.js';
import {
  forwardingAccounts,
  forwardingDeposits,
  forwardingTargets,
  type CronJob,
  type Database,
  type ForwardingAccount,
  type ForwardingDeposit,
  type ForwardingTarget,
  type NewForwardingDeposit,
} from '../db/index.js';
import { errorCode, logLine, type Log } from '../log.js';
import type { ScheduledTask } from './index.js';
import type { WorkerTransaction } from './payout-jobs.js';

export const FORWARDING_TASK = 'forwarding.sweep';

export const FORWARDING_SCHEDULE: CronJob = {
  task: FORWARDING_TASK,
  match: '* * * * *',
  queue: 'forwarding',
  // The next tick is the retry; a failed run must not stack up behind it.
  maxAttempts: 1,
};

/** Tries at opening one account before it is given up on. */
export const OPEN_ATTEMPTS = 5;
export const MAX_ACCOUNTS_PER_RUN = 100;
/** Payment records read per account per run; the rest wait for the next. */
export const PAYMENTS_PER_RUN = 100;
/** Forwards settled per account per run. */
export const SETTLES_PER_RUN = 20;
/** A send and the wait for its ledger. */
export const OPEN_TIMEOUT_MS = 100_000;
export const READ_TIMEOUT_MS = 20_000;
/**
 * How long after a send its transaction can no longer land: its own time
 * bound, which is at most this long, and a margin for the gap between our
 * clock and the network's.
 */
export const LANDING_WINDOW_MS = 300_000 + 300_000;
/**
 * The network keeps a transaction it never saw out of its records for about
 * a day at least. Past this, a forward not found may simply be forgotten, so
 * it is left for a person rather than freed.
 */
export const PROVABLE_FOR_MS = 12 * 3_600_000;

export interface ForwardingSweepPorts {
  readonly targets: (limit: number) => Promise<readonly ForwardingTarget[]>;
  readonly account: (target: ForwardingTarget) => Promise<ForwardingAccount | undefined>;
  readonly recordOpening: (
    target: ForwardingTarget,
    opened: { readonly address: string; readonly openTxHash: string },
  ) => Promise<boolean>;
  readonly reopen: (target: ForwardingTarget, openTxHash: string) => Promise<boolean>;
  readonly activate: (target: ForwardingTarget) => Promise<boolean>;
  readonly fail: (target: ForwardingTarget, faults: readonly string[]) => Promise<boolean>;
  /** Records the deposits and moves the cursor past them, in one transaction. */
  readonly record: (
    target: ForwardingTarget,
    deposits: readonly NewForwardingDeposit[],
    cursor: string | null,
  ) => Promise<number>;
  readonly submitted: (
    target: ForwardingTarget,
    limit: number,
  ) => Promise<readonly ForwardingDeposit[]>;
  readonly settle: (
    target: ForwardingTarget,
    depositId: string,
    forwardTxHash: string,
    outcome: 'forwarded' | 'failed' | 'ready',
  ) => Promise<boolean>;
  readonly checked: (target: ForwardingTarget) => Promise<void>;
}

export interface ForwardingSweepOptions {
  readonly ports: ForwardingSweepPorts;
  readonly chain: ForwardingChain;
  /** The asset mandates hold, at its scale, and the smallest deposit forwarded. */
  readonly unit: { readonly scale: number; readonly minimum: bigint };
  readonly log: Log;
  readonly now?: () => number;
}

export interface ForwardingSweepRun {
  readonly accounts: number;
  readonly opened: number;
  readonly recorded: number;
  readonly settled: number;
  readonly failed: number;
}

/** A payment as the deposit it becomes: ready only in the right asset and above the minimum. */
export function depositOf(
  accountId: string,
  network: string,
  payment: IncomingPayment,
  unit: { readonly scale: number; readonly minimum: bigint },
): NewForwardingDeposit {
  const holdReason = !payment.forwardable
    ? 'wrong_asset'
    : payment.amount < unit.minimum
      ? 'below_minimum'
      : null;
  return {
    accountId,
    network,
    paymentId: payment.id,
    txHash: payment.txHash,
    sender: payment.from,
    asset: payment.asset,
    amount: payment.amount,
    // Every Stellar asset counts in seven decimals.
    scale: unit.scale,
    memo: payment.memo,
    status: holdReason === null ? 'ready' : 'held',
    holdReason,
    receivedAt: payment.at,
  };
}

export class ForwardingSweep {
  private readonly o: ForwardingSweepOptions;
  private readonly now: () => number;

  constructor(options: ForwardingSweepOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  /** One run. Throws, after its failure line, when a database read or write failed. */
  async run(signal: AbortSignal): Promise<ForwardingSweepRun> {
    const started = this.now();
    const tally = { accounts: 0, opened: 0, recorded: 0, settled: 0, failed: 0 };
    try {
      for (const target of await this.o.ports.targets(MAX_ACCOUNTS_PER_RUN)) {
        signal.throwIfAborted();
        tally.accounts += 1;
        const account = await this.o.ports.account(target);
        if (account !== undefined) await this.step(target, account, tally);
        await this.o.ports.checked(target);
      }
    } catch (error) {
      this.o.log(
        logLine('forwarding_run_failed', {
          level: 'error',
          ...tally,
          error: errorCode(error),
          ms: this.now() - started,
        }),
      );
      throw error;
    }
    this.o.log(logLine('forwarding_run', { ...tally, ms: this.now() - started }));
    return tally;
  }

  // A chain failure is logged and left for the next tick; anything else is a
  // fault the run reports.
  private async step(
    target: ForwardingTarget,
    account: ForwardingAccount,
    tally: { opened: number; recorded: number; settled: number; failed: number },
  ): Promise<void> {
    try {
      switch (account.status) {
        case 'pending':
          if (await this.open(target, account)) tally.opened += 1;
          return;
        case 'opening':
          if (await this.resolveOpening(target, account)) tally.opened += 1;
          return;
        case 'active':
          tally.recorded += await this.scan(target, account);
          tally.settled += await this.settle(target);
          return;
        case 'failed':
          return;
      }
    } catch (error) {
      if (!(error instanceof ChainError)) throw error;
      tally.failed += 1;
      this.o.log(
        logLine('forwarding_chain_failed', {
          level: 'warn',
          principalId: target.principalId,
          projectId: target.projectId,
          accountId: target.accountId,
          status: account.status,
          error: error.code,
          ...(error.reason === undefined ? {} : { reason: error.reason }),
        }),
      );
    }
  }

  private async open(target: ForwardingTarget, account: ForwardingAccount): Promise<boolean> {
    if (account.openAttempts >= OPEN_ATTEMPTS) {
      await this.o.ports.fail(target, ['open_attempts']);
      this.o.log(
        logLine('forwarding_dead_letter', {
          level: 'error',
          principalId: target.principalId,
          projectId: target.projectId,
          accountId: target.accountId,
          attempts: account.openAttempts,
        }),
      );
      return false;
    }
    let named: string | undefined;
    try {
      const opened = await this.o.chain.openForwardingAccount(
        account.ownerWallet,
        callOptions(account.id, OPEN_TIMEOUT_MS),
        {
          beforeSend: async ({ address, txHash }) => {
            if (!(await this.o.ports.recordOpening(target, { address, openTxHash: txHash }))) {
              throw new Error('the account is no longer waiting to be opened');
            }
            named = txHash;
          },
        },
      );
      return await this.check(target, account.ownerWallet, opened.address);
    } catch (error) {
      // Refused before it was applied, or failed on chain: either way no
      // account exists, so the next try starts over with a new key.
      if (named !== undefined && error instanceof ChainError && error.code === 'TX_FAILED') {
        await this.o.ports.reopen(target, named);
      }
      throw error;
    }
  }

  private async resolveOpening(
    target: ForwardingTarget,
    account: ForwardingAccount,
  ): Promise<boolean> {
    const { address, openTxHash } = account;
    if (address === null || openTxHash === null) return false;
    const found = await this.o.chain.transaction(
      openTxHash,
      callOptions(account.id, READ_TIMEOUT_MS),
    );
    if (found.status === 'SUCCESS') return this.check(target, account.ownerWallet, address);
    if (found.status === 'FAILED' || this.now() - account.updatedAt.getTime() > LANDING_WINDOW_MS) {
      await this.o.ports.reopen(target, openTxHash);
    }
    return false;
  }

  /** Reads the opened account back; only the owner's wallet may sign for it. */
  private async check(target: ForwardingTarget, owner: string, address: string): Promise<boolean> {
    const state = await this.o.chain.forwardingAccount(
      address,
      owner,
      callOptions(target.accountId, READ_TIMEOUT_MS),
    );
    // Landed but not yet visible where accounts are read: the next tick looks again.
    if (state.kind === 'missing') return false;
    if (state.faults.length === 0) {
      await this.o.ports.activate(target);
      this.o.log(
        logLine('forwarding_account_active', {
          principalId: target.principalId,
          projectId: target.projectId,
          accountId: target.accountId,
        }),
      );
      return true;
    }
    await this.o.ports.fail(target, state.faults);
    this.o.log(
      logLine('forwarding_account_faulty', {
        level: 'error',
        principalId: target.principalId,
        projectId: target.projectId,
        accountId: target.accountId,
        faults: state.faults.join(','),
      }),
    );
    return false;
  }

  private async scan(target: ForwardingTarget, account: ForwardingAccount): Promise<number> {
    if (account.address === null) return 0;
    const page = await this.o.chain.incomingPayments(
      account.address,
      account.paymentsCursor,
      PAYMENTS_PER_RUN,
      callOptions(account.id, READ_TIMEOUT_MS),
    );
    if (page.payments.length === 0 && page.cursor === account.paymentsCursor) return 0;
    const deposits = page.payments.map((p) =>
      depositOf(account.id, account.network, p, this.o.unit),
    );
    const recorded = await this.o.ports.record(target, deposits, page.cursor);
    if (recorded > 0 || page.skipped > 0) {
      // Counts only: who sent it and what they wrote stay in the database.
      this.o.log(
        logLine('forwarding_deposits_recorded', {
          principalId: target.principalId,
          projectId: target.projectId,
          accountId: target.accountId,
          recorded,
          held: deposits.filter((d) => d.status === 'held').length,
          skipped: page.skipped,
        }),
      );
    }
    return recorded;
  }

  private async settle(target: ForwardingTarget): Promise<number> {
    let settled = 0;
    for (const deposit of await this.o.ports.submitted(target, SETTLES_PER_RUN)) {
      const hash = deposit.forwardTxHash;
      if (hash === null || deposit.submittedAt === null) continue;
      const found = await this.o.chain.transaction(hash, callOptions(deposit.id, READ_TIMEOUT_MS));
      const age = this.now() - deposit.submittedAt.getTime();
      let outcome: 'forwarded' | 'failed' | 'ready' | null = null;
      if (found.status === 'SUCCESS') outcome = 'forwarded';
      else if (found.status === 'FAILED') outcome = 'failed';
      else if (age > LANDING_WINDOW_MS && age <= PROVABLE_FOR_MS) outcome = 'ready';
      else if (age > PROVABLE_FOR_MS) {
        this.o.log(
          logLine('forwarding_forward_unprovable', {
            level: 'error',
            principalId: target.principalId,
            projectId: target.projectId,
            depositId: deposit.id,
            txHash: hash,
          }),
        );
      }
      if (outcome === null) continue;
      if (await this.o.ports.settle(target, deposit.id, hash, outcome)) settled += 1;
      this.o.log(
        logLine('forwarding_forward_settled', {
          principalId: target.principalId,
          projectId: target.projectId,
          depositId: deposit.id,
          outcome,
          txHash: hash,
        }),
      );
    }
    return settled;
  }
}

/** The sweep's ports over the worker's database. */
export function databaseForwardingPorts(db: Database): ForwardingSweepPorts {
  const as = <T>(
    target: ForwardingTarget,
    work: (tx: WorkerTransaction) => Promise<T>,
  ): Promise<T> =>
    db.withTenant(
      'worker',
      { principalId: target.principalId, projectId: target.projectId, scope: 'project' },
      work,
    );
  return {
    targets: (limit) => db.unscoped((tx) => forwardingTargets.page(tx, limit), 'worker'),
    account: (target) => as(target, (tx) => forwardingAccounts.byId(tx, target.accountId)),
    recordOpening: async (target, opened) =>
      (await as(target, (tx) => forwardingAccounts.recordOpening(tx, target.accountId, opened))) !==
      undefined,
    reopen: (target, hash) =>
      as(target, (tx) => forwardingAccounts.reopen(tx, target.accountId, hash)),
    activate: async (target) =>
      (await as(target, (tx) => forwardingAccounts.activate(tx, target.accountId))) !== undefined,
    fail: async (target, faults) =>
      (await as(target, (tx) => forwardingAccounts.fail(tx, target.accountId, faults))) !==
      undefined,
    record: (target, deposits, cursor) =>
      as(target, async (tx) => {
        let recorded = 0;
        for (const deposit of deposits) {
          if (await forwardingDeposits.record(tx, deposit)) recorded += 1;
        }
        await forwardingAccounts.checked(tx, target.accountId, cursor);
        return recorded;
      }),
    submitted: (target, limit) =>
      as(target, (tx) => forwardingDeposits.submitted(tx, target.accountId, limit)),
    settle: async (target, depositId, hash, outcome) =>
      (await as(target, (tx) => forwardingDeposits.settle(tx, depositId, hash, outcome))) !==
      undefined,
    checked: async (target) => {
      await as(target, (tx) => forwardingAccounts.checked(tx, target.accountId, null));
    },
  };
}

export interface ForwardingTaskOptions {
  readonly chain: ForwardingChain;
  readonly unit: { readonly scale: number; readonly minimum: bigint };
}

/** The sweep as the worker role schedules it. */
export function forwardingTask(db: Database, log: Log, o: ForwardingTaskOptions): ScheduledTask {
  const sweep = new ForwardingSweep({ ports: databaseForwardingPorts(db), log, ...o });
  return {
    schedule: FORWARDING_SCHEDULE,
    run: async (signal) => {
      await sweep.run(signal);
    },
  };
}
