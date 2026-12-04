// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Webhooks end to end on a real database and the real job queue: a payout's
// status change writes its event and fans it out to the endpoint, the sweep
// queues one delivery job, each attempt is recorded, a failure goes back to
// the queue with its backoff, the limit ends in a dead letter, and a replay
// sends the same event id again. The receiver is a recording stand in; the
// HTTP side is src/webhooks/sender.test.ts.

import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import {
  loadDatabaseConfig,
  outbox,
  payouts,
  signingRequests,
  startJobRunner,
  unwiredJobQueue,
  webhookDeliveries,
  webhookDispatches,
  webhookDispatchTargets,
  webhookEndpoints,
  type Database,
  type ProjectContext,
  type QueuedJob,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  newPayout,
  ownerQuery,
  payoutWorld,
  queueFixture,
  roleUrl,
  testAccount,
  TESTNET,
  type PayoutWorld,
  type QueueFixture,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { createSealer } from '../src/keys/sealer.js';
import { webhookDeliveryHandler } from '../src/webhooks/delivery.js';
import { WebhookDispatchSweep } from '../src/webhooks/dispatch-sweep.js';
import {
  postgresDeliveryStore,
  postgresDispatchPorts,
  postgresWebhookStore,
} from '../src/webhooks/postgres-store.js';
import type { DeliveryRequest, SendResult, WebhookSender } from '../src/webhooks/sender.js';
import {
  createWebhookService,
  WebhookServiceError,
  type WebhookCaller,
  type WebhookService,
} from '../src/webhooks/service.js';
import { verifyWebhookSignature } from '../src/webhooks/signing.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');
const WAIT = { timeout: 30_000, interval: 100 };

const sealer = createSealer(randomBytes(32).toString('base64'));
const publicHost = () => Promise.resolve([{ address: '93.184.216.34', family: 4 as const }]);

let database: TestDatabase;
let fixture: QueueFixture;
let db: Database;
let service: WebhookService;
let world: PayoutWorld;
let caller: WebhookCaller;
let other: WebhookCaller;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  fixture = await queueFixture(database);
  db = databaseAsServiceRoles(roleUrls, database, 4);
  service = createWebhookService({
    store: postgresWebhookStore(db),
    sealer,
    resolver: publicHost,
    // Every test here adds endpoints to the one project, past the cap a project has.
    maxEndpoints: 1000,
  });
  const tenant = await fixture.tenant('Webhooks');
  world = await payoutWorld(db, tenant);
  caller = { ...tenant, actor: { kind: 'token', id: randomUUID() } };
  other = { ...(await fixture.tenant('Elsewhere')), actor: { kind: 'token', id: randomUUID() } };
});

beforeEach(async () => {
  await fixture.clearJobs();
});

afterAll(async () => {
  await db.close();
  await fixture.close();
  await database.drop();
});

function scriptedSender(answers: SendResult[]) {
  const sent: DeliveryRequest[] = [];
  const sender: WebhookSender = {
    send: (request) => {
      sent.push(request);
      return Promise.resolve(
        answers.shift() ?? { kind: 'answered', status: 200, durationMs: 4, truncated: false },
      );
    },
  };
  return { sent, sender };
}

const down: SendResult = { kind: 'answered', status: 503, durationMs: 20, truncated: false };

async function sweep(): Promise<number> {
  const run = await new WebhookDispatchSweep({
    ports: postgresDispatchPorts(db),
    log: () => undefined,
  }).run(new AbortController().signal);
  return run.queued;
}

// The queue's own row for a dispatch's job, run by hand as the library would.
async function jobFor(dispatchId: string, attempt: number, maxAttempts = 12): Promise<QueuedJob> {
  const row = (await fixture.jobs()).find(
    (job) => (job.payload as { dispatchId?: string } | null)?.dispatchId === dispatchId,
  );
  if (row === undefined) throw new Error('no job was queued for the dispatch');
  expect(row.task).toBe('webhook.deliver');
  return {
    id: row.id,
    task: row.task,
    payload: row.payload,
    attempt,
    maxAttempts,
    signal: new AbortController().signal,
  };
}

async function newEndpoint(eventTypes: ('payout.queued' | 'payout.failed')[] = ['payout.queued']) {
  return service.create(caller, {
    url: `https://hooks.example.com/${randomUUID()}`,
    eventTypes,
  });
}

