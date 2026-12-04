// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Self verification on the real database as the app role, end to end: a
// session started for a recipient, a signed result posted to the webhook
// route, and the recipient listed as verified to its own project and to no
// one else. A replay writes nothing, a forged delivery nothing, one person
// verified as a second recipient of the same principal in another project is
// rejected, and each decision lands in the principal's audit log with no
// personal value in it.

import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { recipientRoutes } from '../src/api/routes/recipients.js';
import { SELF_WEBHOOK_PATH, selfWebhookRoutes } from '../src/api/routes/self-webhook.js';
import type { ChainAdapter } from '../src/chain/adapter.js';
import {
  audit,
  entryPoints,
  identityProviderEvents,
  mandates,
  projects,
  recipientIdentities,
  recipients,
  type Database,
  type ProjectContext,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  testAccount,
  testAccounts,
  testContract,
  testHex32,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { createSelfSessions } from '../src/identity/self/sessions.js';
import { hmacSelfWebhookVerifier } from '../src/identity/self/signature.js';
import { databaseSelfStore } from '../src/identity/self/store.js';
import { createSelfWebhook } from '../src/identity/self/webhook.js';
import { createSealer } from '../src/keys/sealer.js';
import { createRecipientService } from '../src/payouts/recipients.js';
import {
  FakeSelfClient,
  FakeSelfProvider,
  RecordingAlerts,
  TEST_SELF_CONFIG,
  type SelfDelivery,
} from './self-helpers.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let db: Database;
const provider = new FakeSelfProvider();
const alerts = new RecordingAlerts();
const lines: string[] = [];
const client = new FakeSelfClient();
const nullifierKey = randomBytes(32);

let a: ProjectContext;
let aOther: ProjectContext;
let b: ProjectContext;

async function newPrincipal(name: string): Promise<ProjectContext> {
  const created = await db.unscoped((tx) =>
    entryPoints.createPrincipal(tx, { name, projectName: 'Main', ownerWallet: testAccount() }),
  );
  return { principalId: created.principalId, projectId: created.projectId };
}

async function recipientIn(context: ProjectContext): Promise<string> {
  return db.tenant(context).transaction(async (tx) => {
    const mandate = await mandates.create(
      tx,
      {
        name: 'Payroll',
        network: 'stellar:testnet',
        contractAddress: testContract(),
        asset: 'USDC',
        scale: 7,
        agent: { address: testAccount() },
        principalWallet: testAccount(),
      },
      testAccounts,
    );
    const recipient = await recipients.create(tx, {
      mandateId: mandate.id,
      label: `Ada ${randomUUID().slice(0, 8)}`,
      recipientRef: testHex32(),
    });
    return recipient.id;
  });
}

// What the webhook and the recipient list need, exactly as the server wires
// them, behind one app.
function appFor(context: ProjectContext) {
  const webhook = createSelfWebhook({
    store: databaseSelfStore(db),
    verifier: hmacSelfWebhookVerifier([provider.secret], 300),
    alerts,
    config: TEST_SELF_CONFIG,
    nullifierKey,
    log: (line) => lines.push(line),
  });
  // Listing never asks the chain anything.
  const service = createRecipientService({
    db,
    chain: {} as ChainAdapter,
    sealer: createSealer(randomBytes(32).toString('base64')),
    destinationAsset: () => 'USDC',
  });
  return createV1App({
    routes: [
      ...selfWebhookRoutes({ webhook }),
      ...recipientRoutes({
        service,
        authenticate: () => Promise.resolve(context),
        selfVerification: true,
      }),
    ],
  }).app;
}

async function post(delivery: SelfDelivery): Promise<{ status: number; body: unknown }> {
  const response = await appFor(a).request(SELF_WEBHOOK_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...delivery.headers } as Record<string, string>,
    body: delivery.rawBody,
  });
  return { status: response.status, body: await response.json() };
}

// A delivery signed now, since the route checks the signed time against the clock.
function deliver(fields: Parameters<FakeSelfProvider['deliver']>[0]): SelfDelivery {
  const now = Math.floor(Date.now() / 1000);
  return provider.deliver({ completedAt: now, ...fields }, now);
}

async function identityOf(context: ProjectContext, recipientId: string): Promise<unknown> {
  const response = await appFor(context).request('/v1/recipients');
  const body = (await response.json()) as { items: { id: string; identity: unknown }[] };
  return body.items.find((item) => item.id === recipientId)?.identity;
}

