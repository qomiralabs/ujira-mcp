// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Wallet challenges against a real database, as the app and the worker reach
// them: a challenge spends once, records one proof, is accepted once, keeps
// its history, and is pruned only when it never proved anything. That no
// method reaches another tenant's rows is src/db/tenancy/identity.test.ts.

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
import { mandates } from './mandates.js';
import { payoutMethods, recipients } from './recipients.js';
import { RepositoryInputError } from './values.js';
import { walletChallengeRetention, walletChallenges } from './wallet-challenges.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

interface Rows {
  readonly context: ProjectContext;
  readonly methodId: string;
  readonly challengeId: string;
}

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let a: { first: Rows; second: Rows };

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

const proof = (): string => createHash('sha256').update(randomBytes(64)).digest('hex');

async function methodIn(context: ProjectContext): Promise<string> {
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
    const method = await payoutMethods.addWallet(
      tx,
      {
        recipientId: recipient.id,
        destination: testAccount(),
        destinationCheck: { receivable: true },
        verified: false,
        addedBy: 'owner',
      },
      testAccounts,
    );
    return method.id;
  });
}

async function challengeFor(context: ProjectContext, methodId: string): Promise<string> {
  const made = await db.tenant(context).transaction(async (tx) =>
    walletChallenges.create(tx, {
      payoutMethodId: methodId,
      message: 'sign me',
      lifetimeSeconds: 600,
    }),
  );
  return made.id;
}