async function payoutDispatch(endpointId: string): Promise<string> {
  await db
    .tenant(world.context)
    .transaction((tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const page = await service.deliveries(caller, endpointId, { status: 'pending' }, { limit: 10 });
  const [first] = page.items;
  if (first === undefined) throw new Error('the payout wrote no dispatch for the endpoint');
  return first.id;
}

describe('events', () => {
  it('a payout writes its event in the same transaction, with ids and the amount only', async () => {
    const created = await db
      .tenant(world.context)
      .transaction((tx) =>
        payouts.create(tx, newPayout(world, { metadata: { invoice: 'private' } }), unwiredJobQueue),
      );
    await db.withTenant('worker', { ...world.context, scope: 'project' }, (tx) =>
      payouts.transition(tx, created.payout.id, { from: 'queued', to: 'failed' }),
    );
    const rows = await ownerQuery<{ event_type: string; payload: Record<string, unknown> }>(
      database,
      `select event_type, payload from ujira.outbox_events
        where payload->>'payoutId' = $1 order by seq`,
      [created.payout.id],
    );
    expect(rows.map((row) => row.event_type)).toEqual(['payout.queued', 'payout.failed']);
    expect(rows[1]?.payload).toMatchObject({
      payoutId: created.payout.id,
      mandateId: world.mandateId,
      status: 'failed',
      previousStatus: 'queued',
      amount: { amount: '25000000', asset: 'USDC', scale: 7, network: 'stellar:testnet' },
    });
    expect(JSON.stringify(rows)).not.toContain('private');
    expect(JSON.stringify(rows)).not.toContain(created.payout.taskId);
  });

  it('a mandate written into the project writes mandate.created', async () => {
    const rows = await ownerQuery<{ count: string }>(
      database,
      `select count(*)::text as count from ujira.outbox_events
        where event_type = 'mandate.created' and payload->>'mandateId' = $1`,
      [world.mandateId],
    );
    expect(rows).toEqual([{ count: '1' }]);
  });

  it('an owner action on a mandate writes its event once the chain took it, and only then', async () => {
    const asIs = { parseAccount: (raw: string) => raw };
    const request = await db.tenant(world.context).transaction((tx) =>
      signingRequests.create(
        tx,
        {
          mandateId: world.mandateId,
          action: 'pause',
          network: TESTNET,
          signer: testAccount(),
          envelope: 'AAAAAgAAAAB=',
          summary: 'Pause the mandate',
          expiresAt: new Date(Date.now() + 600_000),
        },
        asIs,
      ),
    );
    const count = async () =>
      ownerQuery<{ count: string }>(
        database,
        `select count(*)::text as count from ujira.outbox_events
          where event_type = 'mandate.paused' and payload->>'mandateId' = $1`,
        [world.mandateId],
      );
    expect(await count()).toEqual([{ count: '0' }]);
    await db
      .tenant(world.context)
      .transaction((tx) => signingRequests.markSubmitted(tx, request.id, 'ab'.repeat(32)));
    expect(await count()).toEqual([{ count: '1' }]);
  });

  it('fans out only to enabled endpoints that take the type', async () => {
    const taking = await newEndpoint(['payout.queued']);
    const failedOnly = await newEndpoint(['payout.failed']);
    const disabled = await newEndpoint(['payout.queued']);
    await service.update(caller, disabled.endpoint.id, { status: 'disabled' });
    await payoutDispatch(taking.endpoint.id);
    expect(
      (await service.deliveries(caller, failedOnly.endpoint.id, {}, { limit: 10 })).items,
    ).toEqual([]);
    expect(
      (await service.deliveries(caller, disabled.endpoint.id, {}, { limit: 10 })).items,
    ).toEqual([]);
  });
});

describe('deliveries', () => {
  it('a delivery is retried until a 2xx, one row per attempt, and replay sends the same event id', async () => {
    const { endpoint, secret } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    expect(await sweep()).toBeGreaterThanOrEqual(1);
    // A second sweep finds nothing new to queue: the dispatch is queued once.
    const before = (await fixture.jobs()).length;
    await sweep();
    expect((await fixture.jobs()).length).toBe(before);

    const { sent, sender } = scriptedSender([down, down]);
    const run = webhookDeliveryHandler({
      store: postgresDeliveryStore(db),
      sealer,
      sender,
      log: () => undefined,
    });
    await expect(run(await jobFor(dispatchId, 1))).rejects.toMatchObject({ code: 'HTTP_ERROR' });
    await expect(run(await jobFor(dispatchId, 2))).rejects.toMatchObject({ code: 'HTTP_ERROR' });
    await run(await jobFor(dispatchId, 3));

    const found = await service.delivery(caller, endpoint.id, dispatchId);
    expect(found.delivery).toMatchObject({ status: 'succeeded', attempts: 3 });
    expect(found.attempts.map((a) => [a.attempt, a.status, a.responseStatus])).toEqual([
      [1, 'failed', 503],
      [2, 'failed', 503],
      [3, 'succeeded', 200],
    ]);
    const eventIds = new Set(sent.map((r) => r.headers['ujira-event-id']));
    expect(eventIds).toEqual(new Set([found.delivery.eventId]));
    const last = sent.at(-1);
    expect(
      verifyWebhookSignature({
        header: last?.headers['ujira-signature'] ?? '',
        body: last?.body ?? '',
        secret,
      }).ok,
    ).toBe(true);

    const replayed = await service.replay(caller, endpoint.id, dispatchId);
    expect(replayed).toMatchObject({ status: 'pending', eventId: found.delivery.eventId });
    await sweep();
    await run(await jobFor(dispatchId, 1));
    expect(sent.at(-1)?.headers['ujira-event-id']).toBe(found.delivery.eventId);
    expect(sent.at(-1)?.headers['ujira-delivery-attempt']).toBe('4');
    expect(sent.at(-1)?.body).toBe(sent[0]?.body);
  });

  it('stops at the limit with a dead letter', async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    await sweep();
    const run = webhookDeliveryHandler({
      store: postgresDeliveryStore(db),
      sealer,
      sender: scriptedSender([down, down]).sender,
      log: () => undefined,
    });
    await expect(run(await jobFor(dispatchId, 1, 2))).rejects.toThrow();
    await run(await jobFor(dispatchId, 2, 2));
    const found = await service.delivery(caller, endpoint.id, dispatchId);
    expect(found.delivery.status).toBe('dead_letter');
    expect(found.attempts.map((a) => a.status)).toEqual(['failed', 'dead_letter']);
  });

  it('a failed attempt goes back to the real queue with a later run time', async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    await sweep();
    const config = loadDatabaseConfig({
      UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
      UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
      UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', database.name),
      UJIRA_DB_MIGRATOR_URL: database.url,
      UJIRA_DB_TLS: 'off',
      UJIRA_DB_POOL_SIZE: '2',
    });
    const running = await startJobRunner(config, {
      tasks: {
        'webhook.deliver': webhookDeliveryHandler({
          store: postgresDeliveryStore(db),
          sealer,
          // Every answer fails, whichever waiting dispatch the runner takes first.
          sender: { send: () => Promise.resolve(down) },
          log: () => undefined,
        }),
      },
      concurrency: 1,
      log: () => undefined,
      pollIntervalMs: 200,
    });
    try {
      await vi.waitFor(async () => {
        const job = (await fixture.jobs()).find(
          (row) => (row.payload as { dispatchId?: string } | null)?.dispatchId === dispatchId,
        );
        expect(job).toMatchObject({ attempts: 1, maxAttempts: 12 });
        expect(job?.lastError).toContain('HTTP_ERROR');
        expect(job?.queue).toBe(`webhook:${endpoint.id}`);
      }, WAIT);
    } finally {
      await running.stop();
    }
    const run = await ownerQuery<{ later: boolean }>(
      database,
      `select run_at > now() as later from graphile_worker._private_jobs
        where payload->>'dispatchId' = $1`,
      [dispatchId],
    );
    expect(run).toEqual([{ later: true }]);
  });

  it('a deleted endpoint calls off what it had waiting', async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    await service.remove(caller, endpoint.id);
    const rows = await ownerQuery<{ status: string }>(
      database,
      'select status from ujira.webhook_dispatches where id = $1',
      [dispatchId],
    );
    expect(rows).toEqual([{ status: 'cancelled' }]);
  });

  it('a rotation keeps the old secret signing for a day, alongside the new one', async () => {
    const { endpoint, secret } = await newEndpoint();
    const rotated = await service.rotateSecret(caller, endpoint.id);
    expect(rotated.endpoint.previousSecretExpiresAt).not.toBeNull();
    const dispatchId = await payoutDispatch(endpoint.id);
    await sweep();
    const { sent, sender } = scriptedSender([]);
    await webhookDeliveryHandler({
      store: postgresDeliveryStore(db),
      sealer,
      sender,
      log: () => undefined,
    })(await jobFor(dispatchId, 1));
    const request = sent[0];
    const check = (key: string) =>
      verifyWebhookSignature({
        header: request?.headers['ujira-signature'] ?? '',
        body: request?.body ?? '',
        secret: key,
      }).ok;
    expect(check(secret)).toBe(true);
    expect(check(rotated.secret)).toBe(true);
  });
});

