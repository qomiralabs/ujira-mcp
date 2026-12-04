// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Recipient identities and provider deliveries against a real database: one
// Self row per recipient, results that change only what they may, one
// verified person per principal across its projects, deliveries recorded
// once and never changed, and the lookup that finds a row's tenant and
// nothing else. That no method reaches another tenant's rows is
// src/db/tenancy/identity.test.ts.

import { randomBytes, randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { testAccount, testAccounts, testContract, testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { mandates } from './mandates.js';
import { PageRequestError } from './page.js';
import {
  identityProviderEvents,
  identityTenants,
  MAX_IDENTITY_RECIPIENTS_PER_READ,
  recipientIdentities,
} from './recipient-identities.js';
import { recipients } from './recipients.js';
import { RepositoryInputError } from './values.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let first: ProjectContext;
let second: ProjectContext;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

const hex = (): string => randomBytes(32).toString('hex');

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

async function identityIn(context: ProjectContext) {
  const recipientId = await recipientIn(context);
  return db
    .tenant(context)
    .transaction((tx) => recipientIdentities.create(tx, { recipientId, provider: 'self' }));
}

const verified = (nullifierHmac: string) =>
  ({
    status: 'verified',
    assurance: 'document_zk',
    nullifierHmac,
    expiresAt: new Date(Date.now() + 86_400_000),
  }) as const;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  first = await insertTenant(admin, 'identities');
  second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, 'identities two'),
  };
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('recipient identities', () => {
  it('starts pending with nothing from the provider, one per recipient and provider', async () => {
    const recipientId = await recipientIn(first);
    const made = await db
      .tenant(first)
      .transaction((tx) => recipientIdentities.create(tx, { recipientId, provider: 'self' }));
    expect(made).toMatchObject({
      recipientId,
      projectId: first.projectId,
      provider: 'self',
      status: 'pending',
      assurance: 'none',
      expiresAt: null,
      nullifierHmac: null,
      pendingSession: null,
    });
    expect(
      await codeOf(
        db
          .tenant(first)
          .transaction((tx) => recipientIdentities.create(tx, { recipientId, provider: 'self' })),
      ),
    ).toBe('23505');
    expect(
      await db
        .tenant(first)
        .transaction((tx) => recipientIdentities.forRecipient(tx, recipientId, 'self')),
    ).toEqual(made);
  });

  it('applies a result, keeps the session whole, and reads it back the same', async () => {
    const row = await identityIn(first);
    const session = {
      sessionId: 'sess_1',
      url: 'https://self.test/session/sess_1',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    };
    const nullifier = hex();
    const raw = hex();
    const changed = await db.tenant(first).transaction(async (tx) => {
      await recipientIdentities.update(tx, row.id, { pendingSession: session });
      return recipientIdentities.update(tx, row.id, {
        ...verified(nullifier),
        providerRef: 'ver_1',
        providerStatus: 'valid',
        flowRef: 'flow_prekyc@1',
        rawSha256: raw,
        lastCheckedAt: new Date('2026-12-04T10:00:00.000Z'),
        failureReason: null,
      });
    });
    expect(changed).toMatchObject({
      status: 'verified',
      assurance: 'document_zk',
      nullifierHmac: nullifier,
      rawSha256: raw,
      providerRef: 'ver_1',
      pendingSession: session,
    });
    const locked = await db.tenant(first).transaction((tx) => recipientIdentities.lock(tx, row.id));
    expect(locked).toEqual(changed);
    expect(await db.tenant(first).transaction((tx) => recipientIdentities.get(tx, row.id))).toEqual(
      changed,
    );
    // An empty change is refused before it reaches the database.
    await expect(
      db.tenant(first).transaction((tx) => recipientIdentities.update(tx, row.id, {})),
    ).rejects.toThrow(RepositoryInputError);
  });

  it('refuses a verified row that is not whole, and a reason outside the list', async () => {
    const row = await identityIn(first);
    expect(
      await codeOf(
        db
          .tenant(first)
          .transaction((tx) => recipientIdentities.update(tx, row.id, { status: 'verified' })),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        admin.query(
          `update ujira.recipient_identities set failure_reason = 'the person said no' where id = $1`,
          [row.id],
        ),
      ),
    ).toBe('23514');
  });

  it('holds one verified person per principal across its projects, and frees the value once rejected', async () => {
    const nullifier = hex();
    const one = await identityIn(first);
    const other = await identityIn(second);
    await db
      .tenant(first)
      .transaction((tx) => recipientIdentities.update(tx, one.id, verified(nullifier)));
    const refused = db
      .tenant(second)
      .transaction((tx) => recipientIdentities.update(tx, other.id, verified(nullifier)));
    const error = await refused.catch((e: unknown) => e);
    expect((error as { constraint?: string }).constraint).toBe(
      'recipient_identities_verified_nullifier',
    );
    // A rejected duplicate may hold the same value; it verifies nobody.
    await db.tenant(second).transaction((tx) =>
      recipientIdentities.update(tx, other.id, {
        status: 'rejected',
        failureReason: 'duplicate_person',
        nullifierHmac: nullifier,
      }),
    );
    // Seen across the principal's projects under scope all, and not from one project.
    expect(
      await db
        .principal(second, 'app')
        .transaction((tx) => recipientIdentities.verifiedByNullifier(tx, nullifier)),
    ).toMatchObject({ id: one.id });
    expect(
      await db
        .tenant(second)
        .transaction((tx) => recipientIdentities.verifiedByNullifier(tx, nullifier)),
    ).toBeUndefined();
    // Another principal may verify the same person.
    const elsewhere = await insertTenant(admin, 'identities other');
    const theirs = await identityIn(elsewhere);
    expect(
      await db
        .tenant(elsewhere)
        .transaction((tx) => recipientIdentities.update(tx, theirs.id, verified(nullifier))),
    ).toMatchObject({ status: 'verified' });
  });

  it('lists the rows of a page of recipients, and refuses more than a page', async () => {
    const a = await identityIn(first);
    const b = await identityIn(first);
    const found = await db
      .tenant(first)
      .transaction((tx) => recipientIdentities.forRecipients(tx, [a.recipientId, b.recipientId]));
    expect(found.map((row) => row.id).sort()).toEqual([a.id, b.id].sort());
    expect(
      await db.tenant(first).transaction((tx) => recipientIdentities.forRecipients(tx, [])),
    ).toEqual([]);
    const tooMany = Array.from({ length: MAX_IDENTITY_RECIPIENTS_PER_READ + 1 }, () =>
      randomUUID(),
    );
    await expect(
      db.tenant(first).transaction((tx) => recipientIdentities.forRecipients(tx, tooMany)),
    ).rejects.toThrow(PageRequestError);
  });

  it('lets the app change only what a result changes', async () => {
    const row = await identityIn(first);
    const other = await recipientIn(first);
    for (const [column, value] of [
      ['recipient_id', other],
      ['provider', 'self'],
      ['principal_id', second.principalId],
      ['project_id', second.projectId],
    ] as const) {
      expect(
        await codeOf(
          db.tenant(first).transaction(async (tx) =>
            sql`update ujira.recipient_identities set ${sql.ref(column)} = ${value}
                 where id = ${row.id}`.execute(tx),
          ),
        ),
        column,
      ).toBe('42501');
    }
  });
});

