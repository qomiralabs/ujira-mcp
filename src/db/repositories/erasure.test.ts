// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Erasure on a real database, as the service roles. Two tenants hold a
// recipient each with every kind of personal copy the product keeps: an
// email, a wallet a payout paid and one it never used, wallet proofs, signing
// requests, an invite link, a stored answer and the old console's names.
// Erasing A's recipient must leave no copy any query can find, keep A's money
// records exactly as they were, and leave B exactly as it was.

import { createHash, randomUUID } from 'node:crypto';

import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { nonce, sealed, testAccount, testAccounts } from '../testing/accounts.js';
import { insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { newPayout, payoutWorld, TESTNET, type PayoutWorld } from '../testing/payout-fixture.js';
import { consoleMandates, receiptLog } from './console-store.js';
import { embedSessions } from './embed-sessions.js';
import { erasedLabel, erasureLedger, recipientErasures, type ErasureOutcome } from './erasure.js';
import { idempotencyKeys } from './idempotency.js';
import { unwiredJobQueue } from './payout-jobs.js';
import { payoutLegs, payouts } from './payouts.js';
import { receipts } from './receipts.js';
import { recipientIdentities } from './recipient-identities.js';
import { payoutMethods, recipientPii, recipients } from './recipients.js';
import { signingRequestRetention, signingRequests } from './signing-requests.js';
import { walletChallenges } from './wallet-challenges.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

// Everything personal one tenant's recipient holds, and where it lives.
interface Seeded {
  readonly context: ProjectContext;
  readonly world: PayoutWorld;
  // The sealed label and its keyed hash, as hex.
  readonly label: string;
  readonly labelHash: string;
  readonly email: Buffer;
  // Paid by a leg, so it stays with the payout's record.
  readonly paidDestination: string;
  // Never used by a payout, so it goes.
  readonly unusedDestination: string;
  readonly unusedMethodId: string;
  readonly consoleLabel: string;
  readonly consoleAddress: string;
  readonly unsignedRequestId: string;
  readonly signedRequestId: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly payoutId: string;
  readonly identityId: string;
  readonly providerRef: string;
  readonly nullifier: Buffer;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: Seeded;
let b: Seeded;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function seed(name: string): Promise<Seeded> {
  const context = await insertTenant(admin, name);
  const world = await payoutWorld(db, context);
  const consoleLabel = `${name} console ${randomUUID().slice(0, 8)}`;
  const consoleAddress = testAccount();
  const unusedDestination = testAccount();
  const email = sealed(name.charCodeAt(0), 64);
  // The label is sealed, so what is stored is its ciphertext and keyed hash.
  const stored = await admin.query<{ ciphertext: string; hash: string }>(
    `select encode(label_ciphertext, 'hex') as ciphertext, encode(label_hash, 'hex') as hash
       from ujira.recipients where id = $1`,
    [world.recipientId],
  );
  const label = stored.rows[0]?.ciphertext ?? '';
  const labelHash = stored.rows[0]?.hash ?? '';
  if (label === '' || labelHash === '') throw new Error('the label was not sealed');
  const made = await db.tenant(context).transaction(async (tx) => {
    await recipientPii.setEmail(tx, world.recipientId, { ciphertext: email, nonce: nonce(7) });
    const unused = await payoutMethods.addWallet(
      tx,
      {
        recipientId: world.recipientId,
        destination: unusedDestination,
        destinationCheck: { receivable: true },
        verified: false,
        addedBy: 'recipient',
      },
      testAccounts,
    );
    await walletChallenges.create(tx, {
      payoutMethodId: unused.id,
      message: `prove ${unusedDestination}`,
      lifetimeSeconds: 600,
    });
    await walletChallenges.create(tx, {
      payoutMethodId: world.methodId,
      message: `prove ${world.destination}`,
      lifetimeSeconds: 600,
    });
    const request = (summary: string) =>
      signingRequests.create(
        tx,
        {
          mandateId: world.mandateId,
          action: 'allow_recipients',
          network: TESTNET,
          signer: testAccount(),
          envelope: 'AAAAAgAAAAB=',
          summary,
          expiresAt: new Date(Date.now() + 600_000),
        },
        testAccounts,
      );
    const unsigned = await request(`Allow ${unusedDestination} to be paid`);
    // Signed, so it is the record of what the principal allowed, and it names
    // the wallet the payout below pays.
    const signed = await request(`Allow ${world.destination} to be paid, signed`);
    await signingRequests.markSubmitted(tx, signed.id, txHash());
    const session = await embedSessions.create(tx, {
      recipientId: world.recipientId,
      tokenSha256: Buffer.from(txHash(), 'hex'),
      lifetimeSeconds: 1800,
    });
    const key = randomUUID();
    const lease = await idempotencyKeys.reserve(tx, {
      key,
      requestSha256: Buffer.alloc(32, 2),
      leaseSeconds: 60,
    });
    if (lease.kind !== 'started') throw new Error('no lease');
    await idempotencyKeys.complete(tx, {
      key,
      leaseId: lease.leaseId,
      status: 201,
      requestId: 'req-1',
      body: JSON.stringify({
        recipient: {
          id: world.recipientId,
          label,
          address: `${unusedDestination.slice(0, 4)}...${unusedDestination.slice(-4)}`,
          email: `${name.toLowerCase()}@example.org`,
          status: 'active',
        },
        signingRequest: {
          id: unsigned.id,
          xdr: 'AAAAAgAAAAB=',
          summary: `Allow ${unusedDestination} to be paid`,
        },
      }),
    });
    const identity = await recipientIdentities.create(tx, {
      recipientId: world.recipientId,
      provider: 'self',
    });
    await consoleMandates.register(tx, { mandateId: world.mandateId, kind: 'registry' });
    await consoleMandates.setRecipients(tx, world.mandateId, [
      { label: consoleLabel, address: consoleAddress, recipientRef: world.recipientRef },
      { label: 'Someone else', address: testAccount(), recipientRef: 'f'.repeat(64) },
    ]);
    const at = new Date('2026-12-01T10:00:00Z');
    await receiptLog.upsert(tx, world.mandateId, {
      taskId: 'console-task',
      principalWallet: testAccount(),
      agent: testAccount(),
      network: 'testnet',
      recipient: consoleLabel,
      destination: consoleAddress,
      amount: 10_000_000n,
      asset: 'USDC',
      rail: 'stellar.wallet',
      outcome: 'paid',
      txHash: txHash(),
      createdAt: at,
      updatedAt: at,
    });
    return {
      unusedMethodId: unused.id,
      unsignedRequestId: unsigned.id,
      signedRequestId: signed.id,
      sessionId: session.id,
      idempotencyKey: key,
      identityId: identity.id,
    };
  });
  // A verified result, as the provider's webhook leaves it.
  const providerRef = `ref_${name}_${randomUUID().slice(0, 8)}`;
  const nullifier = Buffer.alloc(32, name.charCodeAt(1));
  await admin.query(
    `update ujira.recipient_identities
        set status = 'verified', assurance = 'document_zk', nullifier_hmac = $2,
            expires_at = now() + interval '1 year', provider_ref = $3, provider_status = 'valid',
            flow_ref = 'flow@1', raw_sha256 = $4, last_checked_at = now()
      where id = $1`,
    [made.identityId, nullifier, providerRef, Buffer.alloc(32, 9)],
  );
  // A payout that paid the first wallet, with its receipt.
  const created = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const leg = created.legs[0];
  if (leg === undefined) throw new Error('no leg');
  const paidTx = txHash();
  await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    const id = created.payout.id;
    await payouts.transition(tx, id, { from: 'queued', to: 'submitting' });
    await payouts.transition(tx, id, {
      from: 'submitting',
      to: 'approved',
      requestTxHash: txHash(),
    });
    await payouts.transition(tx, id, { from: 'approved', to: 'settling' });
    await payoutLegs.transition(tx, leg.id, { from: 'planned', to: 'submitted', txHash: paidTx });
    await payoutLegs.transition(tx, leg.id, { from: 'submitted', to: 'settled' });
    await payouts.transition(tx, id, { from: 'settling', to: 'paid' });
    await receipts.issue(tx, id, `ujira:tx:v1:stellar:testnet:${paidTx}:0`);
  });
  return {
    context,
    world,
    label,
    labelHash,
    email,
    paidDestination: world.destination,
    unusedDestination,
    consoleLabel,
    consoleAddress,
    payoutId: created.payout.id,
    providerRef,
    nullifier,
    ...made,
  };
}

