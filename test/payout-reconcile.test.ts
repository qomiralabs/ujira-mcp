// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// payout.reconcile and payout.cancel against the real Stellar adapter over the
// fake mandate RPC, one drift case at a time, with the payout held in memory
// by the database's rules. Two things hold in every case: reconcile never
// sends a request or an execute, and a lapsed payout is cancelled only by the
// executor.

import { createHash, randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ChainError, type ChainAdapter } from '../src/chain/adapter.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { address, bytes32 } from '../src/chain/stellar/codec.js';
import {
  TESTNET_FACTORY,
  TESTNET_USDC_CONTRACT,
  TESTNET_USDC_ISSUER,
} from '../src/chain/stellar/testnet.js';
import type { Database, QueuedJob } from '../src/db/index.js';
import { payoutSigners } from '../src/payouts/signers.js';
import type { PayoutStatus } from '../src/payouts/status.js';
import {
  DEFAULT_SEND_WINDOW_MS,
  DEFAULT_STUCK_AFTER_MS,
  LAPSE_MARGIN_SECONDS,
  PayoutWorkflow,
  closedPath,
} from '../src/payouts/workflow.js';
import { payoutJobHandler, type WorkerTransaction } from '../src/worker/payout-jobs.js';
import { payoutTasks } from '../src/worker/payout-tasks.js';
import {
  FakeMandateRpc,
  MANDATE,
  UNIT,
  agent,
  approver,
  executor,
  testSigner,
} from './fake-rpc.js';
import { FakeNetwork } from './fake-network.js';
import { KilledError, MemoryPayoutStore, PRINCIPAL, PROJECT } from './payout-memory-store.js';

const START = 1_800_000_000_000;
const DAY_MS = 86_400_000;
/** Past the fake mandate's one day time to live and reconcile's margin. */
const LAPSE_MS = DAY_MS + Number(LAPSE_MARGIN_SECONDS) * 1000;

function world(amount: bigint, o: { readonly noExpiry?: boolean } = {}) {
  const clock = { now: new Date(START) };
  const now = () => clock.now;
  const rpc = new FakeMandateRpc();
  const real = new StellarChainAdapter({
    gateway: rpc,
    chain: new FakeNetwork(),
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
    now: () => clock.now.getTime(),
  });
  // Another chain's adapter may not know when a payout lapses.
  const chain: ChainAdapter =
    o.noExpiry === true
      ? Object.assign(Object.create(real) as ChainAdapter, {
          payoutState: async (...args: Parameters<ChainAdapter['payoutState']>) => {
            const state = await real.payoutState(...args);
            if (state.kind === 'pending') return { kind: 'pending', approvals: state.approvals };
            if (state.kind === 'approved') return { kind: 'approved' };
            return state;
          },
        })
      : real;
  const destination = testSigner('ada').publicKey;
  const recipientRef = createHash('sha256').update('ada').digest('hex');
  rpc.allowRecipient(recipientRef, destination);
  const store = new MemoryPayoutStore(
    { amount, destination, recipientRef, onchainPayoutId: randomBytes(32).toString('hex') },
    now,
  );
  const lines: string[] = [];
  const workflow = new PayoutWorkflow({
    chain,
    signers: payoutSigners({ executor, projectKeys: { signer: () => Promise.resolve(agent) } }),
    log: (line) => lines.push(line),
    now,
  });
  const job = {
    principalId: PRINCIPAL,
    projectId: PROJECT,
    payoutId: store.payout.id,
    signal: new AbortController().signal,
  };
  const count = (call: string) => rpc.calls.filter((c) => c === call).length;
  const sends = () => ({
    requests: count('invoke:request_payout'),
    executes: count('invoke:execute'),
  });
  return {
    rpc,
    store,
    workflow,
    job,
    lines,
    count,
    sends,
    /** Moves our clock and the mandate's together. */
    later: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
      rpc.now += BigInt(Math.floor(ms / 1000));
    },
    /** Moves only our clock, as a job that waited would see it. */
    wait: (ms: number) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    advance: () => workflow.advance(job, store),
    execute: () => workflow.execute(job, store),
    reconcile: () => workflow.reconcile(job, store),
    cancel: () => workflow.cancelLapsed(job, store),
    sign: async (method: 'approve' | 'reject') => {
      await rpc.invoke(
        MANDATE,
        method,
        [address(approver.publicKey), bytes32(store.payout.onchainPayoutId)],
        approver,
      );
    },
    /** Puts the record in a status without a write, as a lost job would leave it. */
    setStatus: (status: PayoutStatus) => {
      store.payout = { ...store.payout, status };
    },
  };
}

