// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// POST /v1/payouts/batch end to end: the /v1 app, the batch service, the real
// database as the app role with the Graphile job queue, and the Stellar
// adapter on the fake RPC. Two principals, so the route is also run across
// tenants, and two pools for the races, as two server instances would be.

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { FakeNetwork } from '../../../test/fake-network.js';
import {
  agent,
  ASSET,
  FakeMandateRpc,
  MANDATE,
  principal,
  testSigner,
  UNIT,
} from '../../../test/fake-rpc.js';
import { StellarChainAdapter } from '../../chain/stellar/adapter.js';
import {
  agentKeys,
  entryPoints,
  mandates,
  payoutJobQueue,
  payoutMethods,
  recipients,
  type Database,
  type ProjectContext,
} from '../../db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  ownerQuery,
  queueFixture,
  type QueueFixture,
  type TestDatabase,
} from '../../db/testing/index.js';
import { createPayoutBatchService } from '../../payouts/payout-batch.js';
import { createPayoutService } from '../../payouts/payout-service.js';
import { databasePayoutBatchStore, databasePayoutStore } from '../../payouts/payout-store.js';
import { createV1App } from '../app.js';
import type { Authenticate, Caller } from '../authenticate.js';
import { errorEnvelopeSchema } from '../errors.js';
import { databaseIdempotencyStore } from '../idempotency-store.js';
import { payoutBatchRoutes } from './payout-batches.js';
import { payoutRoutes } from './payouts.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = `USDC:${ISSUER}`;
const TESTNET = 'stellar:testnet';
// The fake mandate's clock, so simulated deadlines are in its future.
const CHAIN_NOW = new Date(1_800_000_000_000);

interface Person {
  readonly recipientId: string;
  readonly recipientRef: string;
  readonly destination: string;
}

interface World {
  readonly context: ProjectContext;
  readonly mandateId: string;
  readonly ada: Person;
  readonly grace: Person;
}

let database: TestDatabase;
let queue: QueueFixture;
let db: Database;
let second: Database;
let rpc: FakeMandateRpc;
let network: FakeNetwork;
let adapter: StellarChainAdapter;
let a: World;
let b: World;

let seed = 0;
function wallet(): string {
  seed += 1;
  return testSigner(`batches-db-${String(seed)}-${randomUUID()}`).publicKey;
}

async function worldFor(name: string, contract: string, onChain: boolean): Promise<World> {
  const created = await db.unscoped((tx) =>
    entryPoints.createPrincipal(tx, { name, projectName: 'Main', ownerWallet: wallet() }),
  );
  const context = { principalId: created.principalId, projectId: created.projectId };
  return db.tenant(context).transaction(async (tx) => {
    const key = await agentKeys.create(
      tx,
      {
        network: TESTNET,
        // The fake mandate names this agent, so its simulation accepts the request.
        publicKey: onChain ? agent.publicKey : wallet(),
        secretCiphertext: Buffer.alloc(48, 1),
        secretNonce: Buffer.alloc(12, 2),
      },
      adapter,
    );
    const mandate = await mandates.create(
      tx,
      {
        name: 'Payroll',
        network: TESTNET,
        contractAddress: contract,
        asset: 'USDC',
        scale: 7,
        agent: { keyId: key.id },
        principalWallet: principal.publicKey,
      },
      adapter,
    );
    const person = async (label: string): Promise<Person> => {
      const destination = wallet();
      network.facts.set(destination, { exists: true, trustlines: [USDC], memoRequired: false });
      const recipientRef = randomUUID().replace(/-/g, '').repeat(2);
      const recipient = await recipients.create(tx, {
        mandateId: mandate.id,
        label,
        recipientRef,
      });
      await payoutMethods.addWallet(
        tx,
        {
          recipientId: recipient.id,
          destination,
          destinationCheck: { receivable: true },
          verified: false,
          addedBy: 'owner',
        },
        adapter,
      );
      return { recipientId: recipient.id, recipientRef, destination };
    };
    return {
      context,
      mandateId: mandate.id,
      ada: await person('Ada'),
      grace: await person('Grace'),
    };
  });
}