// Every row of every table that can hold tenant or queue data, as text.
async function everyRow(): Promise<string> {
  const tables = await admin.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('ujira', 'ops', 'demo', 'graphile_worker', 'ujira_jobs')
        and c.relkind in ('r', 'p')`,
  );
  const parts: string[] = [];
  for (const { name } of tables.rows) {
    const found = await admin.query<{ row: string }>(`select t::text as row from ${name} t`);
    parts.push(...found.rows.map((r) => r.row));
  }
  return parts.join('\n');
}

// One digest per tenant table, over the rows of one principal.
async function digestOf(principalId: string, only?: readonly string[]): Promise<object> {
  const tables = await admin.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attname = 'principal_id'
      where n.nspname = 'ujira' and c.relkind in ('r', 'p')
      order by 1`,
  );
  const digests: Record<string, string> = {};
  for (const { name } of tables.rows) {
    if (only !== undefined && !only.includes(name)) continue;
    const found = await admin.query<{ digest: string | null }>(
      `select md5(string_agg(md5(t::text), '' order by md5(t::text))) as digest
         from ${name} t where t.principal_id = $1`,
      [principalId],
    );
    digests[name] = found.rows[0]?.digest ?? 'empty';
  }
  return digests;
}

const MONEY = ['ujira.payouts', 'ujira.payout_legs', 'ujira.receipts'];

