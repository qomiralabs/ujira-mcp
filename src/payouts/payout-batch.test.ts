// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The batch service on the real Stellar adapter, over the fake RPC and an
// in-memory store: what is refused before anything is asked or written, how
// a batch is fitted against the mandate's limits as a whole, and what a retry
// gets. The same service on a real database is in
// src/api/routes/payout-batches.db.test.ts.

import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { FakeNetwork } from '../../test/fake-network.js';
import {
  agent,
  ASSET,
  FakeMandateRpc,
  MANDATE,
  principal,
  testSigner,
  UNIT,
} from '../../test/fake-rpc.js';
import { StellarChainAdapter } from '../chain/stellar/adapter.js';
import type { MandateConfigView, MandateStateView } from '../chain/types.js';
import {
  PayoutConflictError,
  type CreatedPayoutBatch,
  type Mandate,
  type NewPayoutBatch,
  type PayoutBatchView,
  type PayoutMethod,
  type PayoutView,
  type ProjectContext,
  type Recipient,
  type StorableCheck,
} from '../db/index.js';
import { tokenAmount, type TokenAmount } from '../money/index.js';
import {
  BATCH_LIMIT_BLOCKS,
  batchRequestHash,
  createPayoutBatchService,
  fitBatch,
  PayoutBatchError,
  type BatchItemInput,
  type BatchTargets,
  type CreateBatchInput,
  type PayoutBatchStore,
} from './payout-batch.js';
import { PayoutServiceError } from './payout-service.js';

const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = `USDC:${ISSUER}`;
const TESTNET = 'stellar:testnet';
// The fake mandate's clock, so simulated deadlines are in its future.
const CHAIN_NOW = new Date(1_800_000_000_000);
const CONTEXT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const OTHER: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const CREATED = new Date('2026-12-04T09:00:00.000Z');

interface Person {
  readonly recipient: Recipient;
  readonly method: PayoutMethod | null;
}

class MemoryBatchStore implements PayoutBatchStore {
  mandate: Mandate | undefined;
  readonly people = new Map<string, Person>();
  readonly taken = new Set<string>();
  readonly batches = new Map<string, PayoutBatchView>();
  readonly written: NewPayoutBatch[] = [];
  readonly checks: StorableCheck[] = [];

  targets(
    context: ProjectContext,
    mandateId: string,
    ids: readonly string[],
  ): Promise<BatchTargets> {
    const ours = context.projectId === CONTEXT.projectId && this.mandate?.id === mandateId;
    const mandate = ours ? this.mandate : undefined;
    const recipients = new Map<string, Person>();
    for (const id of ids) {
      const person = this.people.get(id);
      if (mandate !== undefined && person?.recipient.mandateId === mandate.id) {
        recipients.set(id, person);
      }
    }
    return Promise.resolve({ mandate, recipients });
  }

  takenTasks(
    _context: ProjectContext,
    _mandateId: string,
    taskIds: readonly string[],
  ): Promise<readonly string[]> {
    return Promise.resolve(taskIds.filter((task) => this.taken.has(task)));
  }

  recordCheck(_context: ProjectContext, _methodId: string, check: StorableCheck): Promise<void> {
    this.checks.push(check);
    return Promise.resolve();
  }

  find(context: ProjectContext, key: string): Promise<PayoutBatchView | undefined> {
    return Promise.resolve(this.batches.get(`${context.projectId}:${key}`));
  }