type World = ReturnType<typeof world>;

/** Requests a payout at or above the threshold, so it waits for approval. */
async function pending(o: { readonly noExpiry?: boolean } = {}): Promise<World> {
  const w = world(25n * UNIT, o);
  expect(await w.advance()).toBe('waiting');
  expect(w.store.payout.status).toBe('pending_approval');
  return w;
}

describe('reconcile, for each drift case', () => {
  it('records a payout executed on chain but left settling as paid, with its hash', async () => {
    const w = world(5n * UNIT);
    expect(await w.advance()).toBe('approved');
    // The worker dies after the execute landed and before paid was written.
    w.store.killWhen = (change) => change.path?.some((step) => step.to === 'paid') === true;
    await expect(w.execute()).rejects.toBeInstanceOf(KilledError);
    w.store.killWhen = undefined;
    expect(w.store.payout.status).toBe('settling');
    const hash = w.store.legs[0]?.txHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const before = w.sends();

    w.wait(15 * 60_000);
    expect(await w.reconcile()).toBe('paid');
    expect(w.store.payout.status).toBe('paid');
    expect(w.store.payout.settledAt).not.toBeNull();
    expect(w.store.legs.map((leg) => [leg.status, leg.txHash])).toEqual([['settled', hash]]);
    expect(w.store.queued().at(-1)).toBe('receipt.issue');
    expect(w.sends()).toEqual(before);
    expect(w.rpc.paid).toHaveLength(1);
    expect(w.lines.join('\n')).toContain('task=payout.reconcile from=settling to=paid');
  });

  it('hands a lapsed pending payout to the executor, which cancels it and releases its funds', async () => {
    const w = await pending();
    expect(w.rpc.pending).toBe(25n * UNIT);
    const before = w.sends();

    w.later(LAPSE_MS);
    expect(await w.reconcile()).toBe('lapsed');
    expect(w.store.queued().at(-1)).toBe('payout.cancel');
    expect(w.store.payout.status).toBe('pending_approval');
    expect(w.count('invoke:cancel')).toBe(0);
    expect(w.lines.join('\n')).toContain('event=payout_lapsed');

    expect(await w.cancel()).toBe('cancelled');
    expect(w.store.payout.status).toBe('cancelled');
    expect(w.store.legs.map((leg) => leg.status)).toEqual(['cancelled']);
    expect(w.store.queued().at(-1)).toBe('receipt.issue');
    // Cancelled by the executor, never the agent, and what it held is free again.
    expect(w.rpc.cancelledBy).toEqual([executor.publicKey]);
    expect(w.rpc.pending).toBe(0n);
    expect(w.sends()).toEqual(before);
    expect(w.lines.join('\n')).toMatch(/task=payout.cancel from=pending_approval to=cancelled tx=/);
  });

  it('leaves a payout inside its time to live with its approvers, writing nothing', async () => {
    const w = await pending();
    const writes = w.store.writes.length;
    w.later(DAY_MS - 60_000);
    expect(await w.reconcile()).toBe('waiting');
    expect(w.store.writes).toHaveLength(writes);
    // Lapsed by the chain's clock but within our margin: still waiting.
    w.later(60_000);
    expect(await w.reconcile()).toBe('waiting');
    expect(w.store.writes).toHaveLength(writes);
  });

  it('never calls a payout lapsed when the adapter gives no expiry', async () => {
    const w = await pending({ noExpiry: true });
    w.later(LAPSE_MS * 2);
    expect(await w.reconcile()).toBe('waiting');
    expect(w.store.queued()).not.toContain('payout.cancel');
    expect(w.store.payout.status).toBe('pending_approval');
  });

  it('follows a request that landed while the record stayed submitting', async () => {
    const w = await pending();
    w.setStatus('submitting');
    const before = w.sends();
    expect(await w.reconcile()).toBe('waiting');
    expect(w.store.payout.status).toBe('pending_approval');
    expect(w.sends()).toEqual(before);
  });

  it('follows an approval no job saw, handing the payout to execute', async () => {
    const w = await pending();
    await w.sign('approve');
    expect(await w.reconcile()).toBe('approved');
    expect(w.store.payout.status).toBe('approved');
    expect(w.store.queued().at(-1)).toBe('payout.execute');
    expect(w.count('invoke:execute')).toBe(0);
  });

  it('records a rejection no job saw, with the receipt', async () => {
    const w = await pending();
    await w.sign('reject');
    expect(await w.reconcile()).toBe('rejected');
    expect(w.store.legs.map((leg) => leg.status)).toEqual(['cancelled']);
    expect(w.store.queued().at(-1)).toBe('receipt.issue');
  });

  it('records a request that landed while the record stayed queued', async () => {
    const w = await pending();
    w.setStatus('queued');
    expect(await w.reconcile()).toBe('waiting');
    expect(w.store.payout.status).toBe('pending_approval');
    expect(w.store.queued().at(-1)).toMatch(/^payout\.advance\+\d+s$/);
    expect(w.count('invoke:request_payout')).toBe(1);
  });

  it('sends no request for a payout the chain never saw, and gives it to a person once no job can be retrying it', async () => {
    const w = world(5n * UNIT);
    expect(await w.reconcile()).toBe('waiting');
    w.wait(DEFAULT_STUCK_AFTER_MS);
    expect(await w.reconcile()).toBe('needs_attention');
    expect(w.store.history).toEqual(['queued', 'submitting', 'needs_attention']);
    expect(w.lines.join('\n')).toContain('reason=REQUEST_STALLED');
    expect(w.sends()).toEqual({ requests: 0, executes: 0 });
    // Waiting on a person, it has nothing new to say.
    expect(await w.reconcile()).toBe('waiting');
  });

  it('sends no execute for an approved payout, and gives it to a person once stuck', async () => {
    const w = world(5n * UNIT);
    expect(await w.advance()).toBe('approved');
    expect(await w.reconcile()).toBe('waiting');
    w.wait(DEFAULT_STUCK_AFTER_MS);
    expect(await w.reconcile()).toBe('needs_attention');
    expect(w.lines.join('\n')).toContain('reason=EXECUTE_STALLED');
    expect(w.count('invoke:execute')).toBe(0);
  });

  it('ends a settling payout the chain cancelled as failed, since nothing was or can be paid', async () => {
    const w = world(5n * UNIT);
    await w.advance();
    w.setStatus('settling');
    w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 5 });
    expect(await w.reconcile()).toBe('failed');
    expect(w.store.history.slice(-2)).toEqual(['needs_attention', 'failed']);
    expect(w.store.legs.map((leg) => leg.status)).toEqual(['cancelled']);
    expect(w.store.queued().at(-1)).toBe('receipt.issue');
    expect(w.lines.join('\n')).toContain('reason=CHAIN_CANCELLED');
  });

  it('cancels a lapsed approved payout that never executed, and ends it failed', async () => {
    const w = world(5n * UNIT);
    await w.advance();
    expect(w.rpc.committed).toBe(5n * UNIT);
    w.later(LAPSE_MS);
    expect(await w.reconcile()).toBe('lapsed');
    expect(await w.cancel()).toBe('failed');
    expect(w.store.history.slice(-3)).toEqual(['settling', 'needs_attention', 'failed']);
    expect(w.rpc.committed).toBe(0n);
    expect(w.rpc.paid).toEqual([]);
  });

  it('cancels a lapsed payout a person was looking at, and ends it failed', async () => {
    const w = await pending();
    w.setStatus('needs_attention');
    w.later(LAPSE_MS);
    expect(await w.reconcile()).toBe('lapsed');
    expect(await w.cancel()).toBe('failed');
    expect(w.rpc.pending).toBe(0n);
  });

  it('finishes a needs_attention payout the chain closed', async () => {
    const w = await pending();
    w.setStatus('needs_attention');
    await w.sign('reject');
    expect(await w.reconcile()).toBe('failed');
    expect(w.store.history.at(-1)).toBe('failed');
  });

  it('pays out a needs_attention payout whose recorded execute landed', async () => {
    const w = world(5n * UNIT);
    await w.advance();
    w.store.killWhen = (change) => change.path?.some((step) => step.to === 'paid') === true;
    await expect(w.execute()).rejects.toBeInstanceOf(KilledError);
    w.store.killWhen = undefined;
    w.setStatus('needs_attention');
    expect(await w.reconcile()).toBe('paid');
    expect(w.store.history.at(-1)).toBe('paid');
  });

  it('marks a payout the chain executed with no recorded send as needing attention', async () => {
    const w = await pending();
    w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 3 });
    expect(await w.reconcile()).toBe('needs_attention');
    expect(w.store.history.slice(-3)).toEqual(['approved', 'settling', 'needs_attention']);
    expect(w.lines.join('\n')).toContain('reason=EXECUTED_UNRECORDED');
  });

  it('walks a queued or submitting payout the chain executed to needs_attention', async () => {
    for (const status of ['queued', 'submitting'] as const) {
      const w = world(5n * UNIT);
      w.setStatus(status);
      w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 3 });
      expect(await w.reconcile(), status).toBe('needs_attention');
      expect(w.store.history.slice(-3), status).toEqual([
        'approved',
        'settling',
        'needs_attention',
      ]);
    }
  });

  it('waits on a recorded execute that may still land, and gives up once it cannot', async () => {
    const w = world(5n * UNIT);
    await w.advance();
    const unseen = 'ab'.repeat(32);
    w.setStatus('settling');
    w.store.legs = w.store.legs.map((leg) => ({ ...leg, status: 'submitted', txHash: unseen }));
    w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 3 });
    expect(await w.reconcile()).toBe('waiting');
    w.wait(DEFAULT_SEND_WINDOW_MS);
    expect(await w.reconcile()).toBe('needs_attention');
  });

  it('a needs_attention payout executed by an unrecorded send waits for its person', async () => {
    const w = await pending();
    w.setStatus('needs_attention');
    w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 3 });
    expect(await w.reconcile()).toBe('waiting');
  });

  it('reports drift when the chain lost a payout it held, moving it on only where it can', async () => {
    const w = await pending();
    w.rpc.payouts.delete(w.store.payout.onchainPayoutId);
    expect(await w.reconcile()).toBe('drift');
    expect(w.store.payout.status).toBe('pending_approval');
    expect(w.lines.join('\n')).toContain('event=payout_drift');
    expect(w.lines.join('\n')).toContain(
      'task=payout.reconcile status=pending_approval chain=absent',
    );

    w.setStatus('settling');
    expect(await w.reconcile()).toBe('needs_attention');
    expect(w.lines.join('\n')).toContain('reason=CHAIN_ABSENT');

    const asked = await pending();
    asked.setStatus('needs_attention');
    asked.rpc.payouts.delete(asked.store.payout.onchainPayoutId);
    expect(await asked.reconcile()).toBe('drift');
  });

  it('leaves a needs_attention payout whose request never landed', async () => {
    const w = world(5n * UNIT);
    w.setStatus('needs_attention');
    expect(await w.reconcile()).toBe('waiting');
    expect(w.lines.join('\n')).not.toContain('payout_drift');
  });

  it('marks an approved payout the chain shows pending as drift for a person', async () => {
    const w = await pending();
    w.setStatus('approved');
    expect(await w.reconcile()).toBe('needs_attention');
    expect(w.lines.join('\n')).toContain('reason=CHAIN_PENDING');
  });

  it('a pending payout a person holds stays with them until it lapses', async () => {
    const w = await pending();
    w.setStatus('needs_attention');
    expect(await w.reconcile()).toBe('waiting');
  });

  it('queues a lost receipt for a finished payout, and leaves reserved and missing ones', async () => {
    const w = world(5n * UNIT);
    w.setStatus('blocked');
    w.store.payout = { ...w.store.payout, blockedBy: 'MANDATE_PAUSED' };
    expect(await w.reconcile()).toBe('finished');
    expect(w.store.queued()).toEqual(['receipt.issue']);
    w.setStatus('partly_paid');
    expect(await w.reconcile()).toBe('not_ready');
    expect(await w.cancel()).toBe('not_ready');
    const other = { ...w.job, payoutId: '00000000-0000-4000-8000-000000000000' };
    expect(await w.workflow.reconcile(other, w.store)).toBe('missing');
    expect(await w.workflow.cancelLapsed(other, w.store)).toBe('missing');
    expect(w.count('read:payout')).toBe(0);
  });

  it('is stale, writing nothing more, when another run moved a queued payout first', async () => {
    const w = await pending();
    w.setStatus('queued');
    const original = w.store.apply.bind(w.store);
    w.store.apply = (id, change) =>
      change.path?.[0]?.from === 'queued' ? Promise.resolve(false) : original(id, change);
    expect(await w.reconcile()).toBe('stale');
  });

  it('fails the run, for the queue to retry, when the chain cannot be read', async () => {
    const w = await pending();
    w.rpc.down = true;
    await expect(w.reconcile()).rejects.toBeInstanceOf(ChainError);
  });
});

