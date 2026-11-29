// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The embed matrix. Two principals with two projects each, every one with a
// recipient and a live embed session. Every embed method runs as A's first
// project against B's rows and A's other project, and must find nothing,
// refuse the write, or land it in A's own project.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { embedSessions, embedSettings } from '../repositories/embed-sessions.js';
import { mandates } from '../repositories/mandates.js';
import { recipients } from '../repositories/recipients.js';
import type { Schema } from '../schema.js';
import { testAccount, testAccounts, testContract, testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.embed;

interface Rows {
  readonly context: ProjectContext;
  readonly recipientId: string;
  readonly sessionId: string;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: { first: Rows; second: Rows };
let b: { first: Rows; second: Rows };

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

const hash = (): Buffer => createHash('sha256').update(randomBytes(32)).digest();

async function rows(context: ProjectContext): Promise<Rows> {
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
    const session = await embedSessions.create(tx, {
      recipientId: recipient.id,
      tokenSha256: hash(),
      lifetimeSeconds: 1800,
    });
    return { context, recipientId: recipient.id, sessionId: session.id };
  });
}

async function world(name: string) {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

const asA = async <T>(work: (tx: Kysely<Schema>) => Promise<T>): Promise<T> =>
  db.tenant(a.first.context).transaction(work);
// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

async function revokedAt(id: string): Promise<Date | null | undefined> {
  const result = await admin.query<{ revoked_at: Date | null }>(
    'select revoked_at from ujira.embed_sessions where id = $1',
    [id],
  );
  return result.rows[0]?.revoked_at;
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await world('alpha');
  b = await world('bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

const cases: Record<string, () => Promise<void>> = {
  'embedSessions.create': async () => {
    for (const other of foreign()) {
      const planted = asA(async (tx) =>
        embedSessions.create(tx, {
          recipientId: other.recipientId,
          tokenSha256: hash(),
          lifetimeSeconds: 600,
        }),
      );
      expect(await codeOf(planted)).toBe('23503');
    }
  },
  'embedSessions.get': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => embedSessions.get(tx, other.sessionId))).toBeUndefined();
    }
    expect(await asA(async (tx) => embedSessions.get(tx, a.first.sessionId))).toBeDefined();
  },
  'embedSessions.list': async () => {
    const own = await asA(async (tx) => embedSessions.list(tx, { limit: 100 }));
    const ids = new Set(own.items.map((s) => s.id));
    expect(ids.has(a.first.sessionId)).toBe(true);
    for (const other of foreign()) expect(ids.has(other.sessionId)).toBe(false);
    for (const other of foreign()) {
      const theirs = await asA(async (tx) =>
        embedSessions.list(tx, { recipientId: other.recipientId, limit: 100 }),
      );
      expect(theirs.items).toEqual([]);
    }
  },
  'embedSessions.revoke': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => embedSessions.revoke(tx, other.sessionId))).toBeUndefined();
      expect(await revokedAt(other.sessionId)).toBeNull();
    }
  },
  'embedSettings.allowedOrigins': async () => {
    await db
      .tenant(b.first.context)
      .transaction(async (tx) =>
        embedSettings.setAllowedOrigins(tx, ['https://bravo.example.com']),
      );
    expect(await asA(async (tx) => embedSettings.allowedOrigins(tx))).not.toContain(
      'https://bravo.example.com',
    );
  },
  'embedSettings.setAllowedOrigins': async () => {
    await asA(async (tx) => embedSettings.setAllowedOrigins(tx, ['https://alpha.example.com']));
    const theirs = await db
      .tenant(b.second.context)
      .transaction(async (tx) => embedSettings.allowedOrigins(tx));
    expect(theirs).not.toContain('https://alpha.example.com');
    const second = await db
      .tenant(a.second.context)
      .transaction(async (tx) => embedSettings.allowedOrigins(tx));
    expect(second).not.toContain('https://alpha.example.com');
  },
};

describe('embed across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