let outcome: ErasureOutcome;
let moneyBefore: object;
let otherBefore: object;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await seed('Alpha');
  b = await seed('Bravo');
  moneyBefore = await digestOf(a.context.principalId, MONEY);
  otherBefore = await digestOf(b.context.principalId);
  outcome = await db.tenant(a.context).transaction(async (tx) =>
    recipientErasures.erase(tx, {
      recipientId: a.world.recipientId,
      requestedBy: 'principal',
      actor: { kind: 'member', id: randomUUID() },
    }),
  );
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('erasing a recipient', () => {
  it('says what it removed, by count', () => {
    expect(outcome).toMatchObject({
      kind: 'erased',
      erasure: { recipientId: a.world.recipientId, requestedBy: 'principal' },
      removed: {
        emails: 1,
        payoutMethods: 1,
        walletChallenges: 2,
        signingRequests: 1,
        embedSessions: 1,
        identityChecks: 1,
        storedAnswers: 1,
        consoleEntries: 1,
        consoleReceipts: 1,
      },
    });
  });

  it('leaves the recipient as a suspended record under the marker', async () => {
    const found = await db
      .tenant(a.context)
      .transaction(async (tx) => recipients.get(tx, a.world.recipientId));
    expect(found).toMatchObject({
      label: erasedLabel(a.world.recipientId),
      status: 'suspended',
      recipientRef: a.world.recipientRef,
    });
    expect(
      await db
        .tenant(a.context)
        .transaction(async (tx) => recipientPii.email(tx, a.world.recipientId)),
    ).toBeUndefined();
  });

  it('keeps the wallet a payout paid, and drops the one no payout used', async () => {
    const methods = await db
      .tenant(a.context)
      .transaction(async (tx) => payoutMethods.forRecipients(tx, [a.world.recipientId]));
    expect(methods.map((m) => m.destination)).toEqual([a.paidDestination]);
  });

  it('drops the unsigned request that named the dropped wallet and keeps the signed one', async () => {
    const [unsigned, signed] = await db
      .tenant(a.context)
      .transaction(async (tx) =>
        Promise.all([
          signingRequests.get(tx, a.unsignedRequestId),
          signingRequests.get(tx, a.signedRequestId),
        ]),
      );
    expect(unsigned).toBeUndefined();
    expect(signed).toBeDefined();
  });

  it('revokes the invite link, so the widget can no longer act for them', async () => {
    const session = await db
      .tenant(a.context)
      .transaction(async (tx) => embedSessions.get(tx, a.sessionId));
    expect(session?.revokedAt).not.toBeNull();
  });

  it('rewrites the stored answer, which still replays as a valid answer', async () => {
    const replay = await db.tenant(a.context).transaction(async (tx) =>
      idempotencyKeys.reserve(tx, {
        key: a.idempotencyKey,
        requestSha256: Buffer.alloc(32, 2),
        leaseSeconds: 60,
      }),
    );
    if (replay.kind !== 'replay') throw new Error(`expected a replay, got ${replay.kind}`);
    expect(replay.status).toBe(201);
    expect(JSON.parse(replay.body)).toEqual({
      recipient: {
        id: a.world.recipientId,
        label: erasedLabel(a.world.recipientId),
        address: null,
        email: null,
        status: 'active',
      },
      signingRequest: {
        id: a.unsignedRequestId,
        xdr: erasedLabel(a.world.recipientId),
        summary: erasedLabel(a.world.recipientId),
      },
    });
  });

  it('takes the name out of the old console, and keeps its receipt under the marker', async () => {
    const mandate = await db
      .tenant(a.context)
      .transaction(async (tx) => consoleMandates.get(tx, a.world.mandateId));
    expect(JSON.stringify(mandate?.recipients)).not.toContain(a.consoleLabel);
    expect(mandate?.recipients).toHaveLength(1);
    const kept = await db
      .tenant(a.context)
      .transaction(async (tx) => receiptLog.find(tx, a.world.mandateId, 'console-task'));
    expect(kept).toMatchObject({
      recipient: erasedLabel(a.world.recipientId),
      destination: a.consoleAddress,
      amount: 10_000_000n,
    });
  });

  it('records the erasure in the audit log by id, and nothing that was erased', async () => {
    const found = await admin.query<{ metadata: unknown; actor_kind: string }>(
      `select metadata, actor_kind from ujira.audit_log
        where principal_id = $1 and action = 'recipient.erased'`,
      [a.context.principalId],
    );
    expect(found.rows).toEqual([
      {
        actor_kind: 'member',
        metadata: {
          target_type: 'recipient',
          target_id: a.world.recipientId,
          reason_code: 'principal_request',
        },
      },
    ]);
  });

  it('leaves no copy that any query can find', async () => {
    const all = await everyRow();
    // The query is not vacuous: B's copies are still there to be found.
    expect(all).toContain(b.label);
    expect(all).toContain(b.email.toString('hex'));
    expect(all).toContain(b.providerRef);
    for (const erased of [
      a.providerRef,
      a.nullifier.toString('hex'),
      a.label,
      a.labelHash,
      a.consoleLabel,
      a.unusedDestination,
      a.email.toString('hex'),
      'alpha@example.org',
    ]) {
      expect(all).not.toContain(erased);
    }
    // What the money record keeps on purpose.
    expect(all).toContain(a.paidDestination);
    expect(all).toContain(a.consoleAddress);
  });

  it('leaves the payouts, legs and receipts exactly as they were', async () => {
    expect(await digestOf(a.context.principalId, MONEY)).toEqual(moneyBefore);
  });

  it('leaves the other tenant exactly as it was', async () => {
    expect(await digestOf(b.context.principalId)).toEqual(otherBefore);
  });

  it('answers with the first erasure when asked again, and erases nothing twice', async () => {
    const again = await db.tenant(a.context).transaction(async (tx) =>
      recipientErasures.erase(tx, {
        recipientId: a.world.recipientId,
        requestedBy: 'operator',
        actor: { kind: 'system' },
      }),
    );
    if (outcome.kind !== 'erased') throw new Error('not erased');
    expect(again).toEqual({ kind: 'already_erased', erasure: outcome.erasure });
    const ledger = await admin.query(
      'select id from ujira.recipient_erasures where recipient_id = $1',
      [a.world.recipientId],
    );
    expect(ledger.rows).toHaveLength(1);
  });

  it('answers not found for a recipient that does not exist', async () => {
    expect(
      await db.tenant(a.context).transaction(async (tx) =>
        recipientErasures.erase(tx, {
          recipientId: randomUUID(),
          requestedBy: 'principal',
          actor: { kind: 'system' },
        }),
      ),
    ).toEqual({ kind: 'not_found' });
  });
});

