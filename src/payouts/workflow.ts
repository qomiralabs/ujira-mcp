// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The payout jobs: request the payout on chain with the mandate's agent key,
// follow it through approval, and execute it with the executor key. Every move
// to a finished status queues the payout's receipt.issue job in the same
// transaction, so a finished payout always gets its receipt. Each step reads the chain before it acts and only does what the
// chain does not show as done, so any step can be killed at any point and run
// again without paying twice:
//
// - A request is sent only while the chain has no payout under its id, and the
//   contract refuses an id twice.
// - An execute is recorded on its leg, with the hash it will land under,
//   before it is sent. A retry looks that hash up first and sends again only
//   once the first send can no longer land, and the contract executes a
//   payout once at most.
//
// Database writes are short transactions between chain calls, each moving the
// payout only from the status it was read in, so a stale run changes nothing.
//
// Two more steps mend what those leave behind. Reconcile looks at a payout no
// job has moved for a while, a lost job or a dead letter, and records what the
// chain shows, never sending a request or an execute. A payout that lapsed on
// chain holds its funds until something cancels it, and the agent key never
// does, so reconcile hands it to the executor's cancel, which the contract
// takes from anyone once a payout has lapsed.

import {
  ChainError,
  DEFAULT_CALL_TIMEOUT_MS,
  type CallOptions,
  type ChainAdapter,
  type ChainPayoutState,
  type LapsedCancel,
  type PayoutIntent,
} from '../chain/adapter.js';
import type {
  LegTransition,
  Mandate,
  Payout,
  PayoutJobTask,
  PayoutLeg,
  PayoutTransition,
  ProjectContext,
  Recipient,
} from '../db/index.js';
import { taskRefFor } from '../ids.js';
import { logLine, type Log } from '../log.js';
import { PayoutRetryError } from './errors.js';
import type { LegStatus } from './leg-status.js';
import { AgentKeyUnavailableError, type PayoutSigners } from './signers.js';
import { isTerminal, type PayoutStatus } from './status.js';

/** Everything a step reads about one payout, in one transaction. */
export interface PayoutSnapshot {
  readonly payout: Payout;
  readonly legs: readonly PayoutLeg[];
  readonly mandate: Mandate;
  readonly recipient: Recipient;
  readonly hasReceipt: boolean;
}

export interface LegChange {
  readonly legId: string;
  readonly change: LegTransition;
}

export interface JobRequest {
  readonly task: PayoutJobTask;
  /** Run this many seconds from now rather than at once. */
  readonly afterSeconds?: number;
}

/** One transaction's worth of moves; all of it lands or none of it does. */
export interface PayoutChange {
  /** Applied in order, each from the status the one before it left. */
  readonly path?: readonly PayoutTransition[];
  readonly legs?: readonly LegChange[];
  readonly enqueue?: readonly JobRequest[];
}

/** The database side of the jobs, under the job's tenant only. */
export interface PayoutStore {
  load(payoutId: string): Promise<PayoutSnapshot | undefined>;
  /** False, with nothing written, when the payout or a leg is no longer where the change expects. */
  apply(payoutId: string, change: PayoutChange): Promise<boolean>;
}

export interface PayoutJobContext extends ProjectContext {
  readonly payoutId: string;
  /** Aborts when the worker is stopping. */
  readonly signal: AbortSignal;
}

/** What one run of a step did, for the task's log line and the tests. */
export type StepOutcome =
  | 'missing'
  | 'stale'
  | 'not_ready'
  | 'handed_on'
  | 'finished'
  | 'waiting'
  | 'approved'
  | 'blocked'
  | 'rejected'
  | 'cancelled'
  | 'failed'
  | 'lapsed'
  | 'paid'
  | 'needs_attention'
  | 'drift';

export interface WorkflowOptions {
  readonly chain: ChainAdapter;
  readonly signers: PayoutSigners;
  readonly log: Log;
  readonly now?: () => Date;
  /** How long a request stays acceptable to the mandate once it is built. */
  readonly requestTtlSeconds?: number;
  /** The bound on a chain read. */
  readonly readTimeoutMs?: number;
  /** The bound on a send, which waits for the transaction to land. */
  readonly sendTimeoutMs?: number;
  /**
   * How long after an execute was recorded it may still land. The network
   * drops a transaction once its time bounds pass, which the adapter sets
   * well inside this.
   */
  readonly sendWindowMs?: number;
  /**
   * How long a payout may sit unmoved in a status a job is working on before
   * reconcile stops waiting for that job and hands the payout to a person.
   */
  readonly stuckAfterMs?: number;
}