describe('identity provider events', () => {
  it('records a delivery once, across every tenant, and never changes it', async () => {
    const row = await identityIn(first);
    const event = {
      identityId: row.id,
      provider: 'self',
      providerAccount: 'test:flow_prekyc',
      eventKey: `ver_${randomUUID()}-completed`,
      rawSha256: hex(),
    } as const;
    expect(
      await db.tenant(first).transaction((tx) => identityProviderEvents.record(tx, event)),
    ).toBe(true);
    expect(
      await db.tenant(first).transaction((tx) => identityProviderEvents.record(tx, event)),
    ).toBe(false);
    // The same key from another tenant is taken too, without revealing whose.
    const theirs = await identityIn(second);
    expect(
      await db
        .tenant(second)
        .transaction((tx) =>
          identityProviderEvents.record(tx, { ...event, identityId: theirs.id }),
        ),
    ).toBe(false);
    const stored = await db
      .tenant(first)
      .transaction((tx) => identityProviderEvents.forIdentity(tx, row.id));
    expect(stored).toEqual([expect.objectContaining({ ...event, projectId: first.projectId })]);
    expect(
      await codeOf(
        admin.query(
          `update ujira.identity_provider_events set event_key = 'x' where identity_id = $1`,
          [row.id],
        ),
      ),
    ).toBe('UJ002');
    expect(
      await codeOf(
        admin.query('delete from ujira.identity_provider_events where identity_id = $1', [row.id]),
      ),
    ).toBe('UJ002');
  });

  it('refuses a delivery for an identity in another project', async () => {
    const theirs = await identityIn(second);
    expect(
      await codeOf(
        db.tenant(first).transaction((tx) =>
          identityProviderEvents.record(tx, {
            identityId: theirs.id,
            provider: 'self',
            providerAccount: 'test:flow_prekyc',
            eventKey: `ver_${randomUUID()}-completed`,
            rawSha256: hex(),
          }),
        ),
      ),
    ).toBe('23503');
  });
});

describe('identity tenants', () => {
  it('finds the tenant of a row before any tenant is known, and nothing for an unknown id', async () => {
    const row = await identityIn(second);
    expect(await db.unscoped((tx) => identityTenants.resolve(tx, row.id))).toEqual(second);
    expect(await db.unscoped((tx) => identityTenants.resolve(tx, randomUUID()))).toBeUndefined();
  });

  it('is the only way in without a tenant: the table itself is refused', async () => {
    await identityIn(first);
    expect(
      await codeOf(
        db.unscoped((tx) => sql`select count(*) from ujira.recipient_identities`.execute(tx)),
      ),
    ).toBe('UJ001');
  });

  // The role cannot log in, so the test becomes it for one transaction, as
  // the function it owns does, and rolls the work back.
  it('runs as the token role, which reads only a row id, its tenant and its provider', async () => {
    const owner = await admin.query<{ owner: string }>(
      `select pg_get_userbyid(proowner) as owner from pg_proc
        where oid = 'ujira.recipient_identity_resolve(uuid)'::regprocedure`,
    );
    expect(owner.rows).toEqual([{ owner: 'ujira_fn_tokens' }]);
    for (const statement of [
      'select nullifier_hmac from ujira.recipient_identities',
      'select recipient_id from ujira.recipient_identities',
      'select status from ujira.recipient_identities',
      `update ujira.recipient_identities set status = 'verified'`,
      'select event_key from ujira.identity_provider_events',
    ]) {
      await admin.query('begin');
      try {
        await admin.query('set local role ujira_fn_tokens');
        expect(await codeOf(admin.query(statement)), statement).toBe('42501');
      } finally {
        await admin.query('rollback');
      }
    }
  });
});