  create(context: ProjectContext, input: NewPayoutBatch): Promise<CreatedPayoutBatch> {
    const id = `${context.projectId}:${input.idempotencyKey}`;
    const earlier = this.batches.get(id);
    if (earlier !== undefined) {
      if (earlier.batch.requestHash !== input.requestHash) {
        return Promise.reject(new PayoutConflictError('IDEMPOTENCY_KEY_REUSED'));
      }
      return Promise.resolve({ created: false, ...earlier });
    }
    this.written.push(input);
    const mandate = this.mandate;
    if (mandate === undefined) throw new Error('fixture');
    const batchId = randomUUID();
    const mandateUnit: TokenAmount = tokenAmount(0n, 'USDC', 'stellar');
    const items = input.items.map((item, index): PayoutView => {
      const zero: TokenAmount = { ...item.amount, amount: 0n };
      const payoutId = randomUUID();
      const person = this.people.get(item.recipientId);
      this.taken.add(item.taskId);
      return {
        principalId: context.principalId,
        payout: {
          id: payoutId,
          projectId: context.projectId,
          mandateId: mandate.id,
          recipientId: item.recipientId,
          taskId: item.taskId,
          idempotencyKey: `batch:${batchId}:${String(index)}`,
          network: TESTNET,
          amount: item.amount,
          fee: zero,
          status: item.blockedBy === undefined ? 'queued' : 'blocked',
          blockedBy: item.blockedBy ?? null,
          onchainPayoutId: item.onchainPayoutId,
          requestTxHash: null,
          metadata: item.metadata ?? {},
          createdAt: CREATED,
          updatedAt: CREATED,
          settledAt: null,
        },
        mandate: { id: mandate.id, contractAddress: mandate.contractAddress },
        recipient: { id: item.recipientId, label: person?.recipient.label ?? '' },
        legs: [],
        receiptId: null,
      };
    });
    const view: PayoutBatchView = {
      batch: {
        id: batchId,
        projectId: context.projectId,
        mandateId: mandate.id,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        network: TESTNET,
        itemCount: items.length,
        total: {
          ...mandateUnit,
          amount: input.items.reduce((total, entry) => total + entry.amount.amount, 0n),
        },
        createdAt: CREATED,
      },
      items,
    };
    this.batches.set(id, view);
    return Promise.resolve({ created: true, ...view });
  }
}

let rpc: FakeMandateRpc;
let network: FakeNetwork;
let store: MemoryBatchStore;
let logged: string[];
let ada: Person;
let grace: Person;
let nobody: Person;

function service() {
  const adapter = new StellarChainAdapter({
    gateway: rpc,
    chain: network,
    factory: 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7',
    asset: { code: 'USDC', issuer: ISSUER, contract: ASSET },
  });
  return createPayoutBatchService({
    store,
    chain: adapter,
    destinationAsset: () => USDC,
    now: () => CHAIN_NOW,
    log: (line) => logged.push(line),
    chainConcurrency: 3,
  });
}

function usdc(minor: bigint) {
  return { amount: minor.toString(), asset: 'USDC', network: TESTNET, scale: 7 };
}

function item(person: Person, units: bigint, over: Partial<BatchItemInput> = {}): BatchItemInput {
  return {
    recipientId: person.recipient.id,
    amount: usdc(units * UNIT),
    taskId: `task-${randomUUID()}`,
    ...over,
  };
}

function batch(items: readonly BatchItemInput[], over: Partial<CreateBatchInput> = {}) {
  return {
    mandateId: store.mandate?.id ?? '',
    items,
    idempotencyKey: `batch-${randomUUID()}`,
    ...over,
  };
}

function person(label: string, withWallet = true): Person {
  const mandateId = store.mandate?.id ?? '';
  const recipientRef = randomUUID().replace(/-/g, '').repeat(2);
  const destination = testSigner(`batch-${label}-${randomUUID()}`).publicKey;
  rpc.allowRecipient(recipientRef, destination);
  network.facts.set(destination, { exists: true, trustlines: [USDC], memoRequired: false });
  const recipient: Recipient = {
    id: randomUUID(),
    projectId: CONTEXT.projectId,
    mandateId,
    label,
    recipientRef,
    status: 'active',
    createdAt: CREATED,
  };
  const method: PayoutMethod | null = withWallet
    ? {
        id: randomUUID(),
        projectId: CONTEXT.projectId,
        recipientId: recipient.id,
        method: 'stellar_wallet',
        destination,
        verifiedAt: null,
        addedBy: 'owner',
        destinationStatus: 'receivable',
        checkedAt: CREATED,
        createdAt: CREATED,
      }
    : null;
  const made = { recipient, method };
  store.people.set(recipient.id, made);
  return made;
}

function statuses(created: CreatedPayoutBatch): [string, string | null][] {
  return created.items.map((view) => [view.payout.status, view.payout.blockedBy]);
}

const reads = () => rpc.calls.filter((call) => call.startsWith('read:')).length;
const simulations = () => rpc.calls.filter((call) => call.startsWith('simulate:')).length;