export const DEFAULT_REQUEST_TTL_SECONDS = 300;
export const DEFAULT_SEND_TIMEOUT_MS = 120_000;
export const DEFAULT_SEND_WINDOW_MS = 5 * 60_000;

/**
 * Longer than every retry of one job takes, about 3.6 hours of backoff over
 * ten tries, so a payout unmoved for this long has no job left on it.
 */
export const DEFAULT_STUCK_AFTER_MS = 4 * 60 * 60_000;

/**
 * Reconcile counts a payout as lapsed this long after its expiry, so a chain
 * clock a little behind ours does not refuse the cancel.
 */
export const LAPSE_MARGIN_SECONDS = 60n;

/** A payout waiting for approvers is looked at again this often, at the least and the most. */
export const APPROVAL_RECHECK_MIN_SECONDS = 15;
export const APPROVAL_RECHECK_MAX_SECONDS = 300;

/**
 * When to look at a pending payout again: a tenth of how long it has waited,
 * within bounds, so a quick approval is seen quickly and a slow one costs few
 * reads.
 */
export function approvalRecheckSeconds(waitedMs: number): number {
  const tenth = Math.floor(Math.max(0, waitedMs) / 10_000);
  return Math.min(APPROVAL_RECHECK_MAX_SECONDS, Math.max(APPROVAL_RECHECK_MIN_SECONDS, tenth));
}

/**
 * The moves the dead letter path makes from each status. A payout a job gave
 * up on ends in needs_attention wherever the status machine has a way there;
 * one waiting on its approvers or already finished stays as it is.
 */
export function deadLetterPath(status: PayoutStatus): readonly PayoutTransition[] {
  switch (status) {
    case 'queued':
      return [
        { from: 'queued', to: 'submitting' },
        { from: 'submitting', to: 'needs_attention' },
      ];
    case 'submitting':
      return [{ from: 'submitting', to: 'needs_attention' }];
    case 'approved':
      return [
        { from: 'approved', to: 'settling' },
        { from: 'settling', to: 'needs_attention' },
      ];
    case 'settling':
      return [{ from: 'settling', to: 'needs_attention' }];
    default:
      return [];
  }
}

/**
 * The moves that finish a payout the chain closed unpaid, from each open
 * status. Before approval that is the chain's own outcome. After it the status
 * machine has no way to rejected or cancelled, so the payout ends failed,
 * through needs_attention, in one write: nothing was paid and nothing can be.
 */
export function closedPath(
  status: PayoutStatus,
  outcome: 'rejected' | 'cancelled',
): readonly PayoutTransition[] {
  switch (status) {
    case 'queued':
      return [
        { from: 'queued', to: 'submitting' },
        { from: 'submitting', to: 'pending_approval' },
        { from: 'pending_approval', to: outcome },
      ];
    case 'submitting':
      return [
        { from: 'submitting', to: 'pending_approval' },
        { from: 'pending_approval', to: outcome },
      ];
    case 'pending_approval':
      return [{ from: 'pending_approval', to: outcome }];
    case 'approved':
      return [
        { from: 'approved', to: 'settling' },
        { from: 'settling', to: 'needs_attention' },
        { from: 'needs_attention', to: 'failed' },
      ];
    case 'settling':
      return [
        { from: 'settling', to: 'needs_attention' },
        { from: 'needs_attention', to: 'failed' },
      ];
    case 'needs_attention':
      return [{ from: 'needs_attention', to: 'failed' }];
    default:
      return [];
  }
}

const SPEC_ERROR = /^[A-Z][A-Z0-9_]{0,63}$/;

function specErrorOf(error: ChainError): string {
  const name = error.specError;
  return name !== undefined && SPEC_ERROR.test(name) ? name : 'CONTRACT_REFUSED';
}

function legsTo(
  legs: readonly PayoutLeg[],
  from: LegStatus,
  to: LegStatus,
  txHash?: string,
): readonly LegChange[] {
  return legs
    .filter((leg) => leg.status === from)
    .map((leg) => ({
      legId: leg.id,
      change: txHash === undefined ? { from, to } : { from, to, txHash },
    }));
}