describe('payout.cancel', () => {
  it('waits, sending nothing, when the chain says the payout has not lapsed', async () => {
    const w = await pending();
    const writes = w.store.writes.length;
    expect(await w.cancel()).toBe('waiting');
    expect(w.count('invoke:cancel')).toBe(0);
    expect(w.store.writes).toHaveLength(writes);
  });

  it('waits, saying why, when the mandate refuses the cancel', async () => {
    const w = await pending();
    w.later(LAPSE_MS);
    w.rpc.revoked = true;
    expect(await w.cancel()).toBe('waiting');
    expect(w.lines.join('\n')).toContain('event=payout_cancel_refused');
    expect(w.lines.join('\n')).toContain('specError=MANDATE_REVOKED');
    expect(w.store.payout.status).toBe('pending_approval');
  });

  it('hands a payout that finished another way back to reconcile', async () => {
    const w = await pending();
    w.rpc.payouts.set(w.store.payout.onchainPayoutId, { tombstone: 4 });
    expect(await w.cancel()).toBe('handed_on');
    expect(w.store.queued().at(-1)).toBe('payout.reconcile');
  });

  it('reports drift for a payout the chain does not hold', async () => {
    const w = world(5n * UNIT);
    expect(await w.cancel()).toBe('drift');
    expect(w.lines.join('\n')).toContain('task=payout.cancel status=queued chain=absent');
  });

  it('a cancel whose answer was lost is found on the retry, and never sent twice', async () => {
    const w = await pending();
    w.later(LAPSE_MS);
    w.rpc.loseAnswerOf = 'cancel';
    await expect(w.cancel()).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(w.store.payout.status).toBe('pending_approval');
    expect(await w.cancel()).toBe('cancelled');
    expect(w.rpc.cancelledBy).toEqual([executor.publicKey]);
    expect(w.count('invoke:cancel')).toBe(1);
  });

  it('a worker killed after the cancel landed finishes the record on the rerun', async () => {
    const w = await pending();
    w.later(LAPSE_MS);
    w.store.killWhen = (change) => change.path?.some((step) => step.to === 'cancelled') === true;
    await expect(w.cancel()).rejects.toBeInstanceOf(KilledError);
    w.store.killWhen = undefined;
    expect(await w.cancel()).toBe('cancelled');
    expect(w.count('invoke:cancel')).toBe(1);
    expect(await w.cancel()).toBe('finished');
  });

  it('fails the run on an outage, for the queue to retry', async () => {
    const w = await pending();
    w.later(LAPSE_MS);
    w.rpc.down = true;
    await expect(w.cancel()).rejects.toBeInstanceOf(ChainError);
  });
});