function appFor(context: ProjectContext, on: Database = db) {
  const authenticate = (() => () =>
    Promise.resolve<Caller>({
      kind: 'key',
      ...context,
      tokenId: randomUUID(),
      scopes: ['payouts:read', 'payouts:write'],
    })) as unknown as Authenticate;
  const checks = {
    chain: adapter,
    destinationAsset: () => USDC,
    now: () => CHAIN_NOW,
  };
  const idempotency = { store: databaseIdempotencyStore(on), log: () => undefined };
  const { app } = createV1App({
    routes: [
      ...payoutRoutes({
        service: createPayoutService({ store: databasePayoutStore(on, payoutJobQueue), ...checks }),
        authenticate,
        idempotency,
      }),
      ...payoutBatchRoutes({
        service: createPayoutBatchService({
          store: databasePayoutBatchStore(on, payoutJobQueue),
          ...checks,
        }),
        authenticate,
        idempotency,
      }),
    ],
  });
  const send = async (path: string, body: unknown, key: string) => {
    const response = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      replayed: response.headers.get('idempotent-replayed') === 'true',
      body: (await response.json()) as Record<string, unknown>,
    };
  };
  return {
    batch: (body: unknown, key = `batch-${randomUUID()}`) => send('/v1/payouts/batch', body, key),
    single: (body: unknown, key = `key-${randomUUID()}`) => send('/v1/payouts', body, key),
  };
}

function item(person: Person, units: bigint, over: Record<string, unknown> = {}) {
  return {
    recipientId: person.recipientId,
    amount: { amount: (units * UNIT).toString(), asset: 'USDC', network: TESTNET, scale: 7 },
    taskId: `task-${randomUUID()}`,
    ...over,
  };
}

function batchBody(world: World, items: readonly unknown[]) {
  return { mandateId: world.mandateId, items };
}

function codeOf(body: Record<string, unknown>): string {
  return errorEnvelopeSchema.parse(body).error.code;
}

function detailsOf(body: Record<string, unknown>) {
  return errorEnvelopeSchema.parse(body).error.details;
}

interface PayoutWire {
  readonly id: string;
  readonly taskId: string;
  readonly status: string;
  readonly blockedBy: string | null;
}

function payoutsIn(body: Record<string, unknown>): PayoutWire[] {
  return body['payouts'] as PayoutWire[];
}

async function payoutCount(world: World): Promise<number> {
  const counted = await ownerQuery<{ count: string }>(
    database,
    'select count(*)::text as count from ujira.payouts where project_id = $1',
    [world.context.projectId],
  );
  return Number.parseInt(counted[0]?.count ?? '0', 10);
}

async function batchCount(world: World): Promise<number> {
  const counted = await ownerQuery<{ count: string }>(
    database,
    'select count(*)::text as count from ujira.payout_batches where project_id = $1',
    [world.context.projectId],
  );
  return Number.parseInt(counted[0]?.count ?? '0', 10);
}

// As if the stored answer had lapsed, so only the batch itself is left.
async function forgetAnswer(key: string): Promise<void> {
  await ownerQuery(database, 'delete from ujira.idempotency_keys where idempotency_key = $1', [
    key,
  ]);
}

async function jobsOf(payoutId: string): Promise<string[]> {
  const rows = await queue.jobs();
  return rows
    .filter((row) => (row.payload as { payoutId?: unknown }).payoutId === payoutId)
    .map((row) => row.task);
}

function sentOnChain(): string[] {
  return rpc.calls.filter((call) => call.startsWith('invoke:'));
}

function simulated(): string[] {
  return rpc.calls.filter((call) => call.startsWith('simulate:'));
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  queue = await queueFixture(database);
  db = databaseAsServiceRoles(roleUrls, database, 4);
  second = databaseAsServiceRoles(roleUrls, database, 4);
  rpc = new FakeMandateRpc();
  network = new FakeNetwork();
  adapter = new StellarChainAdapter({
    gateway: rpc,
    chain: network,
    factory: FACTORY,
    asset: { code: 'USDC', issuer: ISSUER, contract: ASSET },
  });
  a = await worldFor('Alpha', MANDATE, true);
  b = await worldFor('Bravo', FACTORY, false);
});

beforeEach(() => {
  rpc.balance = 500n * UNIT;
  rpc.allow.clear();
  rpc.allowRecipient(a.ada.recipientRef, a.ada.destination);
  rpc.allowRecipient(a.grace.recipientRef, a.grace.destination);
  rpc.calls.length = 0;
});

afterAll(async () => {
  await db.close();
  await second.close();
  await queue.close();
  await database.drop();
});