/** The hash the legs were sent under, when every leg was recorded as sent. */
function sentHash(legs: readonly PayoutLeg[]): string | undefined {
  const [first] = legs;
  if (first?.status !== 'submitted' || first.txHash === null) return undefined;
  return legs.every((leg) => leg.status === 'submitted' && leg.txHash === first.txHash)
    ? first.txHash
    : undefined;
}

export class PayoutWorkflow {
  private readonly o: WorkflowOptions;
  private readonly now: () => Date;

  constructor(options: WorkflowOptions) {
    this.o = options;
    this.now = options.now ?? (() => new Date());
  }

  private read(job: PayoutJobContext): CallOptions {
    return this.bounded(job, this.o.readTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
  }

  private send(job: PayoutJobContext): CallOptions {
    return this.bounded(job, this.o.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS);
  }

  private bounded(job: PayoutJobContext, ms: number): CallOptions {
    return {
      signal: AbortSignal.any([job.signal, AbortSignal.timeout(ms)]),
      correlationId: job.payoutId,
    };
  }

  private state(job: PayoutJobContext, s: PayoutSnapshot): Promise<ChainPayoutState> {
    return this.o.chain.payoutState(
      s.mandate.contractAddress,
      s.payout.onchainPayoutId,
      this.read(job),
    );
  }

  /** Applies a change that moves the payout, and logs each move it made. */
  private async move(
    job: PayoutJobContext,
    task: PayoutJobTask,
    store: PayoutStore,
    change: PayoutChange & { readonly path: readonly PayoutTransition[] },
    detail: { readonly tx?: string; readonly reason?: string } = {},
  ): Promise<boolean> {
    const moved = await store.apply(job.payoutId, change);
    if (!moved) return false;
    for (const step of change.path) {
      this.o.log(
        logLine('payout_moved', {
          principalId: job.principalId,
          projectId: job.projectId,
          payoutId: job.payoutId,
          task,
          from: step.from,
          to: step.to,
          blockedBy: step.blockedBy,
          tx: detail.tx,
          reason: detail.reason,
        }),
      );
    }
    return true;
  }

  /** As move, answering `outcome`, or stale when another run moved the payout first. */
  private async step(
    outcome: StepOutcome,
    job: PayoutJobContext,
    task: PayoutJobTask,
    store: PayoutStore,
    change: PayoutChange & { readonly path: readonly PayoutTransition[] },
    detail: { readonly tx?: string; readonly reason?: string } = {},
  ): Promise<StepOutcome> {
    return (await this.move(job, task, store, change, detail)) ? outcome : 'stale';
  }

  /** A finished payout whose receipt job was lost gets it queued again. */
  private async ensureReceipt(store: PayoutStore, s: PayoutSnapshot): Promise<StepOutcome> {
    if (!s.hasReceipt) await store.apply(s.payout.id, { enqueue: [{ task: 'receipt.issue' }] });
    return 'finished';
  }

  private intentOf(s: PayoutSnapshot): PayoutIntent {
    const ttl = BigInt(this.o.requestTtlSeconds ?? DEFAULT_REQUEST_TTL_SECONDS);
    return {
      mandate: s.mandate.contractAddress,
      payoutId: s.payout.onchainPayoutId,
      taskRef: taskRefFor(s.payout.taskId),
      recipientRef: s.recipient.recipientRef,
      legs: s.legs.map((leg) => ({ destination: leg.destination, amount: leg.amount.amount })),
      fee: s.payout.fee.amount,
      deadline: BigInt(Math.floor(this.now().getTime() / 1000)) + ttl,
    };
  }

  /** payout.advance: request the payout, then follow it until it is approved or finished. */
  async advance(job: PayoutJobContext, store: PayoutStore): Promise<StepOutcome> {
    const s = await store.load(job.payoutId);
    if (s === undefined) return 'missing';
    const status = s.payout.status;
    if (isTerminal(status)) return this.ensureReceipt(store, s);
    if (status === 'approved' || status === 'settling') {
      await store.apply(job.payoutId, { enqueue: [{ task: 'payout.execute' }] });
      return 'handed_on';
    }
    if (status === 'pending_approval') return this.follow(job, store, s, 'pending_approval');
    if (status === 'queued' || status === 'needs_attention') {
      const path = [{ from: status, to: 'submitting' }] as const;
      if (!(await this.move(job, 'payout.advance', store, { path }))) return 'stale';
    } else if (status !== 'submitting') {
      // Reserved statuses nothing moves into yet.
      return 'not_ready';
    }
    const onChain = await this.state(job, s);
    if (onChain.kind === 'absent') return this.request(job, store, s);
    return this.follow(job, store, s, 'submitting', onChain);
  }

  private async request(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
  ): Promise<StepOutcome> {
    let agent;
    try {
      agent = await this.o.signers.agentFor(job, s.mandate);
    } catch (error) {
      if (!(error instanceof AgentKeyUnavailableError)) throw error;
      return this.needsAttention(job, 'payout.advance', store, 'submitting', error.code);
    }
    let sent;
    try {
      sent = await this.o.chain.requestPayout(this.intentOf(s), agent, this.send(job));
    } catch (error) {
      if (
        error instanceof ChainError &&
        error.code === 'CONTRACT_REFUSED' &&
        error.reason !== 'payout_id_exists'
      ) {
        return this.block(job, store, s, specErrorOf(error));
      }
      // The send may have landed even though its answer was lost; the chain says.
      const after = await this.state(job, s);
      if (after.kind === 'absent') throw error;
      return this.follow(job, store, s, 'submitting', after, await this.landed(job, error));
    }
    const onChain: ChainPayoutState =
      sent.state === undefined
        ? await this.state(job, s)
        : sent.state === 'pending'
          ? { kind: 'pending', approvals: 0 }
          : { kind: 'approved' };
    if (onChain.kind === 'absent') throw new PayoutRetryError('CHAIN_LAGGING');
    return this.follow(job, store, s, 'submitting', onChain, sent.txHash);
  }

  /** The hash of a send whose answer was lost, once the network confirms it landed. */
  private async landed(job: PayoutJobContext, error: unknown): Promise<string | undefined> {
    if (!(error instanceof ChainError) || error.txHash === undefined) return undefined;
    const tx = await this.o.chain.transaction(error.txHash, this.read(job));
    return tx.status === 'SUCCESS' ? error.txHash : undefined;
  }

  /** Moves the payout to match what the chain says, from `from`. */
  private async follow(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
    from: 'submitting' | 'pending_approval',
    known?: ChainPayoutState,
    requestTxHash?: string,
    by: PayoutJobTask = 'payout.advance',
  ): Promise<StepOutcome> {
    const onChain = known ?? (await this.state(job, s));
    const recorded =
      requestTxHash !== undefined && s.payout.requestTxHash === null ? { requestTxHash } : {};
    // The job that follows a pending payout is always the agent's.
    const task = 'payout.advance';
    const detail = requestTxHash === undefined ? {} : { tx: requestTxHash };
    switch (onChain.kind) {
      case 'pending': {
        if (from === 'pending_approval') {
          const waited = this.now().getTime() - s.payout.updatedAt.getTime();
          await store.apply(job.payoutId, {
            enqueue: [{ task, afterSeconds: approvalRecheckSeconds(waited) }],
          });
          return 'waiting';
        }
        const change = {
          path: [{ from, to: 'pending_approval', ...recorded }],
          enqueue: [{ task, afterSeconds: APPROVAL_RECHECK_MIN_SECONDS }],
        } as const;
        return this.step('waiting', job, by, store, change, detail);
      }
      case 'approved':
      case 'executed': {
        const change = {
          path: [{ from, to: 'approved', ...recorded }],
          enqueue: [{ task: 'payout.execute' }],
        } as const;
        return this.step('approved', job, by, store, change, detail);
      }
      case 'rejected':
      case 'cancelled': {
        const to = onChain.kind;
        const path: PayoutTransition[] =
          from === 'submitting'
            ? [
                { from, to: 'pending_approval', ...recorded },
                { from: 'pending_approval', to },
              ]
            : [{ from, to }];
        const change = {
          path,
          legs: legsTo(s.legs, 'planned', 'cancelled'),
          enqueue: [{ task: 'receipt.issue' }],
        } as const;
        return this.step(to, job, by, store, change, detail);
      }
      case 'absent':
        // A payout the chain once held is gone. Reconcile compares it with
        // the chain; guessing here could pay or drop it wrongly.
        this.drift(job, by, from, onChain.kind);
        return 'drift';
    }
  }

  private async block(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
    specError: string,
  ): Promise<StepOutcome> {
    const change = {
      path: [{ from: 'submitting', to: 'blocked', blockedBy: specError }],
      legs: legsTo(s.legs, 'planned', 'cancelled'),
      enqueue: [{ task: 'receipt.issue' }],
    } as const;
    return this.step('blocked', job, 'payout.advance', store, change);
  }

  private async needsAttention(
    job: PayoutJobContext,
    task: PayoutJobTask,
    store: PayoutStore,
    from: 'submitting' | 'settling',
    reason: string,
    legs: readonly LegChange[] = [],
  ): Promise<StepOutcome> {
    const change = { path: [{ from, to: 'needs_attention' }], legs } as const;
    return this.step('needs_attention', job, task, store, change, { reason });
  }

  /** payout.execute: settle an approved payout through the wallet rail and record it. */
  async execute(job: PayoutJobContext, store: PayoutStore): Promise<StepOutcome> {
    const loaded = await store.load(job.payoutId);
    if (loaded === undefined) return 'missing';
    const status = loaded.payout.status;
    if (isTerminal(status)) return this.ensureReceipt(store, loaded);
    if (status === 'approved' || status === 'needs_attention') {
      // Settling before the send, so a send that keeps failing can end in
      // needs_attention, which approved has no way to.
      const path = [{ from: status, to: 'settling' }] as const;
      if (!(await this.move(job, 'payout.execute', store, { path }))) return 'stale';
    } else if (status !== 'settling') {
      // Still the agent's: advance hands it over once the chain approves it.
      return 'not_ready';
    }
    // The wallet rail is the only method a leg can hold today: the mandate's
    // execute pays every leg to its destination in one transaction, so all
    // legs share one hash. A partner rail settles here as another branch.
    return this.settle(job, store, loaded, true);
  }

  private async settle(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
    maySend: boolean,
  ): Promise<StepOutcome> {
    const task = 'payout.execute';
    const onChain = await this.state(job, s);
    const hash = sentHash(s.legs);
    // When the legs were last written, which for sent legs is when they were sent.
    const sentAt = Math.max(...s.legs.map((leg) => leg.updatedAt.getTime()));
    const mayStillLand = (): boolean =>
      this.now().getTime() < sentAt + (this.o.sendWindowMs ?? DEFAULT_SEND_WINDOW_MS);
    if (onChain.kind === 'executed') {
      if (hash !== undefined) {
        const tx = await this.o.chain.transaction(hash, this.read(job));
        if (tx.status === 'SUCCESS') return this.paid(job, store, s, hash);
        if (tx.status === 'NOT_FOUND' && mayStillLand())
          throw new PayoutRetryError('CHAIN_LAGGING');
      }
      // Paid by a transaction this payout never recorded, such as one sent
      // before the payout had a row. A person must match it up.
      return this.needsAttention(job, task, store, 'settling', 'EXECUTED_UNRECORDED');
    }
    if (onChain.kind !== 'approved') {
      return this.needsAttention(
        job,
        task,
        store,
        'settling',
        `CHAIN_${onChain.kind.toUpperCase()}`,
      );
    }
    let legs = s.legs;
    if (hash !== undefined) {
      const tx = await this.o.chain.transaction(hash, this.read(job));
      if (tx.status === 'SUCCESS') throw new PayoutRetryError('CHAIN_LAGGING');
      if (tx.status === 'NOT_FOUND' && mayStillLand()) {
        throw new PayoutRetryError('SETTLEMENT_PENDING');
      }
      // That send failed or can no longer land, so the legs go back to be sent again.
      const reset = legsTo(s.legs, 'submitted', 'planned');
      if (!(await store.apply(job.payoutId, { legs: reset }))) return 'stale';
      legs = s.legs.map((leg): PayoutLeg => ({ ...leg, status: 'planned', txHash: null }));
    }
    if (!maySend) return this.needsAttention(job, task, store, 'settling', 'EXECUTE_REFUSED');
    return this.sendExecute(job, store, { ...s, legs });
  }

  private async sendExecute(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
  ): Promise<StepOutcome> {
    let txHash: string;
    // Set inside the hook, so read through an object rather than a narrowed local.
    const hook: { recorded: string | undefined } = { recorded: undefined };
    const sending = s.legs.filter((leg) => leg.status === 'planned');
    try {
      ({ txHash } = await this.o.chain.executePayout(
        s.mandate.contractAddress,
        s.payout.onchainPayoutId,
        this.o.signers.executor,
        this.send(job),
        {
          beforeSend: async (hash) => {
            // A second hash means the first send was refused before it was
            // applied and can never land, so the legs move over to the new
            // one before it goes out, in one write: a retry always looks up
            // the hash that may still land, on whichever channel it went.
            const legs =
              hook.recorded === undefined
                ? legsTo(sending, 'planned', 'submitted', hash)
                : sending.flatMap((leg): LegChange[] => [
                    { legId: leg.id, change: { from: 'submitted', to: 'planned' } },
                    { legId: leg.id, change: { from: 'planned', to: 'submitted', txHash: hash } },
                  ]);
            if (!(await store.apply(job.payoutId, { legs }))) {
              throw new PayoutRetryError('STALE_PAYOUT');
            }
            hook.recorded = hash;
          },
        },
      ));
    } catch (error) {
      if (!(error instanceof ChainError) || error.code !== 'CONTRACT_REFUSED') throw error;
      // Refused, perhaps because an earlier send executed it. Read everything
      // again and settle from what the chain says, sending nothing more.
      const again = await store.load(job.payoutId);
      if (again?.payout.status !== 'settling') return 'stale';
      const outcome = await this.settle(job, store, again, false);
      if (outcome === 'needs_attention') {
        this.o.log(
          logLine('payout_execute_refused', {
            principalId: job.principalId,
            projectId: job.projectId,
            payoutId: job.payoutId,
            specError: specErrorOf(error),
          }),
        );
      }
      return outcome;
    }
    // Recorded as sent before the send, unless the adapter offers no hook.
    const status: LegStatus = hook.recorded === undefined ? 'planned' : 'submitted';
    const sent = s.legs.map((leg): PayoutLeg => ({ ...leg, status, txHash }));
    return this.paid(job, store, { ...s, legs: sent }, txHash);
  }

  private async paid(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
    txHash: string,
    path: readonly PayoutTransition[] = [{ from: 'settling', to: 'paid' }],
    task: PayoutJobTask = 'payout.execute',
  ): Promise<StepOutcome> {
    const change = {
      path,
      legs: [
        ...legsTo(s.legs, 'submitted', 'settled', txHash),
        ...legsTo(s.legs, 'planned', 'settled', txHash),
      ],
      enqueue: [{ task: 'receipt.issue' }],
    } as const;
    return this.step('paid', job, task, store, change, { tx: txHash });
  }

  private drift(job: PayoutJobContext, task: PayoutJobTask, status: string, chain: string): void {
    this.o.log(
      logLine('payout_drift', {
        principalId: job.principalId,
        projectId: job.projectId,
        payoutId: job.payoutId,
        task,
        status,
        chain,
      }),
    );
  }

  /** True once no job could still be working on a payout this long unmoved. */
  private stuck(s: PayoutSnapshot): boolean {
    const quiet = this.now().getTime() - s.payout.updatedAt.getTime();
    return quiet >= (this.o.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS);
  }

  private lapsed(onChain: { readonly expiresAt?: bigint }): boolean {
    if (onChain.expiresAt === undefined) return false;
    const nowSeconds = BigInt(Math.floor(this.now().getTime() / 1000));
    return nowSeconds >= onChain.expiresAt + LAPSE_MARGIN_SECONDS;
  }

  /** A send recorded on the legs may still land while its time bounds hold. */
  private mayStillLand(s: PayoutSnapshot): boolean {
    const sentAt = Math.max(...s.legs.map((leg) => leg.updatedAt.getTime()));
    return this.now().getTime() < sentAt + (this.o.sendWindowMs ?? DEFAULT_SEND_WINDOW_MS);
  }

  /** Hands the payout to a person, from wherever it is on the way. */
  private giveUp(
    job: PayoutJobContext,
    task: PayoutJobTask,
    store: PayoutStore,
    s: PayoutSnapshot,
    reason: string,
  ): Promise<StepOutcome> {
    const path = deadLetterPath(s.payout.status);
    if (path.length === 0) return Promise.resolve('waiting');
    return this.step('needs_attention', job, task, store, { path }, { reason });
  }

  /** Finishes a payout the chain closed unpaid, with its receipt. */
  private async close(
    job: PayoutJobContext,
    task: PayoutJobTask,
    store: PayoutStore,
    s: PayoutSnapshot,
    outcome: 'rejected' | 'cancelled',
    tx?: string,
  ): Promise<StepOutcome> {
    const path = closedPath(s.payout.status, outcome);
    const final = path.at(-1)?.to;
    if (final === undefined) return 'not_ready';
    const change = {
      path,
      legs: [...legsTo(s.legs, 'planned', 'cancelled'), ...legsTo(s.legs, 'submitted', 'failed')],
      enqueue: [{ task: 'receipt.issue' }],
    } as const;
    const reason = final === 'failed' ? `CHAIN_${outcome.toUpperCase()}` : undefined;
    return this.step(final === 'failed' ? 'failed' : outcome, job, task, store, change, {
      ...(tx === undefined ? {} : { tx }),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /**
   * payout.reconcile: compares a payout no job has moved for a while with the
   * chain, and makes the record say what the chain does. It sends no request
   * and no execute. A lapsed payout is handed to payout.cancel, and what the
   * chain cannot explain goes to a person where the status machine allows it.
   */
  async reconcile(job: PayoutJobContext, store: PayoutStore): Promise<StepOutcome> {
    const s = await store.load(job.payoutId);
    if (s === undefined) return 'missing';
    const status = s.payout.status;
    if (isTerminal(status)) return this.ensureReceipt(store, s);
    if (!RECONCILED.has(status)) return 'not_ready';
    const onChain = await this.state(job, s);
    switch (onChain.kind) {
      case 'absent':
        return this.reconcileAbsent(job, store, s);
      case 'rejected':
      case 'cancelled':
        return this.close(job, RECONCILE, store, s, onChain.kind);
      case 'executed':
        return this.reconcileExecuted(job, store, s);
      case 'pending':
      case 'approved':
        return this.reconcileOpen(job, store, s, onChain);
    }
  }

  private async reconcileAbsent(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
  ): Promise<StepOutcome> {
    const status = s.payout.status;
    if (status === 'queued' || status === 'submitting') {
      // Not requested yet, and its job may still be retrying. Once no job
      // can be, it needs a person; reconcile never requests it itself.
      return this.stuck(s) ? this.giveUp(job, RECONCILE, store, s, 'REQUEST_STALLED') : 'waiting';
    }
    // A needs_attention payout whose request never landed has nothing new to say.
    if (status === 'needs_attention' && s.payout.requestTxHash === null) return 'waiting';
    // The chain held this payout once and holds nothing under its id now.
    this.drift(job, RECONCILE, status, 'absent');
    const outcome = await this.giveUp(job, RECONCILE, store, s, 'CHAIN_ABSENT');
    return outcome === 'waiting' ? 'drift' : outcome;
  }

  private async reconcileExecuted(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
  ): Promise<StepOutcome> {
    const status = s.payout.status;
    // Only an execute records a hash on the legs, and only once settling.
    const hash =
      status === 'settling' || status === 'needs_attention' ? sentHash(s.legs) : undefined;
    if (hash !== undefined) {
      const tx = await this.o.chain.transaction(hash, this.read(job));
      if (tx.status === 'SUCCESS') {
        return this.paid(job, store, s, hash, [{ from: status, to: 'paid' }], RECONCILE);
      }
      if (tx.status === 'NOT_FOUND' && this.mayStillLand(s)) return 'waiting';
    }
    // Executed by a transaction this payout never recorded, so there is no
    // hash to put on its receipt. A person must match it up.
    if (status === 'needs_attention') return 'waiting';
    const path: PayoutTransition[] = [];
    if (status === 'queued') path.push({ from: 'queued', to: 'submitting' });
    if (status === 'queued' || status === 'submitting' || status === 'pending_approval') {
      path.push({ from: status === 'queued' ? 'submitting' : status, to: 'approved' });
    }
    if (status !== 'settling') path.push({ from: 'approved', to: 'settling' });
    path.push({ from: 'settling', to: 'needs_attention' });
    return this.step(
      'needs_attention',
      job,
      RECONCILE,
      store,
      { path },
      {
        reason: 'EXECUTED_UNRECORDED',
      },
    );
  }

  private async reconcileOpen(
    job: PayoutJobContext,
    store: PayoutStore,
    s: PayoutSnapshot,
    onChain: Extract<ChainPayoutState, { kind: 'pending' | 'approved' }>,
  ): Promise<StepOutcome> {
    const status = s.payout.status;
    if (this.lapsed(onChain)) {
      // It can never execute now, and it holds its funds until it is
      // cancelled. Only the executor may send that, on its own queue.
      await store.apply(job.payoutId, { enqueue: [{ task: 'payout.cancel' }] });
      this.o.log(
        logLine('payout_lapsed', {
          principalId: job.principalId,
          projectId: job.projectId,
          payoutId: job.payoutId,
          status,
          chain: onChain.kind,
        }),
      );
      return 'lapsed';
    }
    switch (status) {
      case 'queued': {
        const path = [{ from: 'queued', to: 'submitting' }] as const;
        if (!(await this.move(job, RECONCILE, store, { path }))) return 'stale';
        return this.follow(job, store, s, 'submitting', onChain, undefined, RECONCILE);
      }
      case 'submitting':
        return this.follow(job, store, s, 'submitting', onChain, undefined, RECONCILE);
      case 'pending_approval':
        // Still waiting on its approvers: nothing to fix until they act or it lapses.
        if (onChain.kind === 'pending') return 'waiting';
        return this.follow(job, store, s, 'pending_approval', onChain, undefined, RECONCILE);
      case 'needs_attention':
        return 'waiting';
      default:
        break;
    }
    // Approved or settling here.
    if (onChain.kind === 'pending') {
      this.drift(job, RECONCILE, status, 'pending');
      return this.giveUp(job, RECONCILE, store, s, 'CHAIN_PENDING');
    }
    return this.stuck(s) ? this.giveUp(job, RECONCILE, store, s, 'EXECUTE_STALLED') : 'waiting';
  }

  /**
   * payout.cancel: cancels a lapsed payout with the executor, which releases
   * the funds it holds, and finishes the record. The adapter reads the chain
   * first and sends only for an open payout past its expiry, so a retry after
   * the cancel landed finds it cancelled and sends nothing.
   */
  async cancelLapsed(job: PayoutJobContext, store: PayoutStore): Promise<StepOutcome> {
    const s = await store.load(job.payoutId);
    if (s === undefined) return 'missing';
    const status = s.payout.status;
    if (isTerminal(status)) return this.ensureReceipt(store, s);
    if (!RECONCILED.has(status)) return 'not_ready';
    let result: LapsedCancel;
    try {
      result = await this.o.chain.cancelLapsedPayout(
        s.mandate.contractAddress,
        s.payout.onchainPayoutId,
        this.o.signers.executor,
        this.send(job),
      );
    } catch (error) {
      if (!(error instanceof ChainError) || error.code !== 'CONTRACT_REFUSED') throw error;
      // Still open and refused: the chain's clock is behind ours, or the
      // mandate takes no cancel at all, as after a revoke. The next sweep
      // asks again; the line says why it waits.
      this.o.log(
        logLine('payout_cancel_refused', {
          principalId: job.principalId,
          projectId: job.projectId,
          payoutId: job.payoutId,
          specError: specErrorOf(error),
        }),
      );
      return 'waiting';
    }
    switch (result.kind) {
      case 'cancelled':
        return this.close(job, CANCEL, store, s, 'cancelled', result.txHash);
      case 'not_lapsed':
        return 'waiting';
      case 'closed':
        // Finished another way since the sweep looked; reconcile records how.
        await store.apply(job.payoutId, { enqueue: [{ task: 'payout.reconcile' }] });
        return 'handed_on';
      case 'absent':
        this.drift(job, CANCEL, status, 'absent');
        return 'drift';
    }
  }
}

const RECONCILE = 'payout.reconcile';
const CANCEL = 'payout.cancel';

/** The statuses reconcile looks at: every open one, and the one waiting on a person. */
const RECONCILED: ReadonlySet<PayoutStatus> = new Set<PayoutStatus>([
  'queued',
  'submitting',
  'pending_approval',
  'approved',
  'settling',
  'needs_attention',
]);