describe('the closed paths', () => {
  it('end before approval in the chain outcome, and after it in failed', () => {
    expect(closedPath('queued', 'cancelled').map((s) => s.to)).toEqual([
      'submitting',
      'pending_approval',
      'cancelled',
    ]);
    expect(closedPath('submitting', 'rejected').map((s) => s.to)).toEqual([
      'pending_approval',
      'rejected',
    ]);
    expect(closedPath('approved', 'cancelled').map((s) => s.to)).toEqual([
      'settling',
      'needs_attention',
      'failed',
    ]);
    for (const status of ['paid', 'blocked', 'partly_paid'] as const) {
      expect(closedPath(status, 'cancelled')).toEqual([]);
    }
  });
});

function fakeDb(): Database {
  return {
    withTenant: async (
      _role: string,
      _context: unknown,
      work: (tx: WorkerTransaction) => Promise<unknown>,
    ) => work(undefined as unknown as WorkerTransaction),
  } as unknown as Database;
}

describe('each payout task', () => {
  it('runs its own step under the job and logs the outcome', async () => {
    const w = world(5n * UNIT);
    const lines: string[] = [];
    const tasks = payoutTasks({
      workflow: w.workflow,
      log: (l) => lines.push(l),
      storeFor: () => w.store,
    });
    expect(tasks.map((t) => t.task)).toEqual([
      'payout.advance',
      'payout.execute',
      'payout.reconcile',
      'payout.cancel',
    ]);
    const run = async (task: string) => {
      const definition = tasks.find((t) => t.task === task);
      if (definition === undefined) throw new Error(`no task ${task}`);
      const handler = payoutJobHandler(fakeDb(), definition, (l) => lines.push(l));
      await handler({
        id: '1',
        task,
        payload: { principalId: PRINCIPAL, projectId: PROJECT, payoutId: w.store.payout.id },
        attempt: 1,
        maxAttempts: 10,
        signal: new AbortController().signal,
      });
    };
    await run('payout.advance');
    expect(w.store.payout.status).toBe('approved');
    await run('payout.reconcile');
    await run('payout.execute');
    expect(w.store.payout.status).toBe('paid');
    await run('payout.cancel');
    expect(w.store.payout.status).toBe('paid');
    const steps = lines.filter((l) => l.startsWith('event=payout_step '));
    expect(steps.map((l) => /task=(\S+) outcome=(\S+)/.exec(l)?.slice(1))).toEqual([
      ['payout.advance', 'approved'],
      ['payout.reconcile', 'waiting'],
      ['payout.execute', 'paid'],
      ['payout.cancel', expect.any(String)],
    ]);
  });

  it('ends a job whose payout the tenant does not have, moving nothing', async () => {
    const w = world(5n * UNIT);
    const lines: string[] = [];
    const [reconcile] = payoutTasks({
      workflow: w.workflow,
      log: (l) => lines.push(l),
      storeFor: () => w.store,
    }).filter((t) => t.task === 'payout.reconcile');
    if (reconcile === undefined) throw new Error('no reconcile task');
    await expect(
      reconcile.run(
        {
          principalId: PRINCIPAL,
          projectId: PROJECT,
          payoutId: '00000000-0000-4000-8000-000000000000',
          attempt: 1,
          signal: new AbortController().signal,
        } as never,
        undefined as never,
      ),
    ).rejects.toMatchObject({ name: 'JobTargetMissingError' });
    expect(lines.filter((l) => l.startsWith('event=payout_step '))).toEqual([]);
  });
});