beforeEach(() => {
  rpc = new FakeMandateRpc();
  network = new FakeNetwork();
  logged = [];
  store = new MemoryBatchStore();
  store.mandate = {
    id: randomUUID(),
    projectId: CONTEXT.projectId,
    name: 'Payroll',
    network: TESTNET,
    contractAddress: MANDATE,
    asset: 'USDC',
    scale: 7,
    agentKeyId: randomUUID(),
    agentAddress: agent.publicKey,
    principalWallet: principal.publicKey,
    createdTxHash: null,
    createdAt: CREATED,
  };
  ada = person('Ada');
  grace = person('Grace');
  nobody = person('Nobody', false);
});

describe('creating a batch', () => {
  it('writes every item in order, simulating each and reading the mandate once', async () => {
    const one = await service().create(CONTEXT, batch([item(ada, 5n)]), 'r1');
    expect(one.created).toBe(true);
    const oneRead = reads();
    rpc.calls.length = 0;
    const input = batch([item(ada, 5n), item(grace, 25n), item(ada, 1n), item(grace, 2n)]);
    const made = await service().create(CONTEXT, input, 'r2');
    expect(made.items.map((view) => view.payout.taskId)).toEqual(
      input.items.map((entry) => entry.taskId),
    );
    expect(statuses(made)).toEqual([
      ['queued', null],
      ['queued', null],
      ['queued', null],
      ['queued', null],
    ]);
    expect(reads()).toBe(oneRead);
    expect(simulations()).toBe(4);
    // Simulated only; the worker requests each payout.
    expect(rpc.calls.filter((call) => call.startsWith('invoke:'))).toEqual([]);
    const written = store.written.at(-1);
    expect(written?.requestHash).toBe(batchRequestHash(input));
    expect(written?.items.map((entry) => entry.amount.amount)).toEqual([
      5n * UNIT,
      25n * UNIT,
      1n * UNIT,
      2n * UNIT,
    ]);
    expect(logged.at(-1)).toContain('event=payout_batch_created');
    expect(logged.join('\n')).not.toContain(ada.method?.destination ?? 'none');
  });

  it('blocks the items that would pass the free balance once the earlier ones are counted', async () => {
    rpc.balance = 30n * UNIT;
    const made = await service().create(
      CONTEXT,
      batch([item(ada, 15n), item(grace, 15n), item(ada, 15n), item(grace, 1n)]),
      'r',
    );
    // Each alone fits the 30 free; the third does not once two are counted,
    // and the small one after it still fits nothing left.
    expect(statuses(made)).toEqual([
      ['queued', null],
      ['queued', null],
      ['blocked', BATCH_LIMIT_BLOCKS.funds],
      ['blocked', BATCH_LIMIT_BLOCKS.funds],
    ]);
  });

  it('blocks the items past the total budget, in the contract order of checks', async () => {
    rpc.limits = { ...rpc.limits, totalBudget: 40n * UNIT };
    rpc.balance = 38n * UNIT;
    const made = await service().create(
      CONTEXT,
      batch([item(ada, 5n), item(grace, 5n), item(ada, 35n)]),
      'r',
    );
    // Alone the third fits both; after the first two it passes neither the
    // budget nor the funds, and the budget is checked first.
    expect(statuses(made)).toEqual([
      ['queued', null],
      ['queued', null],
      ['blocked', BATCH_LIMIT_BLOCKS.budget],
    ]);
  });

  it("blocks the items past a recipient's daily cap, counting each recipient apart", async () => {
    const made = await service().create(
      CONTEXT,
      batch([item(ada, 40n), item(ada, 40n), item(grace, 40n), item(ada, 40n), item(ada, 20n)]),
      'r',
    );
    expect(statuses(made)).toEqual([
      ['queued', null],
      ['queued', null],
      ['queued', null],
      ['blocked', BATCH_LIMIT_BLOCKS.dailyCap],
      ['queued', null],
    ]);
  });

  it('lets an item the mandate refused on its own take nothing from the rest', async () => {
    rpc.balance = 30n * UNIT;
    const made = await service().create(
      CONTEXT,
      batch([item(ada, 60n), item(grace, 15n), item(ada, 15n)]),
      'r',
    );
    expect(statuses(made)).toEqual([
      ['blocked', 'PAYMENT_CAP_EXCEEDED'],
      ['queued', null],
      ['queued', null],
    ]);
  });

  it('writes every item queued when the chain does not answer, leaving the limits to the contract', async () => {
    rpc.down = true;
    const made = await service().create(CONTEXT, batch([item(ada, 15n), item(grace, 15n)]), 'r');
    expect(statuses(made)).toEqual([
      ['queued', null],
      ['queued', null],
    ]);
    expect(logged.join('\n')).toContain('event=payout_batch_limits_unchecked');
    expect(logged.join('\n')).toContain('event=payout_batch_chain_unavailable');
  });

  it('refuses the whole batch, naming every item that cannot be paid, before asking or writing anything', async () => {
    const stranger = randomUUID();
    const repeated = `task-${randomUUID()}`;
    const failure = service().create(
      CONTEXT,
      batch([
        item(ada, 5n, { taskId: repeated }),
        item(ada, 5n, { recipientId: stranger }),
        item(grace, 5n, { amount: { ...usdc(5n), asset: 'EURC' } }),
        item(grace, 5n, { taskId: repeated }),
        item(nobody, 5n),
        item(ada, 5n, { amount: { ...usdc(5n), amount: '9'.repeat(39) } }),
      ]),
      'r',
    );
    await expect(failure).rejects.toBeInstanceOf(PayoutBatchError);
    await failure.catch((error: unknown) => {
      expect(error).toMatchObject({
        code: 'ITEMS_INVALID',
        problems: [
          { index: 1, field: 'recipientId', issue: 'not_found' },
          { index: 2, field: 'amount.asset', issue: 'mismatch' },
          { index: 3, field: 'taskId', issue: 'duplicate' },
          { index: 4, field: 'recipientId', issue: 'recipient_has_no_method' },
          { index: 5, field: 'amount.amount', issue: 'too_big' },
        ],
      });
    });
    expect(store.written).toEqual([]);
    expect(rpc.calls).toEqual([]);
  });

  it('refuses the whole batch when a task already has a payout on the mandate', async () => {
    const first = item(ada, 5n);
    store.taken.add(first.taskId);
    const failure = service().create(CONTEXT, batch([item(grace, 5n), first]), 'r');
    await expect(failure).rejects.toMatchObject({
      code: 'TASKS_REUSED',
      problems: [{ index: 1, field: 'taskId', issue: 'reused' }],
    });
    expect(store.written).toEqual([]);
    expect(rpc.calls).toEqual([]);
  });

  it('answers a retry with the same payouts, asking the chain nothing, and refuses the key for another batch', async () => {
    const input = batch([item(ada, 5n), item(grace, 6n)]);
    const first = await service().create(CONTEXT, input, 'r1');
    rpc.calls.length = 0;
    const again = await service().create(CONTEXT, input, 'r2');
    expect(again.created).toBe(false);
    expect(again.items.map((view) => view.payout.id)).toEqual(
      first.items.map((view) => view.payout.id),
    );
    expect(rpc.calls).toEqual([]);
    expect(store.written).toHaveLength(1);
    expect(logged.at(-1)).toContain('event=payout_batch_create_retried');
    const changed = { ...input, items: [input.items[0] ?? item(ada, 5n)] };
    await expect(service().create(CONTEXT, changed, 'r3')).rejects.toEqual(
      new PayoutConflictError('IDEMPOTENCY_KEY_REUSED'),
    );
    expect(store.written).toHaveLength(1);
  });

  it('answers a retry that raced the first one with the first batch, not a task refusal', async () => {
    const input = batch([item(ada, 5n)]);
    const first = await service().create(CONTEXT, input, 'r1');
    // As if the retry looked for the batch just before the first committed.
    const find = store.find.bind(store);
    let looks = 0;
    store.find = (context, key) => {
      looks += 1;
      return looks === 1 ? Promise.resolve(undefined) : find(context, key);
    };
    const again = await service().create(CONTEXT, input, 'r2');
    expect(again.created).toBe(false);
    expect(again.batch.id).toBe(first.batch.id);
  });

  it("finds another project's mandate as not found, and writes nothing", async () => {
    await expect(service().create(OTHER, batch([item(ada, 5n)]), 'r')).rejects.toEqual(
      new PayoutServiceError('MANDATE_NOT_FOUND', 'no such mandate in this project'),
    );
    expect(store.written).toEqual([]);
  });

  it('refuses a mandate on a network this server does not serve', async () => {
    if (store.mandate === undefined) throw new Error('fixture');
    store.mandate = { ...store.mandate, network: 'stellar:pubnet' };
    await expect(service().create(CONTEXT, batch([item(ada, 5n)]), 'r')).rejects.toMatchObject({
      code: 'MANDATE_NOT_SERVED',
    });
  });

  it('refuses an empty batch and one past the most it may hold', async () => {
    await expect(service().create(CONTEXT, batch([]), 'r')).rejects.toBeInstanceOf(
      PayoutBatchError,
    );
    const many = Array.from({ length: 101 }, () => item(ada, 1n));
    await expect(service().create(CONTEXT, batch(many), 'r')).rejects.toBeInstanceOf(
      PayoutBatchError,
    );
  });
});