describe('tenant isolation', () => {
  it("another project cannot see, change, replay or test this project's endpoint", async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    const refusal = async (work: Promise<unknown>) => {
      try {
        await work;
        return 'allowed';
      } catch (error) {
        return error instanceof WebhookServiceError ? error.code : 'other';
      }
    };
    expect(await refusal(service.get(other, endpoint.id))).toBe('NOT_FOUND');
    expect(await refusal(service.update(other, endpoint.id, { status: 'disabled' }))).toBe(
      'NOT_FOUND',
    );
    expect(await refusal(service.rotateSecret(other, endpoint.id))).toBe('NOT_FOUND');
    expect(await refusal(service.remove(other, endpoint.id))).toBe('NOT_FOUND');
    expect(await refusal(service.deliveries(other, endpoint.id, {}, { limit: 5 }))).toBe(
      'NOT_FOUND',
    );
    expect(await refusal(service.delivery(other, endpoint.id, dispatchId))).toBe('NOT_FOUND');
    expect(await refusal(service.replay(other, endpoint.id, dispatchId))).toBe('NOT_FOUND');
    expect(await refusal(service.sendTest(other, endpoint.id))).toBe('NOT_FOUND');
    expect((await service.list(other, { limit: 100 })).items).toEqual([]);
    expect((await service.get(caller, endpoint.id)).status).toBe('enabled');
  });

  it("a job naming another tenant's dispatch finds nothing and sends nothing", async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    const { sent, sender } = scriptedSender([]);
    await webhookDeliveryHandler({
      store: postgresDeliveryStore(db),
      sealer,
      sender,
      log: () => undefined,
    })({
      id: '1',
      task: 'webhook.deliver',
      payload: { principalId: other.principalId, projectId: other.projectId, dispatchId },
      attempt: 1,
      maxAttempts: 12,
      signal: new AbortController().signal,
    });
    expect(sent).toEqual([]);
  });

  it('the app cannot read a sealed secret or run the sweep read', async () => {
    const { endpoint } = await newEndpoint();
    const tenant: ProjectContext = { principalId: caller.principalId, projectId: caller.projectId };
    const code = async (work: Promise<unknown>) => {
      try {
        await work;
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(
      await code(
        db.tenant(tenant).transaction((tx) => webhookEndpoints.signingSecrets(tx, endpoint.id)),
      ),
    ).toBe('42501');
    expect(
      await code(db.unscoped((tx) => webhookDispatchTargets.page(tx, { limit: 10 }), 'app')),
    ).toBe('42501');
    const targets = await db.unscoped(
      (tx) => webhookDispatchTargets.page(tx, { limit: 500 }),
      'worker',
    );
    for (const target of targets) {
      expect(Object.keys(target).sort()).toEqual(['principalId', 'projectId']);
    }
  });

  it('records attempts against the event only in its own tenant', async () => {
    const { endpoint } = await newEndpoint();
    const dispatchId = await payoutDispatch(endpoint.id);
    const asOther = { ...other, scope: 'project' as const };
    expect(
      await db.withTenant('worker', asOther, (tx) =>
        webhookDispatches.recordAttempt(tx, dispatchId, {
          status: 'succeeded',
          responseStatus: 200,
          errorCode: null,
          durationMs: 1,
        }),
      ),
    ).toBeUndefined();
    const delivery = await service.delivery(caller, endpoint.id, dispatchId);
    expect(
      await db.withTenant('worker', asOther, (tx) =>
        webhookDeliveries.forEvent(tx, endpoint.id, delivery.delivery.eventId),
      ),
    ).toEqual([]);
    expect(await db.withTenant('worker', asOther, (tx) => outbox.after(tx, 0n, 100))).toEqual([]);
  });
});