describe('identity checks of an erased recipient', () => {
  it('keep that a check ran, and no link to the person', async () => {
    const found = await db
      .tenant(a.context)
      .transaction(async (tx) => recipientIdentities.get(tx, a.identityId));
    expect(found).toMatchObject({
      status: 'rejected',
      assurance: 'none',
      expiresAt: null,
      providerRef: null,
      nullifierHmac: null,
    });
  });

  it('take a result that arrives late and keep nothing of it', async () => {
    await db.tenant(a.context).transaction(async (tx) =>
      sql`
        update ujira.recipient_identities
           set status = 'verified', assurance = 'document_zk', nullifier_hmac = ${a.nullifier},
               expires_at = now() + interval '1 year', provider_ref = 'late_ref'
         where id = ${a.identityId}
      `.execute(tx),
    );
    const row = await admin.query<{ status: string; provider_ref: string | null }>(
      'select status, provider_ref from ujira.recipient_identities where id = $1',
      [a.identityId],
    );
    expect(row.rows).toEqual([{ status: 'rejected', provider_ref: null }]);
  });
});

describe('what the database holds to', () => {
  const asA = <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
    db.tenant(a.context).transaction(work);

  it('never changes an erased recipient again', async () => {
    expect(
      await codeOf(asA(async (tx) => recipients.setStatus(tx, a.world.recipientId, 'active'))),
    ).toBe('UJ017');
    expect(
      await codeOf(
        asA(async (tx) =>
          sql`update ujira.recipients set label = 'Back again' where id = ${a.world.recipientId}`.execute(
            tx,
          ),
        ),
      ),
    ).toBe('UJ017');
  });

  it('takes no new personal data for an erased recipient', async () => {
    expect(
      await codeOf(
        asA(async (tx) =>
          recipientPii.setEmail(tx, a.world.recipientId, {
            ciphertext: sealed(1),
            nonce: nonce(1),
          }),
        ),
      ),
    ).toBe('UJ017');
    expect(
      await codeOf(
        asA(async (tx) =>
          payoutMethods.addWallet(
            tx,
            {
              recipientId: a.world.recipientId,
              destination: testAccount(),
              destinationCheck: { receivable: true },
              verified: false,
              addedBy: 'owner',
            },
            testAccounts,
          ),
        ),
      ),
    ).toBe('UJ017');
    expect(
      await codeOf(
        asA(async (tx) =>
          embedSessions.create(tx, {
            recipientId: a.world.recipientId,
            tokenSha256: Buffer.from(txHash(), 'hex'),
            lifetimeSeconds: 600,
          }),
        ),
      ),
    ).toBe('UJ017');
  });

  it('refuses an erasure with no ledger row, and a ledger row with no erasure', async () => {
    expect(
      await codeOf(
        asA(async (tx) =>
          sql`update ujira.recipients set erased_at = now() where id = ${a.world.otherRecipientId}`.execute(
            tx,
          ),
        ),
      ),
    ).toBe('UJ017');
    expect(
      await codeOf(
        asA(async (tx) =>
          sql`
            insert into ujira.recipient_erasures
              (principal_id, project_id, recipient_id, requested_by, actor_kind)
            values (ujira.current_principal_id(), ujira.current_project_id(),
                    ${a.world.otherRecipientId}, 'principal', 'system')
          `.execute(tx),
        ),
      ),
    ).toBe('UJ017');
  });

  it('keeps the ledger append only', async () => {
    expect(
      await codeOf(
        admin.query('delete from ujira.recipient_erasures where recipient_id = $1', [
          a.world.recipientId,
        ]),
      ),
    ).toBe('UJ002');
    expect(
      await codeOf(admin.query(`update ujira.recipient_erasures set requested_by = 'operator'`)),
    ).toBe('UJ002');
  });

  it('lets the app delete personal rows only of a recipient already erased', async () => {
    const removed = await db
      .tenant(b.context)
      .transaction(async (tx) =>
        sql`delete from ujira.recipient_pii where recipient_id = ${b.world.recipientId}`.execute(
          tx,
        ),
      );
    expect(removed.numAffectedRows).toBe(0n);
    const methods = await db
      .tenant(b.context)
      .transaction(async (tx) =>
        sql`delete from ujira.payout_methods where id = ${b.unusedMethodId}`.execute(tx),
      );
    expect(methods.numAffectedRows).toBe(0n);
    expect(
      await db
        .tenant(b.context)
        .transaction(async (tx) => recipientPii.email(tx, b.world.recipientId)),
    ).toBeDefined();
  });
});