async function start(context: ProjectContext, recipientId: string): Promise<string> {
  const sessions = createSelfSessions({
    store: databaseSelfStore(db),
    client,
    alerts,
    config: TEST_SELF_CONFIG,
  });
  const started = await sessions.start(
    context,
    { recipientId, returnUrl: 'https://app.example/back' },
    'trace-start',
  );
  return started.identityId;
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  a = await newPrincipal('alpha');
  aOther = {
    principalId: a.principalId,
    projectId: await db.tenant(a).transaction((tx) => projects.create(tx, { name: 'Two' })),
  };
  b = await newPrincipal('bravo');
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

describe('Self verification on the database', () => {
  it('marks the recipient verified, shows it to its own project, and to no one else', async () => {
    const recipientId = await recipientIn(a);
    expect(await identityOf(a, recipientId)).toMatchObject({ status: 'none' });
    const identityId = await start(a, recipientId);
    expect(await identityOf(a, recipientId)).toMatchObject({ status: 'pending' });

    const answer = await post(deliver({ externalUuid: identityId, status: 'valid' }));
    expect(answer).toEqual({ status: 200, body: { result: 'applied' } });
    expect(await identityOf(a, recipientId)).toMatchObject({
      provider: 'self',
      status: 'verified',
      reason: null,
    });
    // Another project of the same principal, and another principal, see no such recipient.
    expect(await identityOf(aOther, recipientId)).toBeUndefined();
    expect(await identityOf(b, recipientId)).toBeUndefined();
    expect(
      await db.tenant(b).transaction((tx) => recipientIdentities.get(tx, identityId)),
    ).toBeUndefined();

    // One audit entry for the decision, naming the recipient and the outcome only.
    const entries = await db.principal(a).transaction((tx) => audit.list(tx, { limit: 100 }));
    const completed = entries.items.filter((e) => e.action === 'identity.verification_completed');
    expect(completed.map((e) => e.metadata)).toEqual([
      { target_type: 'recipient', target_id: recipientId, new_value: 'verified' },
    ]);
  });

  it('applies a replay once, and a forged delivery not at all', async () => {
    const recipientId = await recipientIn(a);
    const identityId = await start(a, recipientId);
    const delivery = deliver({ externalUuid: identityId, status: 'invalid' });
    expect((await post(delivery)).body).toEqual({ result: 'applied' });
    expect((await post(delivery)).body).toEqual({ result: 'duplicate' });
    expect(
      await db.tenant(a).transaction((tx) => identityProviderEvents.forIdentity(tx, identityId)),
    ).toHaveLength(1);
    expect(await identityOf(a, recipientId)).toMatchObject({
      status: 'rejected',
      reason: 'invalid',
    });

    const other = await recipientIn(a);
    const otherIdentity = await start(a, other);
    const body = provider.body({ externalUuid: otherIdentity, status: 'valid' });
    const forged = provider.sign(body, Math.floor(Date.now() / 1000), {
      secret: randomBytes(32),
    });
    const refused = await post(forged);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: 'WEBHOOK_SIGNATURE_INVALID' } });
    expect(await identityOf(a, other)).toMatchObject({ status: 'pending' });
  });

  it('rejects one person verified as a second recipient in another project of the principal', async () => {
    const first = await recipientIn(a);
    const second = await recipientIn(aOther);
    const nullifier = `person-${randomUUID()}`;
    await post(deliver({ externalUuid: await start(a, first), status: 'valid', nullifier }));
    await post(deliver({ externalUuid: await start(aOther, second), status: 'valid', nullifier }));
    expect(await identityOf(a, first)).toMatchObject({ status: 'verified' });
    expect(await identityOf(aOther, second)).toMatchObject({
      status: 'rejected',
      reason: 'duplicate_person',
    });
    expect(alerts.duplicates).toContainEqual({
      tenant: aOther,
      recipientId: second,
      existingRecipientId: first,
    });
    // The same person is no duplicate for another principal.
    const theirs = await recipientIn(b);
    await post(deliver({ externalUuid: await start(b, theirs), status: 'valid', nullifier }));
    expect(await identityOf(b, theirs)).toMatchObject({ status: 'verified' });
  });

  it('keeps nothing personal: no nullifier, proof or context in a row, a delivery or a log line', async () => {
    const recipientId = await recipientIn(a);
    const nullifier = `secret-person-${randomUUID()}`;
    const identityId = await start(a, recipientId);
    await post(deliver({ externalUuid: identityId, status: 'valid', nullifier }));
    const stored = await db.tenant(a).transaction(async (tx) => ({
      row: await recipientIdentities.get(tx, identityId),
      events: await identityProviderEvents.forIdentity(tx, identityId),
    }));
    const text = JSON.stringify([stored, lines]);
    for (const marker of [nullifier, 'PROOF-MARKER', 'CONTEXT-MARKER']) {
      expect(text).not.toContain(marker);
    }
    expect(stored.row?.nullifierHmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores a result for a row that does not exist, and writes nothing', async () => {
    const answer = await post(deliver({ externalUuid: randomUUID(), status: 'valid' }));
    expect(answer).toEqual({ status: 200, body: { result: 'ignored' } });
  });
});
