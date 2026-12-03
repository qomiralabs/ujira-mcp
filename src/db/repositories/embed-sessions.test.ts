// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Embed sessions and settings against a real database, as the app and the
// worker reach them: what is stored, what the lookup finds and what the prune
// removes. That no method reaches another tenant's rows is the embed matrix
// in src/db/tenancy.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { testAccount, testAccounts, testContract, testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { embedRetention, embedSessions, embedSettings, embedTokens } from './embed-sessions.js';
import { mandates } from './mandates.js';
import { recipients } from './recipients.js';
import { RepositoryInputError } from './values.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

interface Rows {
  readonly context: ProjectContext;
  readonly recipientId: string;
  readonly sessionId: string;
  readonly hash: Buffer;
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

async function rows(context: ProjectContext): Promise<Rows> {
  const recipientId = await recipientIn(context);
  const tokenHash = hash();
  const session = await db
    .tenant(context)
    .transaction(async (tx) =>
      embedSessions.create(tx, { recipientId, tokenSha256: tokenHash, lifetimeSeconds: 1800 }),
    );
  return { context, recipientId, sessionId: session.id, hash: tokenHash };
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

describe('embed sessions', () => {
  it('stores the hash only, with an expiry counted from the database clock', async () => {
    const recipientId = await recipientIn(a.first.context);
    const tokenHash = hash();
    const made = await asA(async (tx) =>
      embedSessions.create(tx, { recipientId, tokenSha256: tokenHash, lifetimeSeconds: 1800 }),
    );
    expect(made.expiresAt.getTime() - made.createdAt.getTime()).toBe(1_800_000);
    expect(made).toMatchObject({
      recipientId,
      revokedAt: null,
      projectId: a.first.context.projectId,
    });
    const stored = await admin.query<{ token_sha256: Buffer }>(
      'select token_sha256 from ujira.embed_sessions where id = $1',
      [made.id],
    );
    expect(stored.rows[0]?.token_sha256.equals(tokenHash)).toBe(true);
  });

  it('refuses a lifetime outside 5 minutes to 7 days, here and in the row check', async () => {
    const recipientId = a.first.recipientId;
    for (const lifetimeSeconds of [299, 604_801, 1.5]) {
      await expect(
        asA(async (tx) =>
          embedSessions.create(tx, { recipientId, tokenSha256: hash(), lifetimeSeconds }),
        ),
      ).rejects.toBeInstanceOf(RepositoryInputError);
    }
    const planted = admin.query(
      `insert into ujira.embed_sessions (principal_id, project_id, recipient_id, token_sha256, expires_at)
       values ($1, $2, $3, $4, now() + interval '8 days')`,
      [a.first.context.principalId, a.first.context.projectId, recipientId, hash()],
    );
    expect(await codeOf(planted)).toBe('23514');
  });

  it('refuses one token hash twice', async () => {
    const again = asA(async (tx) =>
      embedSessions.create(tx, {
        recipientId: a.first.recipientId,
        tokenSha256: a.first.hash,
        lifetimeSeconds: 1800,
      }),
    );
    expect(await codeOf(again)).toBe('23505');
  });

  it('lists newest first, by recipient, a page at a time', async () => {
    const context = await insertTenant(admin, 'Paging');
    const recipientId = await recipientIn(context);
    const other = await recipientIn(context);
    const made: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      made.push(
        (
          await db
            .tenant(context)
            .transaction(async (tx) =>
              embedSessions.create(tx, { recipientId, tokenSha256: hash(), lifetimeSeconds: 600 }),
            )
        ).id,
      );
    }
    await db
      .tenant(context)
      .transaction(async (tx) =>
        embedSessions.create(tx, { recipientId: other, tokenSha256: hash(), lifetimeSeconds: 600 }),
      );
    const first = await db
      .tenant(context)
      .transaction(async (tx) => embedSessions.list(tx, { recipientId, limit: 2 }));
    expect(first.items.map((s) => s.id)).toEqual([made[2], made[1]]);
    expect(first.next).not.toBeNull();
    const second = await db
      .tenant(context)
      .transaction(async (tx) =>
        embedSessions.list(tx, { recipientId, limit: 2, after: first.next ?? '' }),
      );
    expect(second.items.map((s) => s.id)).toEqual([made[0]]);
    expect(second.next).toBeNull();
    const all = await db
      .tenant(context)
      .transaction(async (tx) => embedSessions.list(tx, { limit: 100 }));
    expect(all.items).toHaveLength(4);
  });

  it('revokes once: a repeat keeps the first time', async () => {
    const own = await rows(a.first.context);
    const once = await asA(async (tx) => embedSessions.revoke(tx, own.sessionId));
    expect(once?.revokedAt).toBeInstanceOf(Date);
    const twice = await asA(async (tx) => embedSessions.revoke(tx, own.sessionId));
    expect(twice?.revokedAt).toEqual(once?.revokedAt);
    expect(await asA(async (tx) => embedSessions.revoke(tx, randomUUID()))).toBeUndefined();
  });
});

describe('the embed token lookup', () => {
  it('finds a live session by its hash, whatever the tenant, with its project origins', async () => {
    await asA(async (tx) => embedSettings.setAllowedOrigins(tx, ['https://shop.example.com']));
    const found = await db.unscoped(async (tx) => embedTokens.resolve(tx, a.first.hash));
    expect(found).toEqual({
      sessionId: a.first.sessionId,
      principalId: a.first.context.principalId,
      projectId: a.first.context.projectId,
      recipientId: a.first.recipientId,
      expiresAt: expect.any(Date) as Date,
      allowedOrigins: ['https://shop.example.com'],
    });
    const other = await db.unscoped(async (tx) => embedTokens.resolve(tx, b.first.hash));
    expect(other?.allowedOrigins).toEqual([]);
  });

  it('finds nothing for an unknown, a revoked or a lapsed session', async () => {
    expect(await db.unscoped(async (tx) => embedTokens.resolve(tx, hash()))).toBeUndefined();
    const revoked = await rows(a.first.context);
    await asA(async (tx) => embedSessions.revoke(tx, revoked.sessionId));
    expect(await db.unscoped(async (tx) => embedTokens.resolve(tx, revoked.hash))).toBeUndefined();
    const lapsed = await rows(a.first.context);
    await admin.query(
      `update ujira.embed_sessions
          set created_at = now() - interval '1 hour', expires_at = now() - interval '1 minute'
        where id = $1`,
      [lapsed.sessionId],
    );
    expect(await db.unscoped(async (tx) => embedTokens.resolve(tx, lapsed.hash))).toBeUndefined();
  });
});

describe('embed settings', () => {
  it('replaces the whole list, and holds only origins as a browser sends them', async () => {
    const context = await insertTenant(admin, 'Origins');
    const run = <T>(work: (tx: Kysely<Schema>) => Promise<T>) =>
      db.tenant(context).transaction(work);
    expect(await run((tx) => embedSettings.allowedOrigins(tx))).toEqual([]);
    expect(
      await run((tx) =>
        embedSettings.setAllowedOrigins(tx, ['https://a.example.com', 'http://localhost:5173']),
      ),
    ).toEqual(['https://a.example.com', 'http://localhost:5173']);
    expect(
      await run((tx) => embedSettings.setAllowedOrigins(tx, ['https://b.example.com:8443'])),
    ).toEqual(['https://b.example.com:8443']);
    expect(await run((tx) => embedSettings.allowedOrigins(tx))).toEqual([
      'https://b.example.com:8443',
    ]);
    for (const bad of [
      'http://a.example.com',
      'https://a.example.com/',
      'https://A.example.com',
      'a b',
    ]) {
      expect(await codeOf(run((tx) => embedSettings.setAllowedOrigins(tx, [bad]))), bad).toBe(
        '23514',
      );
    }
    const eleven = Array.from({ length: 11 }, (_, i) => `https://s${String(i)}.example.com`);
    await expect(run((tx) => embedSettings.setAllowedOrigins(tx, eleven))).rejects.toBeInstanceOf(
      RepositoryInputError,
    );
  });
});

describe('the embed session prune', () => {
  // Lapsed eight days ago, past the week the prune waits.
  const lapseLongAgo = async (id: string): Promise<void> => {
    await admin.query(
      `update ujira.embed_sessions
          set created_at = now() - interval '9 days', expires_at = now() - interval '8 days'
        where id = $1`,
      [id],
    );
  };

  // Revoked nine days ago but only lapsed two days ago: the revocation is what
  // ended it, so it counts from then.
  const revokeLongAgo = async (id: string): Promise<void> => {
    await admin.query(
      `update ujira.embed_sessions
          set created_at = now() - interval '9 days',
              revoked_at = now() - interval '9 days',
              expires_at = now() - interval '2 days'
        where id = $1`,
      [id],
    );
  };

  it('removes sessions a week past their end, and nothing newer, as the worker', async () => {
    const old = await rows(a.first.context);
    const recent = await rows(a.first.context);
    const revokedLongAgo = await rows(a.first.context);
    const revokedToday = await rows(a.first.context);
    await lapseLongAgo(old.sessionId);
    await admin.query(
      `update ujira.embed_sessions
          set created_at = now() - interval '3 days', expires_at = now() - interval '2 days'
        where id = $1`,
      [recent.sessionId],
    );
    await revokeLongAgo(revokedLongAgo.sessionId);
    await asA(async (tx) => embedSessions.revoke(tx, revokedToday.sessionId));
    let removed = 0;
    for (;;) {
      const batch = await db.unscoped(
        async (tx) => embedRetention.deleteExpired(tx, 100),
        'worker',
      );
      if (batch === 0) break;
      removed += batch;
    }
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(await revokedAt(old.sessionId)).toBeUndefined();
    expect(await revokedAt(revokedLongAgo.sessionId)).toBeUndefined();
    expect(await revokedAt(recent.sessionId)).toBeNull();
    expect(await revokedAt(revokedToday.sessionId)).toBeInstanceOf(Date);
    expect(
      await codeOf(db.unscoped(async (tx) => embedRetention.deleteExpired(tx, 0), 'worker')),
    ).toBe('22023');
    // The app may not prune.
    expect(await codeOf(db.unscoped(async (tx) => embedRetention.deleteExpired(tx, 1)))).toBe(
      '42501',
    );
  });

  // The role cannot log in, so the test becomes it for one transaction, as
  // the function it owns does, and rolls the work back.
  async function asRole<T>(role: string, work: () => Promise<T>): Promise<T> {
    await admin.query('begin');
    try {
      await admin.query(`set local role ${role}`);
      return await work();
    } finally {
      await admin.query('rollback');
    }
  }

  const idsSeenBy = async (role: string): Promise<string[]> =>
    asRole(role, async () =>
      (await admin.query<{ id: string }>('select id from ujira.embed_sessions')).rows.map(
        (row) => row.id,
      ),
    );

  it('runs as a role of its own, which reaches only sessions a week past their end', async () => {
    const owner = await admin.query<{ owner: string }>(
      `select pg_get_userbyid(proowner) as owner from pg_proc
        where oid = 'ujira.embed_sessions_delete_expired(integer)'::regprocedure`,
    );
    expect(owner.rows).toEqual([{ owner: 'ujira_fn_embed_prune' }]);

    const lapsed = await rows(a.first.context);
    const revokedLongAgo = await rows(b.first.context);
    const revokedToday = await rows(a.first.context);
    const live = await rows(b.first.context);
    await lapseLongAgo(lapsed.sessionId);
    await revokeLongAgo(revokedLongAgo.sessionId);
    await asA(async (tx) => embedSessions.revoke(tx, revokedToday.sessionId));

    // Its policies, not only the function's condition, keep it to sessions a
    // week past their end, in any tenant: a live or a just revoked session is
    // not there to delete.
    const seen = await idsSeenBy('ujira_fn_embed_prune');
    expect(seen).toContain(lapsed.sessionId);
    expect(seen).toContain(revokedLongAgo.sessionId);
    expect(seen).not.toContain(revokedToday.sessionId);
    expect(seen).not.toContain(live.sessionId);
    const kept = await asRole('ujira_fn_embed_prune', async () =>
      admin.query('delete from ujira.embed_sessions where id = any($1::uuid[])', [
        [revokedToday.sessionId, live.sessionId],
      ]),
    );
    expect(kept.rowCount).toBe(0);

    // A token's hash, whose recipient it acts for, any change, and every
    // other table stay out of reach.
    for (const statement of [
      'select token_sha256 from ujira.embed_sessions',
      'select recipient_id from ujira.embed_sessions',
      'select principal_id from ujira.embed_sessions',
      'update ujira.embed_sessions set revoked_at = now()',
      'select allowed_origins from ujira.embed_settings',
      'select id from ujira.api_tokens',
      'select id from ujira.wallet_challenges',
    ]) {
      expect(
        await codeOf(asRole('ujira_fn_embed_prune', async () => admin.query(statement))),
        statement,
      ).toBe('42501');
    }

    // The token role, which ran the prune before, still reads sessions for the
    // lookup and can no longer delete one.
    expect(await idsSeenBy('ujira_fn_tokens')).toContain(live.sessionId);
    expect(
      await codeOf(
        asRole('ujira_fn_tokens', async () =>
          admin.query('delete from ujira.embed_sessions where id = $1', [lapsed.sessionId]),
        ),
      ),
    ).toBe('42501');
  });
});
