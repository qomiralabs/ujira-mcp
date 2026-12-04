// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Erasure end to end on a real database: the /v1 route a principal calls, the
// receipts that must still verify afterwards, and a restore rehearsal. The
// rehearsal copies the database before the erasure, the way a backup holds
// it, erases in the live one, then brings the copy back in line by replaying
// the erasure from the log line it wrote, as the runbook says to after a
// restore.

import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import type { Authenticate } from '../src/api/authenticate.js';
import { recipientErasureRoutes } from '../src/api/routes/recipient-erasure.js';
import { callOptions, type ChainAdapter } from '../src/chain/adapter.js';
import {
  entryPoints,
  erasedLabel,
  payoutLegs,
  payouts,
  receipts,
  recipientPii,
  unwiredJobQueue,
  type Database,
  type ProjectContext,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  newPayout,
  ownerQuery,
  payoutWorld,
  testAccount,
  type PayoutWorld,
  type TestDatabase,
} from '../src/db/testing/index.js';
import {
  createRecipientErasureService,
  ledgerLine,
  parseReplayLines,
} from '../src/identity/erasure.js';
import { jsonLog } from '../src/log.js';
import { documentSha256 } from '../src/receipts/document.js';
import { receiptFromDetail, type ReceiptView } from '../src/receipts/model.js';
import { verifyReceipt } from '../src/receipts/verify.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

interface Tenant {
  readonly context: ProjectContext;
  readonly world: PayoutWorld;
  // The sealed label, as hex.
  readonly label: string;
  readonly email: Buffer;
  readonly payoutId: string;
}

let database: TestDatabase;
let backup: TestDatabase;
let db: Database;
let a: Tenant;
let b: Tenant;
// What the sink wrote while the live database erased, as the host keeps it.
const written: string[] = [];

async function tenant(name: string): Promise<Tenant> {
  const created = await db.unscoped(async (tx) =>
    entryPoints.createPrincipal(tx, { name, projectName: 'Main', ownerWallet: testAccount() }),
  );
  const context = { principalId: created.principalId, projectId: created.projectId };
  const world = await payoutWorld(db, context);
  const email = Buffer.alloc(64, name.charCodeAt(0));
  // The label is sealed, so what is stored is its ciphertext, as hex.
  const [stored] = await ownerQuery<{ ciphertext: string }>(
    database,
    `select encode(label_ciphertext, 'hex') as ciphertext from ujira.recipients where id = $1`,
    [world.recipientId],
  );
  const label = stored?.ciphertext ?? '';
  if (label === '') throw new Error('the label was not sealed');
  await db.tenant(context).transaction(async (tx) =>
    recipientPii.setEmail(tx, world.recipientId, {
      ciphertext: email,
      nonce: Buffer.alloc(12, 1),
    }),
  );
  const made = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const leg = made.legs[0];
  if (leg === undefined) throw new Error('no leg');
  const paid = txHash();
  await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    const id = made.payout.id;
    await payouts.transition(tx, id, { from: 'queued', to: 'submitting' });
    await payouts.transition(tx, id, {
      from: 'submitting',
      to: 'approved',
      requestTxHash: txHash(),
    });
    await payouts.transition(tx, id, { from: 'approved', to: 'settling' });
    await payoutLegs.transition(tx, leg.id, { from: 'planned', to: 'submitted', txHash: paid });
    await payoutLegs.transition(tx, leg.id, { from: 'submitted', to: 'settled' });
    await payouts.transition(tx, id, { from: 'settling', to: 'paid' });
    await receipts.issue(tx, id, `ujira:tx:v1:stellar:testnet:${paid}:0`);
  });
  return { context, world, label, email, payoutId: made.payout.id };
}

async function receiptOf(on: Database, t: Tenant): Promise<ReceiptView> {
  return on.tenant(t.context).transaction(async (tx) => {
    const page = await receipts.list(tx, { limit: 10 });
    const details = await receipts.details(tx, page.items);
    const detail = details.find((d) => d.receipt.payoutId === t.payoutId);
    if (detail === undefined) throw new Error('no receipt');
    return receiptFromDetail(detail);
  });
}

// The chain as it saw the payout: the mandate paid the leg's wallet exactly.
function chainFor(view: ReceiptView): Pick<ChainAdapter, 'network' | 'transfers'> {
  const leg = view.legs[0];
  if (leg === undefined) throw new Error('no leg');
  return {
    network: 'stellar:testnet',
    transfers: () =>
      Promise.resolve({
        status: 'SUCCESS',
        ledger: 1,
        calls: [{ contract: view.mandate.contractId, fn: 'execute' }],
        transfers: [
          { from: view.mandate.contractId, to: leg.destination, amount: leg.amount.amount },
        ],
      }),
  };
}