describe('the ledger across tenants', () => {
  it('pages every erasure, oldest first, as the worker', async () => {
    await db.tenant(b.context).transaction(async (tx) =>
      recipientErasures.erase(tx, {
        recipientId: b.world.otherRecipientId,
        requestedBy: 'operator',
        actor: { kind: 'system' },
      }),
    );
    const first = await db.unscoped(async (tx) => erasureLedger.page(tx, undefined, 1), 'worker');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ ...a.context, recipientId: a.world.recipientId });
    const last = first[0];
    if (last === undefined) throw new Error('no entry');
    const rest = await db.unscoped(
      async (tx) =>
        erasureLedger.page(tx, { erasedAt: last.erasedAt, erasureId: last.erasureId }, 10),
      'worker',
    );
    expect(rest.map((entry) => entry.recipientId)).toEqual([b.world.otherRecipientId]);
  });

  it('refuses a page size out of range', async () => {
    await expect(
      db.unscoped(async (tx) => erasureLedger.page(tx, undefined, 0), 'worker'),
    ).rejects.toThrow(/ledger page/);
  });

  it('is not the app role to read', async () => {
    expect(await codeOf(db.unscoped(async (tx) => erasureLedger.page(tx, undefined, 10)))).toBe(
      '42501',
    );
  });
});