describe('POST /v1/payouts/batch', () => {
  it('writes every payout queued, in item order, each with its own job, and sends nothing', async () => {
    const items = [item(a.ada, 5n), item(a.grace, 6n), item(a.ada, 7n, { metadata: { run: '1' } })];
    const answer = await appFor(a.context).batch(batchBody(a, items));
    expect(answer.status).toBe(202);
    expect(answer.body['batch']).toMatchObject({
      mandateId: a.mandateId,
      itemCount: 3,
      total: { amount: (18n * UNIT).toString(), asset: 'USDC', network: TESTNET, scale: 7 },
      blocked: 0,
    });
    const written = payoutsIn(answer.body);
    expect(written.map((p) => p.taskId)).toEqual(items.map((entry) => entry.taskId));
    expect(written.map((p) => p.status)).toEqual(['queued', 'queued', 'queued']);
    expect(new Set(written.map((p) => p.id)).size).toBe(3);
    for (const payout of written) expect(await jobsOf(payout.id)).toEqual(['payout.advance']);
    expect(simulated()).toHaveLength(3);
    expect(sentOnChain()).toEqual([]);
  });

  it('replays the same payouts for the same key and body, and pays nothing twice', async () => {
    const app = appFor(a.context);
    const body = batchBody(a, [item(a.ada, 5n), item(a.grace, 5n)]);
    const first = await app.batch(body, 'batch-replay-1');
    const before = await payoutCount(a);
    rpc.calls.length = 0;
    const again = await app.batch(body, 'batch-replay-1');
    expect(again.status).toBe(202);
    expect(again.replayed).toBe(true);
    expect(again.body).toEqual(first.body);
    expect(await payoutCount(a)).toBe(before);
    expect(rpc.calls).toEqual([]);
    for (const payout of payoutsIn(first.body)) {
      expect(await jobsOf(payout.id)).toEqual(['payout.advance']);
    }
  });

  it('answers the same payouts from the batch itself once the stored answer is gone', async () => {
    const app = appFor(a.context);
    const body = batchBody(a, [item(a.ada, 5n), item(a.grace, 5n)]);
    const first = await app.batch(body, 'batch-replay-2');
    await forgetAnswer('batch-replay-2');
    const before = await payoutCount(a);
    rpc.calls.length = 0;
    const again = await app.batch(body, 'batch-replay-2');
    expect(again.status).toBe(202);
    expect(again.replayed).toBe(false);
    expect(payoutsIn(again.body).map((p) => p.id)).toEqual(payoutsIn(first.body).map((p) => p.id));
    expect((again.body['batch'] as { id: string }).id).toBe(
      (first.body['batch'] as { id: string }).id,
    );
    expect(await payoutCount(a)).toBe(before);
    expect(rpc.calls).toEqual([]);
  });

  it('refuses the same key with another batch, whether the stored answer is there or not', async () => {
    const app = appFor(a.context);
    await app.batch(batchBody(a, [item(a.ada, 5n)]), 'batch-reused');
    const other = await app.batch(batchBody(a, [item(a.ada, 6n)]), 'batch-reused');
    expect(other.status).toBe(422);
    expect(codeOf(other.body)).toBe('IDEMPOTENCY_KEY_REUSED');
    await forgetAnswer('batch-reused');
    const before = await payoutCount(a);
    const without = await app.batch(batchBody(a, [item(a.ada, 6n)]), 'batch-reused');
    expect(without.status).toBe(422);
    expect(codeOf(without.body)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await payoutCount(a)).toBe(before);
  });

  it('answers 10 identical batches at once, on two instances, with one batch and one job per payout', async () => {
    const body = batchBody(a, [item(a.ada, 1n), item(a.grace, 1n), item(a.ada, 1n)]);
    const before = await payoutCount(a);
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        appFor(a.context, i % 2 === 0 ? db : second).batch(body, 'batch-burst'),
      ),
    );
    const accepted = answers.filter((x) => x.status === 202);
    const busy = answers.filter((x) => x.status === 409);
    expect(accepted.length + busy.length).toBe(10);
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    for (const x of busy) expect(codeOf(x.body)).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(new Set(accepted.map((x) => (x.body['batch'] as { id: string }).id)).size).toBe(1);
    expect(await payoutCount(a)).toBe(before + 3);
    for (const payout of payoutsIn(accepted[0]?.body ?? {})) {
      expect(await jobsOf(payout.id)).toEqual(['payout.advance']);
    }
  });

  it('refuses a batch with any invalid item, naming each, and writes and asks nothing', async () => {
    const before = await payoutCount(a);
    const batchesBefore = await batchCount(a);
    const repeated = `task-${randomUUID()}`;
    const answer = await appFor(a.context).batch(
      batchBody(a, [
        item(a.ada, 5n, { taskId: repeated }),
        item(a.ada, 5n, { recipientId: randomUUID() }),
        item(a.grace, 5n),
        item(a.grace, 5n, {
          amount: { amount: '5', asset: 'USDC', network: TESTNET, scale: 6 },
        }),
        item(a.grace, 5n, { taskId: repeated }),
      ]),
    );
    expect(answer.status).toBe(400);
    expect(codeOf(answer.body)).toBe('INVALID_REQUEST');
    expect(detailsOf(answer.body)).toEqual([
      { path: 'body.items.1.recipientId', issue: 'not_found' },
      { path: 'body.items.3.amount.scale', issue: 'mismatch' },
      { path: 'body.items.4.taskId', issue: 'duplicate' },
    ]);
    expect(await payoutCount(a)).toBe(before);
    expect(await batchCount(a)).toBe(batchesBefore);
    expect(rpc.calls).toEqual([]);
  });

  it('refuses a batch whose task already has a payout, naming the item, and writes nothing', async () => {
    const app = appFor(a.context);
    const taken = item(a.ada, 5n);
    expect((await app.single({ mandateId: a.mandateId, ...taken })).status).toBe(202);
    const before = await payoutCount(a);
    rpc.calls.length = 0;
    const answer = await app.batch(batchBody(a, [item(a.grace, 5n), taken]));
    expect(answer.status).toBe(409);
    expect(codeOf(answer.body)).toBe('TASK_ID_REUSED');
    expect(detailsOf(answer.body)).toEqual([{ path: 'body.items.1.taskId', issue: 'reused' }]);
    expect(await payoutCount(a)).toBe(before);
    expect(rpc.calls).toEqual([]);
  });

  it('writes the items past what the mandate has left as blocked, with receipts queued', async () => {
    rpc.balance = 12n * UNIT;
    const answer = await appFor(a.context).batch(
      batchBody(a, [item(a.ada, 5n), item(a.grace, 5n), item(a.ada, 5n)]),
    );
    expect(answer.status).toBe(202);
    const written = payoutsIn(answer.body);
    expect(written.map((p) => [p.status, p.blockedBy])).toEqual([
      ['queued', null],
      ['queued', null],
      ['blocked', 'INSUFFICIENT_FUNDS'],
    ]);
    expect((answer.body['batch'] as { blocked: number }).blocked).toBe(1);
    expect(await jobsOf(written[2]?.id ?? '')).toEqual(['receipt.issue']);
    expect(sentOnChain()).toEqual([]);
  });

  it('takes the most items a batch may hold, and refuses one more or none', async () => {
    const app = appFor(a.context);
    const full = Array.from({ length: 100 }, (_, i) => item(i % 2 === 0 ? a.ada : a.grace, 1n));
    const answer = await app.batch(batchBody(a, full));
    expect(answer.status).toBe(202);
    expect(payoutsIn(answer.body)).toHaveLength(100);
    const over = await app.batch(batchBody(a, [...full, item(a.ada, 1n)]));
    expect(over.status).toBe(400);
    expect(detailsOf(over.body)).toEqual([{ path: 'body.items', issue: 'too_big' }]);
    const none = await app.batch(batchBody(a, []));
    expect(none.status).toBe(400);
    expect(detailsOf(none.body)).toEqual([{ path: 'body.items', issue: 'too_small' }]);
  });

  it("finds another tenant's mandate as not found and writes nothing for either", async () => {
    const beforeA = await payoutCount(a);
    const beforeB = await payoutCount(b);
    const answer = await appFor(b.context).batch(batchBody(a, [item(a.ada, 5n)]));
    expect(answer.status).toBe(404);
    expect(codeOf(answer.body)).toBe('NOT_FOUND');
    // B's own mandate with A's recipient names that item as not found.
    const mixed = await appFor(b.context).batch(batchBody(b, [item(b.ada, 1n), item(a.ada, 1n)]));
    expect(mixed.status).toBe(400);
    expect(detailsOf(mixed.body)).toEqual([
      { path: 'body.items.1.recipientId', issue: 'not_found' },
    ]);
    expect(await payoutCount(a)).toBe(beforeA);
    expect(await payoutCount(b)).toBe(beforeB);
  });

  it("keeps one tenant's batch key apart from another's", async () => {
    const shared = 'shared-batch-key';
    const first = await appFor(a.context).batch(batchBody(a, [item(a.ada, 1n)]), shared);
    const other = await appFor(b.context).batch(batchBody(b, [item(b.ada, 1n)]), shared);
    expect(first.status).toBe(202);
    // B's mandate is not one the fake chain knows, so its payout's status is
    // whatever an unanswered or refusing chain leaves, but it is B's own.
    expect(other.status).toBe(202);
    expect(other.replayed).toBe(false);
    expect((other.body['batch'] as { id: string }).id).not.toBe(
      (first.body['batch'] as { id: string }).id,
    );
    expect((payoutsIn(other.body)[0] as { projectId?: string } | undefined)?.projectId).toBe(
      b.context.projectId,
    );
  });
});