async function rows(context: ProjectContext): Promise<Rows> {
  const methodId = await methodIn(context);
  return { context, methodId, challengeId: await challengeFor(context, methodId) };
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

interface Stored {
  consumed_at: Date | null;
  proven_at: Date | null;
  accepted_at: Date | null;
}

async function stored(id: string): Promise<Stored | undefined> {
  const result = await admin.query<Stored>(
    'select consumed_at, proven_at, accepted_at from ujira.wallet_challenges where id = $1',
    [id],
  );
  return result.rows[0];
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database);
  a = await world('alpha');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('wallet challenges', () => {
  it('keeps the text it issued, with an expiry counted from the database clock', async () => {
    const made = await asA(async (tx) =>
      walletChallenges.create(tx, {
        payoutMethodId: a.first.methodId,
        message: 'line one\nline two',
        lifetimeSeconds: 600,
      }),
    );
    expect(made.expiresAt.getTime() - made.createdAt.getTime()).toBe(600_000);
    expect(made).toMatchObject({
      projectId: a.first.context.projectId,
      payoutMethodId: a.first.methodId,
      message: 'line one\nline two',
      consumedAt: null,
      proofSha256: null,
      provenAt: null,
      acceptedAt: null,
    });
    expect(await asA(async (tx) => walletChallenges.get(tx, made.id))).toEqual(made);
  });

  it('refuses a lifetime past ten minutes or a message out of bounds, here and in the row check', async () => {
    for (const input of [
      { lifetimeSeconds: 0, message: 'x' },
      { lifetimeSeconds: 601, message: 'x' },
      { lifetimeSeconds: 1.5, message: 'x' },
      { lifetimeSeconds: 60, message: '' },
      { lifetimeSeconds: 60, message: 'x'.repeat(1025) },
    ]) {
      await expect(
        asA(async (tx) =>
          walletChallenges.create(tx, { payoutMethodId: a.first.methodId, ...input }),
        ),
      ).rejects.toBeInstanceOf(RepositoryInputError);
    }
    const planted = admin.query(
      `insert into ujira.wallet_challenges (principal_id, project_id, payout_method_id, message, expires_at)
       values ($1, $2, $3, 'x', now() + interval '11 minutes')`,
      [a.first.context.principalId, a.first.context.projectId, a.first.methodId],
    );
    expect(await codeOf(planted)).toBe('23514');
  });

  it('spends once, for its own method only, and says whether it was still live', async () => {
    const own = await rows(a.first.context);
    expect(
      await asA(async (tx) => walletChallenges.consume(tx, own.challengeId, a.first.methodId)),
    ).toBeUndefined();
    expect(
      await asA(async (tx) => walletChallenges.consume(tx, own.challengeId, own.methodId)),
    ).toEqual({ message: 'sign me', live: true });
    expect(
      await asA(async (tx) => walletChallenges.consume(tx, own.challengeId, own.methodId)),
    ).toBeUndefined();
    expect(
      await asA(async (tx) => walletChallenges.consume(tx, randomUUID(), own.methodId)),
    ).toBeUndefined();

    const lapsed = await challengeFor(a.first.context, own.methodId);
    await admin.query(
      `update ujira.wallet_challenges
          set created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes'
        where id = $1`,
      [lapsed],
    );
    expect(await asA(async (tx) => walletChallenges.consume(tx, lapsed, own.methodId))).toEqual({
      message: 'sign me',
      live: false,
    });
  });

  it('records one proof, only once spent, and accepts it once', async () => {
    const own = await rows(a.first.context);
    const hash = proof();
    expect(await asA(async (tx) => walletChallenges.recordProof(tx, own.challengeId, hash))).toBe(
      false,
    );
    expect(await asA(async (tx) => walletChallenges.accept(tx, own.challengeId))).toBe(false);
    await asA(async (tx) => walletChallenges.consume(tx, own.challengeId, own.methodId));
    expect(await asA(async (tx) => walletChallenges.recordProof(tx, own.challengeId, hash))).toBe(
      true,
    );
    expect(
      await asA(async (tx) => walletChallenges.recordProof(tx, own.challengeId, proof())),
    ).toBe(false);
    expect(await asA(async (tx) => walletChallenges.accept(tx, own.challengeId))).toBe(true);
    expect(await asA(async (tx) => walletChallenges.accept(tx, own.challengeId))).toBe(false);
    const found = await asA(async (tx) => walletChallenges.get(tx, own.challengeId));
    expect(found?.proofSha256).toBe(hash);
    expect(found?.provenAt).toBeInstanceOf(Date);
    expect(found?.acceptedAt).toBeInstanceOf(Date);
  });

  it('keeps when it was spent, proven and accepted, even against a direct update', async () => {
    const own = await rows(a.first.context);
    await asA(async (tx) => walletChallenges.consume(tx, own.challengeId, own.methodId));
    await asA(async (tx) => walletChallenges.recordProof(tx, own.challengeId, proof()));
    await asA(async (tx) => walletChallenges.accept(tx, own.challengeId));
    for (const column of ['consumed_at', 'proven_at', 'accepted_at']) {
      const rewritten = admin.query(
        `update ujira.wallet_challenges set ${column} = null where id = $1`,
        [own.challengeId],
      );
      expect(await codeOf(rewritten), column).toBe('UJ006');
    }
    const swapped = admin.query(
      `update ujira.wallet_challenges set proof_sha256 = decode($2, 'hex') where id = $1`,
      [own.challengeId, proof()],
    );
    expect(await codeOf(swapped)).toBe('UJ006');
    // The app holds no right to change what a challenge says or whose it is.
    expect(
      await codeOf(
        asA(async (tx) =>
          tx
            .updateTable('ujira.wallet_challenges')
            .set({ message: 'other' })
            .where('id', '=', own.challengeId)
            .execute(),
        ),
      ),
    ).toBe('42501');
  });

  it('refuses a proof that is not 32 bytes of hex', async () => {
    await expect(
      asA(async (tx) => walletChallenges.recordProof(tx, a.first.challengeId, 'nothex')),
    ).rejects.toBeInstanceOf(RepositoryInputError);
  });
});

describe('the wallet challenge prune', () => {
  it('removes lapsed challenges that proved nothing, and keeps the proofs, as the worker', async () => {
    const own = await rows(a.first.context);
    const old = await challengeFor(a.first.context, own.methodId);
    const accepted = await challengeFor(a.first.context, own.methodId);
    const recent = await challengeFor(a.first.context, own.methodId);
    await asA(async (tx) => walletChallenges.consume(tx, accepted, own.methodId));
    await asA(async (tx) => walletChallenges.recordProof(tx, accepted, proof()));
    await asA(async (tx) => walletChallenges.accept(tx, accepted));
    await admin.query(
      `update ujira.wallet_challenges
          set created_at = now() - interval '3 days' - interval '5 minutes',
              expires_at = now() - interval '3 days'
        where id = any($1::uuid[])`,
      [[old, accepted]],
    );
    await admin.query(
      `update ujira.wallet_challenges
          set created_at = now() - interval '1 day' - interval '5 minutes',
              expires_at = now() - interval '1 day'
        where id = $1`,
      [recent],
    );
    let removed = 0;
    for (;;) {
      const batch = await db.unscoped(
        async (tx) => walletChallengeRetention.deleteExpired(tx, 100),
        'worker',
      );
      if (batch === 0) break;
      removed += batch;
    }
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await stored(old)).toBeUndefined();
    expect(await stored(accepted)).toBeDefined();
    expect(await stored(recent)).toBeDefined();
    expect(
      await codeOf(
        db.unscoped(async (tx) => walletChallengeRetention.deleteExpired(tx, 0), 'worker'),
      ),
    ).toBe('22023');
    // The app may not prune.
    expect(
      await codeOf(db.unscoped(async (tx) => walletChallengeRetention.deleteExpired(tx, 1))),
    ).toBe('42501');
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
      (await admin.query<{ id: string }>('select id from ujira.wallet_challenges')).rows.map(
        (row) => row.id,
      ),
    );

  it('runs as a role of its own, which reaches only lapsed challenges that proved nothing', async () => {
    const owner = await admin.query<{ owner: string }>(
      `select pg_get_userbyid(proowner) as owner from pg_proc
        where oid = 'ujira.wallet_challenges_delete_expired(integer)'::regprocedure`,
    );
    expect(owner.rows).toEqual([{ owner: 'ujira_fn_wallet_prune' }]);

    const own = await rows(a.first.context);
    const lapsed = await challengeFor(a.first.context, own.methodId);
    const accepted = await challengeFor(a.first.context, own.methodId);
    const live = await challengeFor(a.first.context, own.methodId);
    await asA(async (tx) => walletChallenges.consume(tx, accepted, own.methodId));
    await asA(async (tx) => walletChallenges.recordProof(tx, accepted, proof()));
    await asA(async (tx) => walletChallenges.accept(tx, accepted));
    await admin.query(
      `update ujira.wallet_challenges
          set created_at = now() - interval '3 days' - interval '5 minutes',
              expires_at = now() - interval '3 days'
        where id = any($1::uuid[])`,
      [[lapsed, accepted]],
    );

    // Its policies, not only the function's condition, keep it to rows past
    // their window: a proof and a live challenge are not there to delete.
    const seen = await idsSeenBy('ujira_fn_wallet_prune');
    expect(seen).toContain(lapsed);
    expect(seen).not.toContain(accepted);
    expect(seen).not.toContain(live);
    const kept = await asRole('ujira_fn_wallet_prune', async () =>
      admin.query('delete from ujira.wallet_challenges where id = any($1::uuid[])', [
        [accepted, live],
      ]),
    );
    expect(kept.rowCount).toBe(0);

    // What a challenge says, any other change, and every other table stay out of reach.
    for (const statement of [
      'select message from ujira.wallet_challenges',
      'select proof_sha256 from ujira.wallet_challenges',
      'update ujira.wallet_challenges set consumed_at = now()',
      'select id from ujira.api_tokens',
      'select id from ujira.embed_sessions',
      'select id from ujira.payout_methods',
    ]) {
      expect(
        await codeOf(asRole('ujira_fn_wallet_prune', async () => admin.query(statement))),
        statement,
      ).toBe('42501');
    }

    // The token role, which ran the prune before, keeps nothing on the table.
    expect(await codeOf(idsSeenBy('ujira_fn_tokens'))).toBe('42501');
  });
});