describe('the mending tasks', () => {
  it('leave the payout as it is when they fail for the last time', async () => {
    const w = await pending();
    w.rpc.down = true;
    const lines: string[] = [];
    const db = {
      withTenant: async (
        _role: string,
        _context: unknown,
        work: (tx: WorkerTransaction) => Promise<unknown>,
      ) => work(undefined as unknown as WorkerTransaction),
    } as unknown as Database;
    const called: string[] = [];
    const tasks = payoutTasks({
      workflow: w.workflow,
      log: (line) => lines.push(line),
      storeFor: () => w.store,
      deadLetter: () => {
        called.push('forward');
        return Promise.resolve('needs_attention');
      },
      leave: () => {
        called.push('leave');
        return Promise.resolve(w.store.payout.status);
      },
    });
    for (const task of tasks.filter(
      (t) => t.task === 'payout.reconcile' || t.task === 'payout.cancel',
    )) {
      const handler = payoutJobHandler(db, task, (line) => lines.push(line));
      const queued: QueuedJob = {
        id: '9',
        task: task.task,
        payload: { principalId: PRINCIPAL, projectId: PROJECT, payoutId: w.store.payout.id },
        attempt: 3,
        maxAttempts: 3,
        signal: new AbortController().signal,
      };
      await expect(handler(queued)).rejects.toBeInstanceOf(ChainError);
    }
    expect(called).toEqual(['leave', 'leave']);
    expect(w.store.payout.status).toBe('pending_approval');
    expect(lines.join('\n')).toContain('payout_status=pending_approval');
  });
});