async function everyRow(on: TestDatabase): Promise<string> {
  const tables = await ownerQuery<{ name: string }>(
    on,
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('ujira', 'ops', 'demo', 'graphile_worker', 'ujira_jobs')
        and c.relkind in ('r', 'p')`,
  );
  const parts: string[] = [];
  for (const { name } of tables) {
    const rows = await ownerQuery<{ row: string }>(on, `select t::text as row from ${name} t`);
    parts.push(...rows.map((r) => r.row));
  }
  return parts.join('\n');
}

// A database on the same server, reached through the admin login.
function onServer(name: string): TestDatabase {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { name, url: url.toString(), drop: () => Promise.resolve() };
}

let before: ReceiptView;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  a = await tenant('Alpha');
  b = await tenant('Bravo');
  before = await receiptOf(db, a);

  // The backup: a copy of the database as it stood before the erasure. A copy
  // needs every connection to its source closed first.
  await db.close();
  const admin = onServer(new URL(adminUrl).pathname.slice(1));
  const name = `${database.name}_bk`;
  await ownerQuery(admin, `drop database if exists "${name}" with (force)`);
  await ownerQuery(admin, `create database "${name}" template "${database.name}"`);
  backup = {
    ...onServer(name),
    drop: async () => {
      await ownerQuery(admin, `drop database if exists "${name}" with (force)`);
    },
  };
  db = databaseAsServiceRoles(roleUrls, database);
});

afterAll(async () => {
  await db.close();
  await backup.drop();
  await database.drop();
});

describe('POST /v1/recipients/{id}/erase on a real database', () => {
  function appFor(t: Tenant) {
    const service = createRecipientErasureService({
      db,
      log: jsonLog({ write: (json) => written.push(json), service: 'test' }),
    });
    const caller = { kind: 'key', ...t.context, tokenId: randomUUID(), scopes: [] };
    const authenticate = (() => () => Promise.resolve(caller)) as unknown as Authenticate;
    const { app } = createV1App({ routes: recipientErasureRoutes({ service, authenticate }) });
    return async (recipientId: string) => {
      const response = await app.request(`/v1/recipients/${recipientId}/erase`, {
        method: 'POST',
      });
      const body: unknown = await response.json();
      return { status: response.status, body };
    };
  }

  it('reads another tenant recipient as not found and leaves it whole', async () => {
    const answer = await appFor(a)(b.world.recipientId);
    expect(answer.status).toBe(404);
    expect(await everyRow(database)).toContain(b.label);
  });

  it('erases the caller recipient, and the receipt still verifies against the chain', async () => {
    const answer = await appFor(a)(a.world.recipientId);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      erasure: { recipientId: a.world.recipientId, requestedBy: 'principal', alreadyErased: false },
    });
    const after = await receiptOf(db, a);
    expect(after.recipient.label).toBe(erasedLabel(a.world.recipientId));
    // The signed document leaves the label out, so its hash does not move.
    expect(documentSha256(after)).toBe(documentSha256(before));
    const chain = chainFor(before);
    expect(await verifyReceipt(before, chain, callOptions('before'))).toMatchObject({
      matched: true,
    });
    expect(await verifyReceipt(after, chain, callOptions('after'))).toMatchObject({
      matched: true,
    });
  });

  it('leaves nothing of the person in the live database, and the other tenant whole', async () => {
    const all = await everyRow(database);
    expect(all).not.toContain(a.label);
    expect(all).not.toContain(a.email.toString('hex'));
    expect(all).toContain(b.label);
    expect(all).toContain(b.email.toString('hex'));
    expect((await receiptOf(db, b)).recipient.label).toBe('Ada');
  });

  it('answers with the first erasure when asked again', async () => {
    const answer = await appFor(a)(a.world.recipientId);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ erasure: { alreadyErased: true } });
  });
});

describe('a restore from before the erasure', () => {
  let restored: Database;

  beforeAll(() => {
    restored = databaseAsServiceRoles(roleUrls, backup);
  });

  afterAll(async () => {
    await restored.close();
  });

  it('brings the data back, which is why the erasure has to be applied again', async () => {
    expect(await everyRow(backup)).toContain(a.label);
  });

  it('is brought back in line by replaying the erasure log line, once', async () => {
    const input = parseReplayLines(written.join('\n'));
    expect(input.records).toEqual([{ ...a.context, recipientId: a.world.recipientId }]);
    const service = createRecipientErasureService({ db: restored });
    expect(await service.replay(input.records, 'restore-1')).toEqual({
      applied: 1,
      alreadyErased: 0,
      absent: 0,
    });
    const all = await everyRow(backup);
    expect(all).not.toContain(a.label);
    expect(all).not.toContain(a.email.toString('hex'));
    // The other tenant comes back exactly as the backup held it.
    expect(all).toContain(b.label);
    expect(all).toContain(b.email.toString('hex'));
    const ledger = await ownerQuery<{ requested_by: string }>(
      backup,
      'select requested_by from ujira.recipient_erasures where recipient_id = $1',
      [a.world.recipientId],
    );
    expect(ledger).toEqual([{ requested_by: 'restore' }]);
    expect(await service.replay(input.records, 'restore-2')).toEqual({
      applied: 0,
      alreadyErased: 1,
      absent: 0,
    });
  });

  it('keeps the restored receipt verifiable, with the same document', async () => {
    const after = await receiptOf(restored, a);
    expect(after.recipient.label).toBe(erasedLabel(a.world.recipientId));
    expect(documentSha256(after)).toBe(documentSha256(before));
    expect(await verifyReceipt(after, chainFor(before), callOptions('restored'))).toMatchObject({
      matched: true,
    });
  });

  it('reads the same records from a ledger export of the live database', async () => {
    const live = createRecipientErasureService({ db });
    const exported = (await live.ledger(undefined, 100)).map(ledgerLine).join('\n');
    expect(parseReplayLines(exported).records).toEqual([
      { ...a.context, recipientId: a.world.recipientId },
    ]);
  });
});