describe('the signing request prune', () => {
  it('removes requests nobody signed, thirty days after they lapsed, and nothing else', async () => {
    const make = async (summary: string) =>
      db.tenant(b.context).transaction(async (tx) =>
        signingRequests.create(
          tx,
          {
            mandateId: b.world.mandateId,
            action: 'allow_recipients',
            network: TESTNET,
            signer: testAccount(),
            envelope: 'AAAAAgAAAAB=',
            summary,
            expiresAt: new Date(Date.now() + 600_000),
          },
          testAccounts,
        ),
      );
    const lapsed = await make('lapsed long ago');
    const recent = await make('lapsed yesterday');
    const signedOld = await make('signed long ago');
    await db
      .tenant(b.context)
      .transaction(async (tx) => signingRequests.markSubmitted(tx, signedOld.id, txHash()));
    await admin.query(
      `update ujira.signing_requests set expires_at = now() - interval '31 days' where id = any($1)`,
      [[lapsed.id, signedOld.id]],
    );
    await admin.query(
      `update ujira.signing_requests set expires_at = now() - interval '1 day' where id = $1`,
      [recent.id],
    );
    const removed = await db.unscoped(
      async (tx) => signingRequestRetention.deleteLapsed(tx, 1000),
      'worker',
    );
    expect(removed).toBe(1);
    const left = await admin.query<{ id: string }>(
      'select id from ujira.signing_requests where id = any($1)',
      [[lapsed.id, recent.id, signedOld.id]],
    );
    expect(left.rows.map((row) => row.id).sort()).toEqual([recent.id, signedOld.id].sort());
    expect(
      await codeOf(
        db.unscoped(async (tx) => signingRequestRetention.deleteLapsed(tx, 0), 'worker'),
      ),
    ).toBe('22023');
  });
});