describe('batchRequestHash', () => {
  it('changes with the items and their order, and not with the key or the id case', () => {
    const input = batch([item(ada, 5n, { metadata: { a: '1', b: '2' } }), item(grace, 6n)]);
    const hash = batchRequestHash(input);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(batchRequestHash({ ...input, mandateId: input.mandateId.toUpperCase() })).toBe(hash);
    expect(batchRequestHash({ ...input, idempotencyKey: 'other' } as CreateBatchInput)).toBe(hash);
    const [x, y] = input.items;
    if (x === undefined || y === undefined) throw new Error('fixture');
    expect(batchRequestHash({ ...input, items: [y, x] })).not.toBe(hash);
    expect(batchRequestHash({ ...input, items: [x] })).not.toBe(hash);
    expect(batchRequestHash({ ...input, items: [{ ...x, metadata: { b: '2', a: '1' } }, y] })).toBe(
      hash,
    );
  });
});

describe('fitBatch', () => {
  const view = (
    limits: Partial<MandateConfigView['limits']>,
    state: Partial<MandateStateView>,
  ): { config: MandateConfigView; state: MandateStateView } => ({
    config: {
      principal: principal.publicKey,
      asset: ASSET,
      recipientMode: 1,
      agents: [agent.publicKey],
      approvers: [],
      approvalsRequired: 1,
      executors: [],
      limits: {
        totalBudget: 100n,
        perPaymentCap: 100n,
        perRecipientDailyCap: 100n,
        approvalThreshold: 100n,
        payoutTtlSeconds: 300n,
        expiresAt: 0n,
        ...limits,
      },
      maxFeeBps: 0,
      feeAddress: principal.publicKey,
    },
    state: {
      spent: 0n,
      pending: 0n,
      committed: 0n,
      balance: 100n,
      free: 100n,
      paused: false,
      revoked: false,
      expired: false,
      ...state,
    },
  });
  const charge = (recipientId: string, amount: bigint, blockedBy?: string) => ({
    recipientId,
    charge: amount,
    blockedBy,
  });

  it('counts spent, pending and committed money against the budget', () => {
    expect(
      fitBatch(view({}, { spent: 30n, pending: 20n, committed: 10n }), [
        charge('a', 40n),
        charge('b', 1n),
      ]),
    ).toEqual([undefined, BATCH_LIMIT_BLOCKS.budget]);
  });

  it('keeps an item refused on its own as it was, taking nothing', () => {
    expect(
      fitBatch(view({}, { free: 10n }), [
        charge('a', 10n, 'RECIPIENT_NOT_ALLOWED'),
        charge('b', 10n),
      ]),
    ).toEqual(['RECIPIENT_NOT_ALLOWED', undefined]);
  });

  it('takes an item exactly at what is left', () => {
    expect(
      fitBatch(view({ perRecipientDailyCap: 50n }, { free: 60n }), [
        charge('a', 50n),
        charge('b', 10n),
        charge('b', 1n),
      ]),
    ).toEqual([undefined, undefined, BATCH_LIMIT_BLOCKS.funds]);
  });
});
