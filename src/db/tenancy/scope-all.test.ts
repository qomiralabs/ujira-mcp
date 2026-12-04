// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Scope all: one principal's every project, read only. Two principals with
// two projects each, and a row of theirs in every tenant table.
//
// - Every tenant table, as every service role that may read it, shows both of
//   A's projects under scope all, A's first alone under project scope, and
//   nothing of B's under either.
// - The policies refuse every write under scope all even in a transaction
//   that is not read only: an insert of A's own row is refused, and an update
//   of A's own rows changes nothing. The same update under project scope does
//   change them, so the statement is sound and the scope is what refuses it.
// - Every method of every tenant repository runs under scope all: a read
//   sees A's other project and none of B's, and a write is refused and leaves
//   every table as it was. A repository added to the registry fails here
//   until its methods have cases too.

import { createHash, randomInt, randomUUID } from 'node:crypto';

import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import type { Database, DatabaseRole, ProjectContext } from '../database.js';
import { agentKeys } from '../repositories/agent-keys.js';
import { audit } from '../repositories/audit.js';
import {
  consoleMandates,
  receiptLog,
  type ReceiptLogEntry,
} from '../repositories/console-store.js';
import { embedSessions, embedSettings } from '../repositories/embed-sessions.js';
import { entryPoints } from '../repositories/entry-points.js';
import { recipientErasures } from '../repositories/erasure.js';
import { feeSponsorships } from '../repositories/fee-sponsorships.js';
import { forwardingAccounts, forwardingDeposits } from '../repositories/forwarding.js';
import { idempotencyKeys } from '../repositories/idempotency.js';
import { jobs, payoutJobQueue } from '../repositories/jobs.js';
import { mandates } from '../repositories/mandates.js';
import { memberAccess, memberInvitations } from '../repositories/memberships.js';
import {
  outbox,
  webhookDeliveries,
  webhookDispatches,
  webhookEndpoints,
} from '../repositories/outbox.js';
import { payoutBatches } from '../repositories/payout-batches.js';
import { payoutJob, unwiredJobQueue } from '../repositories/payout-jobs.js';
import { payoutStats } from '../repositories/payout-stats.js';
import { payoutViews } from '../repositories/payout-views.js';
import { payoutLegs, payouts } from '../repositories/payouts.js';
import { receiptSeals } from '../repositories/receipt-seals.js';
import { receipts } from '../repositories/receipts.js';
import {
  identityProviderEvents,
  recipientIdentities,
} from '../repositories/recipient-identities.js';
import { payoutMethods, recipientPii, recipients } from '../repositories/recipients.js';
import { signingRequests } from '../repositories/signing-requests.js';
import { apiTokens, members, principals, projects } from '../repositories/tenancy.js';
import { walletChallenges } from '../repositories/wallet-challenges.js';
import type { Schema } from '../schema.js';
import {
  nonce,
  sealed,
  testAccount,
  testAccounts,
  testContract,
  testHex32,
  testWebhookSecret,
} from '../testing/accounts.js';
import { CATALOG_EXCEPTIONS, SEALED_TABLES, tenantColumnsOf } from '../testing/catalog.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import {
  createTestDatabase,
  type LoginRole,
  quoteIdentifier,
  roleUrl,
  type TestDatabase,
} from '../testing/harness.js';
import {
  newBatch,
  newPayout,
  payoutWorld,
  TESTNET,
  type PayoutWorld,
} from '../testing/payout-fixture.js';
import { TENANT_REPOSITORIES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

type Tx = Kysely<Schema>;

const EXPIRES_AT = new Date('2100-01-01T00:00:00Z');
const FEE_DAY = '2026-11-29';
const CONSOLE_TASK = 'console-task';

function consoleReceipt(over: Partial<ReceiptLogEntry> = {}): ReceiptLogEntry {
  const at = new Date('2026-11-29T10:00:00Z');
  return {
    taskId: CONSOLE_TASK,
    principalWallet: testAccount(),
    agent: testAccount(),
    network: 'testnet',
    recipient: 'alice',
    destination: testAccount(),
    amount: 25_000_000n,
    asset: 'USDC',
    rail: 'stellar.wallet',
    outcome: 'paid',
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

// One project's rows, one in every tenant table.
interface Rows {
  readonly context: ProjectContext;
  readonly world: PayoutWorld;
  readonly tokenId: string;
  readonly signingRequestId: string;
  readonly payoutId: string;
  readonly taskId: string;
  readonly legId: string;
  readonly finishedPayoutId: string;
  readonly receiptId: string;
  // A batch waiting to be published; the receipt's seal is in none yet.
  readonly batchId: string;
  readonly failedPayoutId: string;
  readonly waitingPayoutId: string;
  // A batch of one payout, under a key no other project uses.
  readonly batchKey: string;
  readonly batchTaskId: string;
  readonly idempotencyKey: string;
  readonly leaseId: string;
  readonly innerTxHash: string;
  readonly eventId: string;
  readonly endpointId: string;
  readonly dispatchId: string;
  readonly sessionId: string;
  readonly origin: string;
  readonly challengeId: string;
  readonly identityId: string;
  readonly nullifierHmac: string;
  // A third recipient on the mandate, erased.
  readonly erasedRecipientId: string;
  // An active forwarding account with one held deposit.
  readonly forwardingAccountId: string;
  readonly forwardingDepositId: string;
}

interface Tenant {
  readonly memberId: string;
  readonly ownerMemberId: string;
  readonly invitationId: string;
  readonly first: Rows;
  readonly second: Rows;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: Tenant;
let b: Tenant;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

function token(name: string) {
  return {
    prefix: `ujk_${name}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    secretSha256: Buffer.alloc(32, 7),
    scopes: ['payouts:read'],
    expiresAt: EXPIRES_AT,
  };
}

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

// `wallet` is a member of the context's principal, which the fee sponsor caps charge.
async function rows(context: ProjectContext, wallet: string): Promise<Rows> {
  const world = await payoutWorld(db, context);
  const origin = `https://${context.projectId}.example.com`;
  const made = await db.tenant(context).transaction(async (tx) => {
    const created = await apiTokens.create(tx, token('scope'));
    await recipientPii.setEmail(tx, world.recipientId, { ciphertext: sealed(3), nonce: nonce(4) });
    const request = await signingRequests.create(
      tx,
      {
        mandateId: world.mandateId,
        action: 'allow_recipients',
        network: TESTNET,
        signer: testAccount(),
        envelope: 'AAAAAgAAAAB=',
        summary: 'Allow a recipient',
        expiresAt: new Date(Date.now() + 600_000),
      },
      testAccounts,
    );
    const idempotencyKey = randomUUID();
    const lease = await idempotencyKeys.reserve(tx, {
      key: idempotencyKey,
      requestSha256: Buffer.alloc(32, 1),
      leaseSeconds: 600,
    });
    if (lease.kind !== 'started') throw new Error(`expected a lease, got ${lease.kind}`);
    const innerTxHash = txHash();
    await feeSponsorships.reserve(tx, {
      innerTxHash,
      day: FEE_DAY,
      maxFee: 10n,
      dailyCap: 1_000_000n,
      memberWallet: wallet,
      memberDailyCap: 1_000_000n,
      globalDailyCap: 1n << 40n,
    });
    const event = await outbox.append(tx, { eventType: 'payout.held', payload: {} });
    const endpoint = await webhookEndpoints.create(tx, {
      url: `https://example.com/${randomUUID()}`,
      id: randomUUID(),
      secret: testWebhookSecret(),
      eventTypes: ['payout.held'],
    });
    await webhookDeliveries.record(tx, {
      endpointId: endpoint.id,
      eventId: event.id,
      attempt: 1,
      status: 'failed',
    });
    await audit.record(tx, { action: 'api_key.created', actor: { kind: 'system' } });
    // After the endpoint, so the fan out writes this project's dispatch row.
    const dispatched = await outbox.append(tx, { eventType: 'payout.held', payload: {} });
    const dispatch = await tx
      .selectFrom('ujira.webhook_dispatches')
      .select('id')
      .where('event_id', '=', dispatched.id)
      .executeTakeFirstOrThrow();
    const session = await embedSessions.create(tx, {
      recipientId: world.recipientId,
      tokenSha256: Buffer.from(txHash(), 'hex'),
      lifetimeSeconds: 1800,
    });
    await embedSettings.setAllowedOrigins(tx, [origin]);
    await consoleMandates.register(tx, { mandateId: world.mandateId, kind: 'registry' });
    await consoleMandates.setRecipients(tx, world.mandateId, [{ label: 'alice' }]);
    await receiptLog.upsert(tx, world.mandateId, consoleReceipt());
    const challenge = await walletChallenges.create(tx, {
      payoutMethodId: world.methodId,
      message: 'sign me',
      lifetimeSeconds: 600,
    });
    // Verified, so the duplicate person check has a row to find in each project.
    const nullifierHmac = txHash();
    const identity = await recipientIdentities.create(tx, {
      recipientId: world.recipientId,
      provider: 'self',
    });
    await recipientIdentities.update(tx, identity.id, {
      status: 'verified',
      assurance: 'document_zk',
      nullifierHmac,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await identityProviderEvents.record(tx, {
      identityId: identity.id,
      provider: 'self',
      providerAccount: 'test:flow_prekyc',
      eventKey: `ver_${randomUUID()}-completed`,
      rawSha256: txHash(),
    });
    return {
      identityId: identity.id,
      nullifierHmac,
      tokenId: created.id,
      signingRequestId: request.id,
      idempotencyKey,
      leaseId: lease.leaseId,
      innerTxHash,
      eventId: event.id,
      endpointId: endpoint.id,
      dispatchId: dispatch.id,
      sessionId: session.id,
      challengeId: challenge.id,
    };
  });
  const erasedRecipientId = await db.tenant(context).transaction(async (tx) => {
    const recipient = await recipients.create(tx, {
      mandateId: world.mandateId,
      label: 'Erased',
      recipientRef: testHex32(),
    });
    await recipientErasures.erase(tx, {
      recipientId: recipient.id,
      requestedBy: 'principal',
      actor: { kind: 'system' },
    });
    return recipient.id;
  });
  // Only the console's definer functions reach this table, so the world plants
  // its row as the owner, as a console wallet's first mandate would.
  await admin.query(
    'insert into ujira.console_tenants (principal_id, project_id, tenant_key) values ($1, $2, $3)',
    [context.principalId, context.projectId, `wallet:${testAccount()}`],
  );
  const create = async () =>
    db
      .tenant(context)
      .transaction(async (tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const moving = newPayout(world);
  const created = await db
    .tenant(context)
    .transaction(async (tx) => payouts.create(tx, moving, unwiredJobQueue));
  const leg = created.legs[0];
  if (leg === undefined) throw new Error('no leg written');
  const finished = await create();
  const failed = await create();
  const waiting = await create();
  const receipt = await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    await payouts.transition(tx, finished.payout.id, { from: 'queued', to: 'failed' });
    await payouts.transition(tx, failed.payout.id, { from: 'queued', to: 'failed' });
    await payouts.transition(tx, waiting.payout.id, { from: 'queued', to: 'submitting' });
    await payouts.transition(tx, waiting.payout.id, {
      from: 'submitting',
      to: 'pending_approval',
      requestTxHash: testHex32(),
    });
    const issued = await receipts.issue(tx, finished.payout.id, null);
    await receiptSeals.seal(tx, {
      receiptId: issued.receipt.id,
      documentSha256: testHex32(),
      documentFormat: 'ujira.receipt.v1',
      signer: null,
      signature: null,
    });
    return issued;
  });
  // Planted as the owner, as the worker's sweep would write it, so each
  // project has a batch while its seal waits for one.
  const batch = await admin.query<{ id: string }>(
    `insert into ujira.receipt_seal_batches
       (principal_id, project_id, root, leaf_count, signer, signature)
     values ($1, $2, $3, 1, 'GSIGNER', $4) returning id`,
    [context.principalId, context.projectId, Buffer.alloc(32, 4), Buffer.alloc(64, 5)],
  );
  const batchId = batch.rows[0]?.id;
  if (batchId === undefined) throw new Error('no batch written');
  const forwardingAccountId = await db.tenant(context).transaction(async (tx) => {
    const requested = await forwardingAccounts.request(tx, {
      network: TESTNET,
      mandateId: world.mandateId,
      ownerWallet: testAccount(),
    });
    return requested.account.id;
  });
  const forwardingPayment = String(randomInt(1, 2 ** 47));
  await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    await forwardingAccounts.recordOpening(tx, forwardingAccountId, {
      address: testAccount(),
      openTxHash: txHash(),
    });
    await forwardingAccounts.activate(tx, forwardingAccountId);
    await forwardingDeposits.record(tx, {
      accountId: forwardingAccountId,
      network: TESTNET,
      paymentId: forwardingPayment,
      txHash: txHash(),
      sender: testAccount(),
      asset: 'native',
      amount: 5n,
      scale: 7,
      memo: null,
      status: 'held',
      holdReason: 'wrong_asset',
      receivedAt: new Date(),
    });
  });
  const forwardingDeposit = await admin.query<{ id: string }>(
    'select id from ujira.forwarding_deposits where payment_id = $1',
    [forwardingPayment],
  );
  const forwardingDepositId = forwardingDeposit.rows[0]?.id;
  if (forwardingDepositId === undefined) throw new Error('no forwarding deposit written');
  const payoutBatch = await db
    .tenant(context)
    .transaction(async (tx) => payoutBatches.create(tx, newBatch(world, 1), unwiredJobQueue));
  const batchTask = payoutBatch.items[0]?.payout.taskId;
  if (batchTask === undefined) throw new Error('no batch item written');
  return {
    batchId,
    context,
    world,
    ...made,
    payoutId: created.payout.id,
    taskId: moving.taskId,
    legId: leg.id,
    finishedPayoutId: finished.payout.id,
    receiptId: receipt.receipt.id,
    failedPayoutId: failed.payout.id,
    waitingPayoutId: waiting.payout.id,
    batchKey: payoutBatch.batch.idempotencyKey,
    batchTaskId: batchTask,
    origin,
    erasedRecipientId,
    forwardingAccountId,
    forwardingDepositId,
  };
}

async function tenant(name: string): Promise<Tenant> {
  const ownerWallet = testAccount();
  const created = await db.unscoped(async (tx) =>
    entryPoints.createPrincipal(tx, {
      name,
      projectName: `${name} one`,
      ownerWallet,
    }),
  );
  const first = { principalId: created.principalId, projectId: created.projectId };
  const secondId = await db
    .tenant(first)
    .transaction(async (tx) => projects.create(tx, { name: `${name} two` }));
  const second = { principalId: created.principalId, projectId: secondId };
  const member = await db
    .tenant(first)
    .transaction(async (tx) =>
      members.add(tx, { walletAddress: testAccount(), role: 'developer' }),
    );
  // The developer may open both projects, and someone is invited.
  const invitationId = await db.tenant(first).transaction(async (tx) => {
    await memberAccess.replace(tx, {
      memberId: member.memberId,
      projectIds: [first.projectId, secondId],
      grantedBy: created.memberId,
    });
    const invitation = await memberInvitations.create(tx, {
      walletAddress: testAccount(),
      role: 'viewer',
      projectIds: [secondId],
      tokenSha256: Buffer.from(txHash(), 'hex'),
      invitedBy: created.memberId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return invitation.id;
  });
  return {
    memberId: member.memberId,
    ownerMemberId: created.memberId,
    invitationId,
    first: await rows(first, ownerWallet),
    second: await rows(second, ownerWallet),
  };
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await tenant('alpha');
  b = await tenant('bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

// Every project of A, read only, anchored on A's first project.
const acrossA = async <T>(work: (tx: Tx) => Promise<T>, role: DatabaseRole = 'app'): Promise<T> =>
  db.withTenant(role, { ...a.first.context, scope: 'all' }, work);

// ---------------------------------------------------------------------------
// The tables, from the catalog.

interface TenantTable {
  readonly name: string;
  readonly principal: string;
  readonly project: string | null;
}

async function tenantTables(): Promise<TenantTable[]> {
  const found = await admin.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'ujira' and c.relkind in ('r', 'p')
      order by 1`,
  );
  return found.rows
    .map((row) => row.name)
    .filter((name) => !CATALOG_EXCEPTIONS.includes(name) && !(name in SEALED_TABLES))
    .map((name) => ({ name, ...tenantColumnsOf(name) }));
}

const SERVICE: readonly [DatabaseRole, LoginRole][] = [
  ['app', 'ujira_app'],
  ['worker', 'ujira_worker'],
  ['reader', 'ujira_reader'],
];

async function may(role: string, table: string, columns: readonly string[], right: string) {
  const result = await admin.query<{ allowed: boolean }>(
    `select has_table_privilege($1, $2::regclass, $3)
            or (select bool_and(has_column_privilege($1, $2::regclass, c, $3)) from unnest($4::text[]) as c)
            as allowed`,
    [role, table, right, columns],
  );
  return result.rows[0]?.allowed === true;
}

function tenantsSql(table: TenantTable): string {
  const principal = quoteIdentifier(table.principal);
  const project = table.project === null ? 'null' : quoteIdentifier(table.project);
  return `select distinct ${principal}::text as principal, ${project}::text as project from ${table.name} order by 1, 2`;
}

const pair = (context: ProjectContext, wide: boolean): string =>
  `${context.principalId}/${wide ? '' : context.projectId}`;

function expectedTenants(table: TenantTable, contexts: readonly ProjectContext[]): string[] {
  const wide = table.project === null;
  return [...new Set(contexts.map((context) => pair(context, wide)))].sort();
}

describe('every tenant table under scope all', () => {
  it('holds rows of both projects of both principals, so every check below has rows to see', async () => {
    const missing: string[] = [];
    for (const table of await tenantTables()) {
      const seen = await admin.query<{ principal: string; project: string | null }>(
        tenantsSql(table),
      );
      const found = new Set(seen.rows.map((row) => `${row.principal}/${row.project ?? ''}`));
      for (const context of [
        a.first.context,
        a.second.context,
        b.first.context,
        b.second.context,
      ]) {
        const wanted = pair(context, table.project === null);
        if (!found.has(wanted)) missing.push(`${table.name} has no row for ${wanted}`);
      }
    }
    // A new tenant table fails here until the world above writes a row to it.
    expect(missing).toEqual([]);
  });

  it('shows both of A projects to every role that may read, and nothing of B', async () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const table of await tenantTables()) {
      const columns = [table.principal, ...(table.project === null ? [] : [table.project])];
      for (const [role, login] of SERVICE) {
        if (!(await may(login, table.name, columns, 'SELECT'))) continue;
        checked += 1;
        const read = async (scope: 'all' | 'project') =>
          db.withTenant(role, { ...a.first.context, scope }, async (tx) => {
            const result = await sql
              .raw<{ principal: string; project: string | null }>(tenantsSql(table))
              .execute(tx);
            return result.rows.map((row) => `${row.principal}/${row.project ?? ''}`).sort();
          });
        const all = await read('all');
        const wantAll = expectedTenants(table, [a.first.context, a.second.context]);
        if (JSON.stringify(all) !== JSON.stringify(wantAll)) {
          wrong.push(`${table.name} as ${login} under scope all saw ${all.join(', ')}`);
        }
        const one = await read('project');
        const wantOne = expectedTenants(table, [a.first.context]);
        if (JSON.stringify(one) !== JSON.stringify(wantOne)) {
          wrong.push(`${table.name} as ${login} under project scope saw ${one.join(', ')}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(20);
  });

  it('refuses every write in the read only transaction it opens', async () => {
    const wrong: string[] = [];
    for (const table of await tenantTables()) {
      for (const [role, login] of SERVICE) {
        const column = await updatableColumn(login, table.name);
        if (column === undefined) continue;
        const set = quoteIdentifier(column);
        const code = await codeOf(
          db.withTenant(role, { ...a.first.context, scope: 'all' }, async (tx) =>
            sql.raw(`update ${table.name} set ${set} = ${set}`).execute(tx),
          ),
        );
        if (code !== '25006') wrong.push(`${table.name} as ${login}: ${code ?? 'no error'}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('is refused by the policies too, in a transaction that is not read only', async () => {
    const wrong: string[] = [];
    let inserts = 0;
    let updates = 0;
    for (const [, login] of SERVICE) {
      const client = new pg.Client({ connectionString: roleUrl(roleUrls, login, database.name) });
      await client.connect();
      try {
        for (const table of await tenantTables()) {
          const own = ownRowsOf(table);
          const insertable = await insertableColumns(login, table.name);
          if (insertable.length > 0) {
            inserts += 1;
            const list = insertable.map(quoteIdentifier).join(', ');
            const outcome = await underScope(client, 'all', async () =>
              client.query(
                `insert into ${table.name} (${list}) overriding system value
                 select ${list} from ${table.name} where ${own} limit 1`,
              ),
            );
            if (!outcome.refusedByPolicy) {
              wrong.push(`insert into ${table.name} as ${login}: ${outcome.describe}`);
            }
          }
          const column = await updatableColumn(login, table.name);
          if (column === undefined) continue;
          updates += 1;
          const set = quoteIdentifier(column);
          const update = `update ${table.name} set ${set} = ${set} where ${own}`;
          const all = await underScope(client, 'all', async () => client.query(update));
          if (!all.refusedByPolicy && all.rowCount !== 0) {
            wrong.push(`update of ${table.name} as ${login} under scope all: ${all.describe}`);
          }
          // Under project scope the policy lets the update reach A's rows: it
          // changes them, or a row trigger refuses one, as the payout trigger
          // refuses any change to a finished payout. A trigger only sees a row
          // the policy let through.
          const one = await underScope(client, 'project', async () => client.query(update));
          if ((one.rowCount ?? 0) < 1 && !one.describe.startsWith('UJ')) {
            wrong.push(`update of ${table.name} as ${login} under project scope: ${one.describe}`);
          }
        }
      } finally {
        await client.end();
      }
    }
    expect(wrong).toEqual([]);
    expect(inserts).toBeGreaterThan(10);
    expect(updates).toBeGreaterThan(10);
  });
});

// A's first project's rows, by the table's tenant columns.
function ownRowsOf(table: TenantTable): string {
  const principal = `${quoteIdentifier(table.principal)} = '${a.first.context.principalId}'`;
  if (table.project === null) return principal;
  return `${principal} and ${quoteIdentifier(table.project)} = '${a.first.context.projectId}'`;
}

async function updatableColumn(login: string, table: string): Promise<string | undefined> {
  const result = await admin.query<{ name: string }>(
    `select a.attname as name
       from pg_attribute a
      where a.attrelid = $2::regclass and a.attnum > 0 and not a.attisdropped
        and a.attgenerated = '' and a.attidentity = ''
        and has_column_privilege($1, a.attrelid, a.attname, 'UPDATE')
      order by a.attnum
      limit 1`,
    [login, table],
  );
  return result.rows[0]?.name;
}

async function insertableColumns(login: string, table: string): Promise<string[]> {
  const result = await admin.query<{ name: string }>(
    `select a.attname as name
       from pg_attribute a
      where a.attrelid = $2::regclass and a.attnum > 0 and not a.attisdropped
        and a.attgenerated = ''
        and has_column_privilege($1, a.attrelid, a.attname, 'INSERT')
        and has_column_privilege($1, a.attrelid, a.attname, 'SELECT')
      order by a.attnum`,
    [login, table],
  );
  return result.rows.map((row) => row.name);
}

interface Outcome {
  readonly rowCount: number | null;
  readonly refusedByPolicy: boolean;
  readonly describe: string;
}

// Runs one statement in a transaction of its own, with A's context set by
// hand so the transaction is not read only, and rolls it back.
async function underScope(
  client: pg.Client,
  scope: 'all' | 'project',
  statement: () => Promise<pg.QueryResult>,
): Promise<Outcome> {
  await client.query('begin');
  try {
    await client.query(
      `select set_config('ujira.principal_id', $1, true), set_config('ujira.project_id', $2, true),
              set_config('ujira.scope', $3, true),
              set_config('ujira.txid', txid_current()::text, true)`,
      [a.first.context.principalId, a.first.context.projectId, scope],
    );
    const result = await statement();
    return {
      rowCount: result.rowCount,
      refusedByPolicy: false,
      describe: `${String(result.rowCount)} rows`,
    };
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return {
      rowCount: null,
      refusedByPolicy: code === '42501' && /row-level security/.test(message ?? ''),
      describe: `${code ?? 'no code'} ${message ?? ''}`,
    };
  } finally {
    await client.query('rollback');
  }
}

// ---------------------------------------------------------------------------
// Every repository method.

// Every row of every tenant table, and the queued jobs, as one digest per
// table, so a write that slipped through shows as a changed digest.
async function snapshot(): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const table of [
    ...(await tenantTables()).map((t) => t.name),
    'graphile_worker._private_jobs',
  ]) {
    const result = await admin.query<{ digest: string | null }>(
      `select md5(string_agg(md5(t::text), '' order by md5(t::text))) as digest from ${table} t`,
    );
    digests[table] = result.rows[0]?.digest ?? 'empty';
  }
  return digests;
}

// A write under scope all: refused with the code given, and nothing changed.
async function refused(
  work: (tx: Tx) => Promise<unknown>,
  code = '25006',
  role: DatabaseRole = 'app',
): Promise<void> {
  const before = await snapshot();
  expect(await codeOf(acrossA(work, role))).toBe(code);
  expect(await snapshot()).toEqual(before);
}

const ids = (items: readonly { readonly id: string }[]): string[] => items.map((item) => item.id);

// Shows A's first and second and neither of B's.
function spans(found: readonly string[], pick: (rows: Rows) => string): void {
  expect(found).toContain(pick(a.first));
  expect(found).toContain(pick(a.second));
  expect(found).not.toContain(pick(b.first));
  expect(found).not.toContain(pick(b.second));
}

// Finds A's second project's row, and not B's.
async function reaches<T>(
  read: (tx: Tx, id: string) => Promise<T | undefined>,
  pick: (rows: Rows) => string,
  role: DatabaseRole = 'app',
): Promise<void> {
  expect(await acrossA(async (tx) => read(tx, pick(a.second)), role)).toBeDefined();
  expect(await acrossA(async (tx) => read(tx, pick(b.first)), role)).toBeUndefined();
  expect(await acrossA(async (tx) => read(tx, pick(b.second)), role)).toBeUndefined();
}

const PAGE = { limit: 100 } as const;

const cases: Record<string, () => Promise<void>> = {
  // Tenancy.
  'principals.current': async () => {
    expect((await acrossA(async (tx) => principals.current(tx)))?.id).toBe(
      a.first.context.principalId,
    );
  },
  'principals.get': async () => {
    expect(
      await acrossA(async (tx) => principals.get(tx, a.first.context.principalId)),
    ).toBeDefined();
    expect(
      await acrossA(async (tx) => principals.get(tx, b.first.context.principalId)),
    ).toBeUndefined();
  },
  'principals.setReportingTimeZone': async () => {
    await refused(async (tx) =>
      principals.setReportingTimeZone(tx, a.first.context.principalId, 'Africa/Lagos'),
    );
  },
  'projects.list': async () => {
    spans(
      ids((await acrossA(async (tx) => projects.list(tx, PAGE))).items),
      (r) => r.context.projectId,
    );
  },
  'projects.get': async () => {
    await reaches(
      async (tx, id) => projects.get(tx, id),
      (r) => r.context.projectId,
    );
  },
  'projects.create': async () => {
    await refused(async (tx) => projects.create(tx, { name: 'made under scope all' }));
  },
  'projects.createWithinLimit': async () => {
    await refused(async (tx) =>
      projects.createWithinLimit(tx, { name: 'made under scope all' }, 1000),
    );
  },
  'projects.rename': async () => {
    await refused(async (tx) => projects.rename(tx, a.first.context.projectId, 'renamed'));
  },
  'members.list': async () => {
    const page = await acrossA(async (tx) => members.list(tx, PAGE));
    const found = page.items.map((member) => member.memberId);
    expect(found).toContain(a.memberId);
    expect(found).not.toContain(b.memberId);
  },
  'members.get': async () => {
    expect(await acrossA(async (tx) => members.get(tx, a.memberId))).toBeDefined();
    expect(await acrossA(async (tx) => members.get(tx, b.memberId))).toBeUndefined();
  },
  'members.add': async () => {
    // add_member refuses scope all itself, before the transaction would.
    await refused(
      async (tx) => members.add(tx, { walletAddress: testAccount(), role: 'viewer' }),
      '42501',
    );
  },
  'members.changeRole': async () => {
    await refused(async (tx) => members.changeRole(tx, a.memberId, 'viewer'));
  },
  'members.setStatus': async () => {
    await refused(async (tx) => members.setStatus(tx, a.memberId, 'removed'));
  },
  'apiTokens.list': async () => {
    spans(ids((await acrossA(async (tx) => apiTokens.list(tx, PAGE))).items), (r) => r.tokenId);
  },
  'apiTokens.get': async () => {
    await reaches(
      async (tx, id) => apiTokens.get(tx, id),
      (r) => r.tokenId,
    );
  },
  'apiTokens.create': async () => {
    await refused(async (tx) => apiTokens.create(tx, token('all')));
  },
  'apiTokens.createWithinLimit': async () => {
    await refused(async (tx) => apiTokens.createWithinLimit(tx, token('all'), 1000));
  },
  'apiTokens.createSuccessor': async () => {
    await refused(async (tx) =>
      apiTokens.createSuccessor(tx, { ...token('all'), rotatedFromId: a.first.tokenId }),
    );
  },
  'apiTokens.successorOf': async () => {
    const successor = async (rows: Rows) =>
      db
        .tenant(rows.context)
        .transaction(async (tx) =>
          apiTokens.createSuccessor(tx, { ...token('next'), rotatedFromId: rows.tokenId }),
        );
    const mine = await successor(a.second);
    await successor(b.first);
    expect(mine).toBeDefined();
    expect((await acrossA(async (tx) => apiTokens.successorOf(tx, a.second.tokenId)))?.id).toBe(
      mine?.id,
    );
    expect(await acrossA(async (tx) => apiTokens.successorOf(tx, b.first.tokenId))).toBeUndefined();
  },
  'apiTokens.shortenExpiry': async () => {
    await refused(async (tx) =>
      apiTokens.shortenExpiry(tx, a.first.tokenId, new Date(Date.now() + 60_000)),
    );
  },
  'apiTokens.touchLastUsed': async () => {
    await refused(async (tx) => apiTokens.touchLastUsed(tx, a.first.tokenId));
  },
  'apiTokens.revoke': async () => {
    await refused(async (tx) => apiTokens.revoke(tx, a.first.tokenId));
  },

  // Records.
  'audit.record': async () => {
    await refused(async (tx) =>
      audit.record(tx, { action: 'project.routing_settings_changed', actor: { kind: 'system' } }),
    );
  },
  'audit.list': async () => {
    const page = await acrossA(async (tx) => audit.list(tx, PAGE));
    const owners = await admin.query<{ principal_id: string; project_id: string }>(
      'select distinct principal_id, project_id from ujira.audit_log where id = any($1::uuid[])',
      [ids(page.items)],
    );
    expect(owners.rows.map((row) => row.principal_id)).not.toContain(b.first.context.principalId);
    expect(owners.rows.map((row) => row.project_id)).toEqual(
      expect.arrayContaining([a.first.context.projectId, a.second.context.projectId]),
    );
  },
  'audit.verify': async () => {
    const counted = await admin.query<{ count: string }>(
      'select count(*)::text as count from ujira.audit_log where principal_id = $1',
      [a.first.context.principalId],
    );
    const verification = await acrossA(async (tx) => audit.verify(tx));
    expect(verification.rows.toString()).toBe(counted.rows[0]?.count);
    expect(verification.firstBreak).toBeNull();
  },
  'feeSponsorships.reserve': async () => {
    await refused(async (tx) =>
      feeSponsorships.reserve(tx, {
        innerTxHash: txHash(),
        day: FEE_DAY,
        maxFee: 5n,
        dailyCap: 1_000_000n,
        memberWallet: testAccount(),
        memberDailyCap: 1_000_000n,
        globalDailyCap: 1_000_000n,
      }),
    );
  },
  'feeSponsorships.settle': async () => {
    await refused(async (tx) =>
      feeSponsorships.settle(tx, { innerTxHash: a.first.innerTxHash, charged: 1n }),
    );
  },
  'feeSponsorships.release': async () => {
    await refused(async (tx) => feeSponsorships.release(tx, { innerTxHash: a.first.innerTxHash }));
  },
  'idempotencyKeys.reserve': async () => {
    await refused(async (tx) =>
      idempotencyKeys.reserve(tx, {
        key: randomUUID(),
        requestSha256: Buffer.alloc(32, 2),
        leaseSeconds: 60,
      }),
    );
  },
  'idempotencyKeys.complete': async () => {
    await refused(async (tx) =>
      idempotencyKeys.complete(tx, {
        key: a.first.idempotencyKey,
        leaseId: a.first.leaseId,
        status: 201,
        requestId: 'req_scope_all',
        body: '{}',
      }),
    );
  },
  'idempotencyKeys.release': async () => {
    await refused(async (tx) =>
      idempotencyKeys.release(tx, { key: a.first.idempotencyKey, leaseId: a.first.leaseId }),
    );
  },
  'outbox.append': async () => {
    await refused(async (tx) => outbox.append(tx, { eventType: 'payout.held', payload: {} }));
  },
  'outbox.after': async () => {
    // An event shows once every older transaction in the cluster has ended,
    // and other test files share the cluster, so this waits on theirs.
    await vi.waitFor(
      async () => {
        spans(ids(await acrossA(async (tx) => outbox.after(tx, 0n, 100))), (r) => r.eventId);
      },
      { timeout: 30_000, interval: 200 },
    );
  },
  'webhookEndpoints.create': async () => {
    await refused(async (tx) =>
      webhookEndpoints.create(tx, {
        url: `https://example.com/${randomUUID()}`,
        id: randomUUID(),
        secret: testWebhookSecret(),
        eventTypes: ['payout.held'],
      }),
    );
  },
  'webhookEndpoints.get': async () => {
    await reaches(
      async (tx, id) => webhookEndpoints.get(tx, id),
      (r) => r.endpointId,
    );
  },
  'webhookEndpoints.list': async () => {
    spans(
      ids((await acrossA(async (tx) => webhookEndpoints.list(tx, PAGE))).items),
      (r) => r.endpointId,
    );
  },
  'webhookEndpoints.setStatus': async () => {
    await refused(async (tx) => webhookEndpoints.setStatus(tx, a.first.endpointId, 'disabled'));
  },
  'webhookDeliveries.record': async () => {
    await refused(async (tx) =>
      webhookDeliveries.record(tx, {
        endpointId: a.first.endpointId,
        eventId: a.first.eventId,
        attempt: 2,
        status: 'failed',
      }),
    );
  },
  'webhookDeliveries.forEvent': async () => {
    expect(
      await acrossA(async (tx) =>
        webhookDeliveries.forEvent(tx, a.second.endpointId, a.second.eventId),
      ),
    ).toHaveLength(1);
    expect(
      await acrossA(async (tx) =>
        webhookDeliveries.forEvent(tx, b.first.endpointId, b.first.eventId),
      ),
    ).toEqual([]);
  },
  // Read only, so it counts across A's projects and never B's.
  'webhookEndpoints.countLive': async () => {
    const theirs = await admin.query<{ count: string }>(
      'select count(*)::text as count from ujira.webhook_endpoints where principal_id = $1 and deleted_at is null',
      [a.first.context.principalId],
    );
    expect(String(await acrossA(async (tx) => webhookEndpoints.countLive(tx)))).toBe(
      theirs.rows[0]?.count,
    );
  },
  'webhookEndpoints.setEventTypes': async () => {
    await refused(async (tx) =>
      webhookEndpoints.setEventTypes(tx, a.first.endpointId, ['payout.paid']),
    );
  },
  'webhookEndpoints.rotateSecret': async () => {
    await refused(async (tx) =>
      webhookEndpoints.rotateSecret(tx, a.first.endpointId, testWebhookSecret()),
    );
  },
  'webhookEndpoints.remove': async () => {
    await refused(async (tx) => webhookEndpoints.remove(tx, a.first.endpointId));
  },
  'webhookEndpoints.signingSecrets': async () => {
    await reaches(
      async (tx, id) => webhookEndpoints.signingSecrets(tx, id),
      (r) => r.endpointId,
      'worker',
    );
  },
  'webhookDispatches.list': async () => {
    const page = async (rows: Rows) =>
      ids(
        (await acrossA(async (tx) => webhookDispatches.list(tx, rows.endpointId, {}, PAGE))).items,
      );
    expect(await page(a.second)).toContain(a.second.dispatchId);
    expect(await page(b.first)).toEqual([]);
  },
  'webhookDispatches.get': async () => {
    const get = async (rows: Rows) =>
      acrossA(async (tx) => webhookDispatches.get(tx, rows.endpointId, rows.dispatchId));
    expect(await get(a.second)).toBeDefined();
    expect(await get(b.first)).toBeUndefined();
    expect(await get(b.second)).toBeUndefined();
  },
  'webhookDispatches.replay': async () => {
    await refused(async (tx) =>
      webhookDispatches.replay(tx, a.first.endpointId, a.first.dispatchId),
    );
  },
  'webhookDispatches.sendTest': async () => {
    await refused(async (tx) => webhookDispatches.sendTest(tx, a.first.endpointId));
  },
  'webhookDispatches.enqueueDue': async () => {
    await refused(async (tx) => webhookDispatches.enqueueDue(tx, 10), '25006', 'worker');
  },
  'webhookDispatches.forDelivery': async () => {
    await reaches(
      async (tx, id) => webhookDispatches.forDelivery(tx, id),
      (r) => r.dispatchId,
      'worker',
    );
  },
  'webhookDispatches.recordAttempt': async () => {
    await refused(
      async (tx) =>
        webhookDispatches.recordAttempt(tx, a.first.dispatchId, {
          status: 'succeeded',
          responseStatus: 200,
          errorCode: null,
          durationMs: 1,
        }),
      '25006',
      'worker',
    );
  },
  'webhookDispatches.cancel': async () => {
    await refused(
      async (tx) => webhookDispatches.cancel(tx, a.first.dispatchId, 'ENDPOINT_DISABLED'),
      '25006',
      'worker',
    );
  },

  // Domain.
  'agentKeys.create': async () => {
    await refused(async (tx) =>
      agentKeys.create(
        tx,
        {
          network: 'stellar:pubnet',
          publicKey: testAccount(),
          secretCiphertext: sealed(5),
          secretNonce: nonce(6),
        },
        testAccounts,
      ),
    );
  },
  'agentKeys.get': async () => {
    await reaches(
      async (tx, id) => agentKeys.get(tx, id),
      (r) => r.world.agentKeyId,
    );
  },
  'agentKeys.active': async () => {
    // Each project holds its own key; scope all finds one of A's, never B's.
    const found = await acrossA(async (tx) => agentKeys.active(tx, TESTNET));
    expect([a.first.world.agentKeyId, a.second.world.agentKeyId]).toContain(found?.id);
  },
  'agentKeys.retire': async () => {
    await refused(async (tx) => agentKeys.retire(tx, a.first.world.agentKeyId));
  },
  'agentKeys.recordFunding': async () => {
    await refused(async (tx) =>
      agentKeys.recordFunding(tx, a.first.world.agentKeyId, { kind: 'funded' }),
    );
  },
  'agentKeys.sealedSecret': async () => {
    await reaches(
      async (tx, id) => agentKeys.sealedSecret(tx, id),
      (r) => r.world.agentKeyId,
      'worker',
    );
  },
  'mandates.create': async () => {
    await refused(async (tx) =>
      mandates.create(
        tx,
        {
          name: 'Scope all',
          network: TESTNET,
          contractAddress: testContract(),
          asset: 'USDC',
          scale: 7,
          agent: { keyId: a.first.world.agentKeyId },
          principalWallet: testAccount(),
        },
        testAccounts,
      ),
    );
  },
  'mandates.get': async () => {
    await reaches(
      async (tx, id) => mandates.get(tx, id),
      (r) => r.world.mandateId,
    );
  },
  'mandates.list': async () => {
    spans(
      ids((await acrossA(async (tx) => mandates.list(tx, PAGE))).items),
      (r) => r.world.mandateId,
    );
  },
  'mandates.findByContract': async () => {
    const contractOf = async (rows: Rows): Promise<string> => {
      const found = await admin.query<{ contract_address: string }>(
        'select contract_address from ujira.mandates where id = $1',
        [rows.world.mandateId],
      );
      return found.rows[0]?.contract_address ?? '';
    };
    const mine = await contractOf(a.second);
    expect((await acrossA(async (tx) => mandates.findByContract(tx, TESTNET, mine)))?.id).toBe(
      a.second.world.mandateId,
    );
    const theirs = await contractOf(b.first);
    expect(
      await acrossA(async (tx) => mandates.findByContract(tx, TESTNET, theirs)),
    ).toBeUndefined();
  },
  'mandates.rename': async () => {
    await refused(async (tx) => mandates.rename(tx, a.first.world.mandateId, 'Renamed'));
  },
  'recipients.create': async () => {
    await refused(async (tx) =>
      recipients.create(tx, {
        mandateId: a.first.world.mandateId,
        label: 'Scope all',
        recipientRef: testHex32(),
      }),
    );
  },
  'recipients.get': async () => {
    await reaches(
      async (tx, id) => recipients.get(tx, id),
      (r) => r.world.recipientId,
    );
  },
  'recipients.listInProject': async () => {
    spans(
      ids((await acrossA(async (tx) => recipients.listInProject(tx, PAGE))).items),
      (r) => r.world.recipientId,
    );
  },
  'recipients.list': async () => {
    const mine = await acrossA(async (tx) => recipients.list(tx, a.second.world.mandateId, PAGE));
    expect(ids(mine.items).sort()).toEqual(
      [
        a.second.world.recipientId,
        a.second.world.otherRecipientId,
        a.second.erasedRecipientId,
      ].sort(),
    );
    expect(
      (await acrossA(async (tx) => recipients.list(tx, b.first.world.mandateId, PAGE))).items,
    ).toEqual([]);
  },
  'recipients.findByLabel': async () => {
    expect(
      (await acrossA(async (tx) => recipients.findByLabel(tx, a.second.world.mandateId, 'Ada')))
        ?.id,
    ).toBe(a.second.world.recipientId);
    expect(
      await acrossA(async (tx) => recipients.findByLabel(tx, b.first.world.mandateId, 'Ada')),
    ).toBeUndefined();
  },
  'recipients.setStatus': async () => {
    await refused(async (tx) => recipients.setStatus(tx, a.first.world.recipientId, 'suspended'));
  },
  'recipients.getMany': async () => {
    const found = await acrossA(async (tx) =>
      recipients.getMany(
        tx,
        [a.first, a.second, b.first, b.second].map((r) => r.world.recipientId),
      ),
    );
    spans(ids(found), (r) => r.world.recipientId);
  },
  'recipientErasures.erase': async () => {
    await refused(async (tx) =>
      recipientErasures.erase(tx, {
        recipientId: a.first.world.otherRecipientId,
        requestedBy: 'principal',
        actor: { kind: 'system' },
      }),
    );
  },
  'recipientErasures.get': async () => {
    await reaches(
      async (tx, id) => recipientErasures.get(tx, id),
      (r) => r.erasedRecipientId,
    );
  },
  'recipientErasures.list': async () => {
    spans(
      (await acrossA(async (tx) => recipientErasures.list(tx, PAGE))).items.map(
        (erasure) => erasure.recipientId,
      ),
      (r) => r.erasedRecipientId,
    );
  },
  'recipientPii.setEmail': async () => {
    await refused(async (tx) =>
      recipientPii.setEmail(tx, a.first.world.recipientId, {
        ciphertext: sealed(8),
        nonce: nonce(8),
      }),
    );
  },
  'recipientPii.email': async () => {
    await reaches(
      async (tx, id) => recipientPii.email(tx, id),
      (r) => r.world.recipientId,
    );
  },
  'payoutMethods.addWallet': async () => {
    await refused(async (tx) =>
      payoutMethods.addWallet(
        tx,
        {
          recipientId: a.first.world.recipientId,
          destination: testAccount(),
          destinationCheck: { receivable: true },
          verified: true,
          addedBy: 'owner',
        },
        testAccounts,
      ),
    );
  },
  'payoutMethods.get': async () => {
    await reaches(
      async (tx, id) => payoutMethods.get(tx, id),
      (r) => r.world.methodId,
    );
  },
  'payoutMethods.list': async () => {
    expect(
      ids(
        (await acrossA(async (tx) => payoutMethods.list(tx, a.second.world.recipientId, PAGE)))
          .items,
      ),
    ).toEqual([a.second.world.methodId]);
    expect(
      (await acrossA(async (tx) => payoutMethods.list(tx, b.first.world.recipientId, PAGE))).items,
    ).toEqual([]);
  },
  'payoutMethods.forRecipients': async () => {
    const found = await acrossA(async (tx) =>
      payoutMethods.forRecipients(tx, [
        a.first.world.recipientId,
        a.second.world.recipientId,
        b.first.world.recipientId,
        b.second.world.recipientId,
      ]),
    );
    expect(ids(found).sort()).toEqual([a.first.world.methodId, a.second.world.methodId].sort());
  },
  'payoutMethods.recordCheck': async () => {
    await refused(async (tx) =>
      payoutMethods.recordCheck(tx, a.first.world.methodId, {
        receivable: false,
        reason: 'NO_ACCOUNT',
      }),
    );
  },
  'payoutMethods.markVerified': async () => {
    await refused(async (tx) => payoutMethods.markVerified(tx, a.first.world.otherMethodId));
  },
  'signingRequests.create': async () => {
    await refused(async (tx) =>
      signingRequests.create(
        tx,
        {
          mandateId: a.first.world.mandateId,
          action: 'allow_recipients',
          network: TESTNET,
          signer: testAccount(),
          envelope: 'AAAAAgAAAAB=',
          summary: 'Allow a recipient',
          expiresAt: new Date(Date.now() + 600_000),
        },
        testAccounts,
      ),
    );
  },
  'signingRequests.get': async () => {
    await reaches(
      async (tx, id) => signingRequests.get(tx, id),
      (r) => r.signingRequestId,
    );
  },
  'signingRequests.markSubmitted': async () => {
    await refused(async (tx) =>
      signingRequests.markSubmitted(tx, a.first.signingRequestId, testHex32()),
    );
  },

  // Batches.
  'payoutBatches.create': async () => {
    await refused(async (tx) =>
      payoutBatches.create(tx, newBatch(a.first.world, 1), unwiredJobQueue),
    );
  },
  'payoutBatches.findByKey': async () => {
    await reaches(
      async (tx, key) => payoutBatches.findByKey(tx, key),
      (r) => r.batchKey,
    );
  },
  'payoutBatches.takenTasks': async () => {
    expect(
      await acrossA(async (tx) =>
        payoutBatches.takenTasks(tx, a.second.world.mandateId, [a.second.batchTaskId]),
      ),
    ).toEqual([a.second.batchTaskId]);
    for (const other of [b.first, b.second]) {
      expect(
        await acrossA(async (tx) =>
          payoutBatches.takenTasks(tx, other.world.mandateId, [other.batchTaskId]),
        ),
      ).toEqual([]);
    }
  },

  // Payouts.
  'payouts.create': async () => {
    await refused(async (tx) => payouts.create(tx, newPayout(a.first.world), unwiredJobQueue));
  },
  'payouts.get': async () => {
    await reaches(
      async (tx, id) => payouts.get(tx, id),
      (r) => r.payoutId,
    );
  },
  'payouts.findByTask': async () => {
    expect(
      (
        await acrossA(async (tx) =>
          payouts.findByTask(tx, a.second.world.mandateId, a.second.taskId),
        )
      )?.id,
    ).toBe(a.second.payoutId);
    expect(
      await acrossA(async (tx) => payouts.findByTask(tx, b.first.world.mandateId, b.first.taskId)),
    ).toBeUndefined();
  },
  'payouts.list': async () => {
    spans(ids((await acrossA(async (tx) => payouts.list(tx, {}, PAGE))).items), (r) => r.payoutId);
  },
  'payouts.transition': async () => {
    await refused(
      async (tx) => payouts.transition(tx, a.first.payoutId, { from: 'queued', to: 'submitting' }),
      '25006',
      'worker',
    );
  },
  'payoutLegs.list': async () => {
    expect(ids(await acrossA(async (tx) => payoutLegs.list(tx, a.second.payoutId)))).toEqual([
      a.second.legId,
    ]);
    expect(await acrossA(async (tx) => payoutLegs.list(tx, b.first.payoutId))).toEqual([]);
  },
  'payoutLegs.transition': async () => {
    await refused(
      async (tx) =>
        payoutLegs.transition(tx, a.first.legId, {
          from: 'planned',
          to: 'submitted',
          txHash: testHex32(),
        }),
      '25006',
      'worker',
    );
  },
  'receipts.issue': async () => {
    await refused(
      async (tx) => receipts.issue(tx, a.first.failedPayoutId, null),
      '25006',
      'worker',
    );
  },
  'receipts.get': async () => {
    await reaches(
      async (tx, id) => receipts.get(tx, id),
      (r) => r.receiptId,
    );
  },
  'receipts.forPayout': async () => {
    await reaches(
      async (tx, id) => receipts.forPayout(tx, id),
      (r) => r.finishedPayoutId,
    );
  },
  'receipts.list': async () => {
    spans(ids((await acrossA(async (tx) => receipts.list(tx, PAGE))).items), (r) => r.receiptId);
  },
  'receipts.details': async () => {
    const details = await acrossA(async (tx) => {
      const mine = await receipts.get(tx, a.second.receiptId);
      return mine === undefined ? [] : receipts.details(tx, [mine]);
    });
    expect(details.map((detail) => detail.mandate.id)).toEqual([a.second.world.mandateId]);
    const theirs = await db
      .tenant(b.first.context)
      .transaction(async (tx) => receipts.get(tx, b.first.receiptId));
    if (theirs === undefined) throw new Error('B cannot read its own receipt');
    await expect(acrossA(async (tx) => receipts.details(tx, [theirs]))).rejects.toThrow(
      'cannot be read',
    );
  },
  'receiptSeals.seal': async () => {
    await refused(
      async (tx) =>
        receiptSeals.seal(tx, {
          receiptId: a.first.receiptId,
          documentSha256: testHex32(),
          documentFormat: 'ujira.receipt.v1',
          signer: null,
          signature: null,
        }),
      '25006',
      'worker',
    );
  },
  'receiptSeals.forReceipt': async () => {
    await reaches(
      async (tx, id) => receiptSeals.forReceipt(tx, id),
      (r) => r.receiptId,
    );
  },
  'receiptSeals.unbatched': async () => {
    spans(
      (await acrossA(async (tx) => receiptSeals.unbatched(tx, 100))).map((s) => s.receiptId),
      (r) => r.receiptId,
    );
  },
  'receiptSeals.batch': async () => {
    await refused(
      async (tx) =>
        receiptSeals.batch(tx, {
          root: testHex32(),
          signer: 'GSIGNER',
          signature: Buffer.alloc(64, 6).toString('base64'),
          leaves: [{ receiptId: a.first.receiptId, proof: [] }],
        }),
      '25006',
      'worker',
    );
  },
  'receiptSeals.unpublished': async () => {
    spans(
      ids(
        await acrossA(async (tx) => receiptSeals.unpublished(tx, { limit: 100, maxAttempts: 10 })),
      ),
      (r) => r.batchId,
    );
  },
  'receiptSeals.recordPublication': async () => {
    await refused(
      async (tx) => receiptSeals.recordPublication(tx, a.first.batchId, { failed: true }),
      '25006',
      'worker',
    );
  },
  'payoutViews.list': async () => {
    const found = (await acrossA(async (tx) => payoutViews.list(tx, {}, PAGE))).items.map(
      (view) => view.payout.id,
    );
    spans(found, (r) => r.payoutId);
  },
  'payoutViews.waitingApproval': async () => {
    const found = (await acrossA(async (tx) => payoutViews.waitingApproval(tx, PAGE))).items.map(
      (view) => view.payout.id,
    );
    expect(found.sort()).toEqual([a.first.waitingPayoutId, a.second.waitingPayoutId].sort());
  },
  'payoutViews.get': async () => {
    await reaches(
      async (tx, id) => payoutViews.get(tx, id),
      (r) => r.finishedPayoutId,
    );
  },
  'payoutViews.findByTask': async () => {
    expect(
      (
        await acrossA(async (tx) =>
          payoutViews.findByTask(tx, a.second.world.mandateId, a.second.taskId),
        )
      )?.payout.id,
    ).toBe(a.second.payoutId);
    expect(
      await acrossA(async (tx) =>
        payoutViews.findByTask(tx, b.first.world.mandateId, b.first.taskId),
      ),
    ).toBeUndefined();
  },
  'payoutStats.period': async () => {
    const period = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };
    const stats = await acrossA(async (tx) => payoutStats.period(tx, period));
    const counted = Object.values(stats.byStatus)
      .reduce<number>((sum, count) => sum + count, 0)
      .toString();
    const stored = await admin.query<{ count: string }>(
      'select count(*)::text as count from ujira.payouts where principal_id = $1',
      [a.first.context.principalId],
    );
    expect(counted).toBe(stored.rows[0]?.count);
    expect(stats.approvalsWaiting).toBe(2);
  },

  // Console store.
  'consoleMandates.register': async () => {
    await refused(async (tx) =>
      consoleMandates.register(tx, { mandateId: a.first.world.mandateId, kind: 'registry' }),
    );
  },
  'consoleMandates.get': async () => {
    await reaches(
      async (tx, id) => consoleMandates.get(tx, id),
      (r) => r.world.mandateId,
    );
  },
  'consoleMandates.setRecipients': async () => {
    await refused(async (tx) =>
      consoleMandates.setRecipients(tx, a.first.world.mandateId, [{ label: 'all' }]),
    );
  },
  'receiptLog.upsert': async () => {
    await refused(async (tx) =>
      receiptLog.upsert(tx, a.first.world.mandateId, consoleReceipt({ outcome: 'blocked' })),
    );
  },
  'receiptLog.find': async () => {
    await reaches(
      async (tx, id) => receiptLog.find(tx, id, CONSOLE_TASK),
      (r) => r.world.mandateId,
    );
  },
  'receiptLog.list': async () => {
    const list = async (rows: Rows) =>
      acrossA(async (tx) => receiptLog.list(tx, rows.world.mandateId));
    expect((await list(a.second)).map((r) => r.taskId)).toEqual([CONSOLE_TASK]);
    expect(await list(b.first)).toEqual([]);
    expect(await list(b.second)).toEqual([]);
  },
  'receiptLog.count': async () => {
    // One receipt per project: both of A's under scope all, none of B's.
    expect(await acrossA(async (tx) => receiptLog.count(tx))).toBe(2);
  },

  // Embed.
  'forwardingAccounts.request': async () => {
    await refused(async (tx) =>
      forwardingAccounts.request(tx, {
        network: TESTNET,
        mandateId: a.first.world.mandateId,
        ownerWallet: testAccount(),
      }),
    );
  },
  'forwardingAccounts.onNetwork': async () => {
    const found = await acrossA(async (tx) => forwardingAccounts.onNetwork(tx, TESTNET));
    expect([a.first.forwardingAccountId, a.second.forwardingAccountId]).toContain(found?.id);
  },
  'forwardingAccounts.byId': async () => {
    await reaches(
      async (tx, id) => forwardingAccounts.byId(tx, id),
      (r) => r.forwardingAccountId,
    );
  },
  'forwardingAccounts.recordOpening': async () => {
    await refused(
      async (tx) =>
        forwardingAccounts.recordOpening(tx, a.first.forwardingAccountId, {
          address: testAccount(),
          openTxHash: txHash(),
        }),
      '25006',
      'worker',
    );
  },
  'forwardingAccounts.reopen': async () => {
    await refused(
      async (tx) => forwardingAccounts.reopen(tx, a.first.forwardingAccountId, txHash()),
      '25006',
      'worker',
    );
  },
  'forwardingAccounts.activate': async () => {
    await refused(
      async (tx) => forwardingAccounts.activate(tx, a.first.forwardingAccountId),
      '25006',
      'worker',
    );
  },
  'forwardingAccounts.fail': async () => {
    await refused(
      async (tx) => forwardingAccounts.fail(tx, a.first.forwardingAccountId, ['extra_signer']),
      '25006',
      'worker',
    );
  },
  'forwardingAccounts.checked': async () => {
    await refused(
      async (tx) => forwardingAccounts.checked(tx, a.first.forwardingAccountId, '7'),
      '25006',
      'worker',
    );
  },
  'forwardingDeposits.record': async () => {
    await refused(
      async (tx) =>
        forwardingDeposits.record(tx, {
          accountId: a.first.forwardingAccountId,
          network: TESTNET,
          paymentId: '9',
          txHash: txHash(),
          sender: testAccount(),
          asset: 'native',
          amount: 5n,
          scale: 7,
          memo: null,
          status: 'held',
          holdReason: 'wrong_asset',
          receivedAt: new Date(),
        }),
      '25006',
      'worker',
    );
  },
  'forwardingDeposits.byId': async () => {
    await reaches(
      async (tx, id) => forwardingDeposits.byId(tx, id),
      (r) => r.forwardingDepositId,
    );
  },
  'forwardingDeposits.page': async () => {
    spans(
      ids(await acrossA(async (tx) => forwardingDeposits.page(tx, PAGE))),
      (r) => r.forwardingDepositId,
    );
  },
  'forwardingDeposits.submitted': async () => {
    expect(
      await acrossA(async (tx) =>
        forwardingDeposits.submitted(tx, b.first.forwardingAccountId, 10),
      ),
    ).toEqual([]);
  },
  'forwardingDeposits.prepare': async () => {
    await refused(async (tx) =>
      forwardingDeposits.prepare(tx, a.first.forwardingDepositId, {
        envelope: 'AAAAAgAAAAB=',
        expiresAt: new Date(Date.now() + 300_000),
      }),
    );
  },
  'forwardingDeposits.submit': async () => {
    await refused(async (tx) =>
      forwardingDeposits.submit(tx, a.first.forwardingDepositId, txHash()),
    );
  },
  'forwardingDeposits.settle': async () => {
    await refused(
      async (tx) =>
        forwardingDeposits.settle(tx, a.first.forwardingDepositId, txHash(), 'forwarded'),
      '25006',
      'worker',
    );
  },
  'embedSessions.create': async () => {
    await refused(async (tx) =>
      embedSessions.create(tx, {
        recipientId: a.first.world.recipientId,
        tokenSha256: Buffer.from(txHash(), 'hex'),
        lifetimeSeconds: 600,
      }),
    );
  },
  'embedSessions.get': async () => {
    await reaches(
      async (tx, id) => embedSessions.get(tx, id),
      (r) => r.sessionId,
    );
  },
  'embedSessions.list': async () => {
    spans(
      ids((await acrossA(async (tx) => embedSessions.list(tx, PAGE))).items),
      (r) => r.sessionId,
    );
  },
  'embedSessions.revoke': async () => {
    await refused(async (tx) => embedSessions.revoke(tx, a.first.sessionId));
  },
  'embedSettings.allowedOrigins': async () => {
    // One list per project; scope all reads one of A's, never B's.
    const found = await acrossA(async (tx) => embedSettings.allowedOrigins(tx));
    expect([[a.first.origin], [a.second.origin]]).toContainEqual(found);
  },
  'embedSettings.setAllowedOrigins': async () => {
    await refused(async (tx) => embedSettings.setAllowedOrigins(tx, ['https://all.example.com']));
  },

  // Identity.
  'walletChallenges.create': async () => {
    await refused(async (tx) =>
      walletChallenges.create(tx, {
        payoutMethodId: a.first.world.methodId,
        message: 'sign me',
        lifetimeSeconds: 600,
      }),
    );
  },
  'walletChallenges.get': async () => {
    await reaches(
      async (tx, id) => walletChallenges.get(tx, id),
      (r) => r.challengeId,
    );
  },
  'walletChallenges.consume': async () => {
    await refused(async (tx) =>
      walletChallenges.consume(tx, a.first.challengeId, a.first.world.methodId),
    );
  },
  'walletChallenges.recordProof': async () => {
    await refused(async (tx) => walletChallenges.recordProof(tx, a.first.challengeId, txHash()));
  },
  'walletChallenges.accept': async () => {
    await refused(async (tx) => walletChallenges.accept(tx, a.first.challengeId));
  },
  'recipientIdentities.create': async () => {
    await refused(async (tx) =>
      recipientIdentities.create(tx, { recipientId: a.first.world.recipientId, provider: 'self' }),
    );
  },
  'recipientIdentities.get': async () => {
    await reaches(
      async (tx, id) => recipientIdentities.get(tx, id),
      (r) => r.identityId,
    );
  },
  'recipientIdentities.lock': async () => {
    await refused(async (tx) => recipientIdentities.lock(tx, a.first.identityId));
  },
  'recipientIdentities.forRecipient': async () => {
    await reaches(
      async (tx, id) => recipientIdentities.forRecipient(tx, id, 'self'),
      (r) => r.world.recipientId,
    );
  },
  'recipientIdentities.forRecipients': async () => {
    const all = [a.first, a.second, b.first, b.second].map((r) => r.world.recipientId);
    spans(
      ids(await acrossA(async (tx) => recipientIdentities.forRecipients(tx, all))),
      (r) => r.identityId,
    );
  },
  'recipientIdentities.update': async () => {
    await refused(async (tx) =>
      recipientIdentities.update(tx, a.first.identityId, { failureReason: 'provider_error' }),
    );
  },
  'recipientIdentities.verifiedByNullifier': async () => {
    // This is the read the duplicate person check makes: every project of the
    // principal, and no other principal.
    await reaches(
      async (tx, hmac) => recipientIdentities.verifiedByNullifier(tx, hmac),
      (r) => r.nullifierHmac,
    );
  },
  'identityProviderEvents.record': async () => {
    await refused(async (tx) =>
      identityProviderEvents.record(tx, {
        identityId: a.first.identityId,
        provider: 'self',
        providerAccount: 'test:flow_prekyc',
        eventKey: `ver_${randomUUID()}-completed`,
        rawSha256: txHash(),
      }),
    );
  },
  'identityProviderEvents.forIdentity': async () => {
    await reaches(
      async (tx, id) => (await identityProviderEvents.forIdentity(tx, id))[0],
      (r) => r.identityId,
    );
  },

  // Memberships.
  'memberAccess.list': async () => {
    const grants = await acrossA(async (tx) => memberAccess.list(tx));
    const projectsSeen = grants.map((g) => g.projectId);
    expect(projectsSeen).toEqual(
      expect.arrayContaining([a.first.context.projectId, a.second.context.projectId]),
    );
    expect(projectsSeen).not.toContain(b.first.context.projectId);
    expect(projectsSeen).not.toContain(b.second.context.projectId);
  },
  'memberAccess.replace': async () => {
    // The definer function refuses scope all itself, before the transaction would.
    await refused(
      async (tx) =>
        memberAccess.replace(tx, {
          memberId: a.memberId,
          projectIds: [],
          grantedBy: a.ownerMemberId,
        }),
      '42501',
    );
  },
  'memberInvitations.lockWallet': async () => {
    await expect(
      acrossA(async (tx) => memberInvitations.lockWallet(tx, testAccount())),
    ).resolves.toBeUndefined();
  },
  'memberInvitations.create': async () => {
    await refused(async (tx) =>
      memberInvitations.create(tx, {
        walletAddress: testAccount(),
        role: 'viewer',
        projectIds: [],
        tokenSha256: Buffer.from(txHash(), 'hex'),
        invitedBy: a.ownerMemberId,
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
    );
  },
  'memberInvitations.get': async () => {
    expect(await acrossA(async (tx) => memberInvitations.get(tx, a.invitationId))).toBeDefined();
    expect(await acrossA(async (tx) => memberInvitations.get(tx, b.invitationId))).toBeUndefined();
  },
  'memberInvitations.listOpen': async () => {
    const ids = (await acrossA(async (tx) => memberInvitations.listOpen(tx))).map((i) => i.id);
    expect(ids).toContain(a.invitationId);
    expect(ids).not.toContain(b.invitationId);
  },
  'memberInvitations.revokeOpenFor': async () => {
    await refused(async (tx) => memberInvitations.revokeOpenFor(tx, testAccount()));
  },
  'memberInvitations.revoke': async () => {
    await refused(async (tx) => memberInvitations.revoke(tx, a.invitationId));
  },

  // Jobs. A job belongs to one project, so the database refuses scope all
  // before the read only transaction would.
  'jobs.enqueuePayout': async () => {
    await refused(
      async (tx) => jobs.enqueuePayout(tx, 'payout.advance', a.first.payoutId),
      'UJ001',
    );
  },
  'jobs.enqueuePayoutLater': async () => {
    await refused(
      async (tx) => jobs.enqueuePayoutLater(tx, 'receipt.issue', a.first.payoutId, 60),
      'UJ001',
      'worker',
    );
  },
  'payoutJobQueue.enqueue': async () => {
    const job = payoutJob('payout.advance', { ...a.first.context, payoutId: a.first.payoutId });
    await refused(async (tx) => payoutJobQueue.enqueue(tx, job), 'UJ001');
  },
  'unwiredJobQueue.enqueue': async () => {
    // Goes nowhere under any scope, so there is nothing to refuse.
    const job = payoutJob('payout.advance', { ...a.first.context, payoutId: a.first.payoutId });
    const before = await snapshot();
    await acrossA(async (tx) => unwiredJobQueue.enqueue(tx, job));
    expect(await snapshot()).toEqual(before);
  },
};

describe('every tenant repository method under scope all', () => {
  it('has a case for every method of every registered repository, and none without one', () => {
    expect(caseProblems(TENANT_REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s reads across A and writes nothing', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
