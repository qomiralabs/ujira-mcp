// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The identity matrix. Two principals with two projects each, every one with
// a saved wallet and a challenge for it. Every wallet challenge method runs as
// A's first project against B's rows and A's other project, and must find
// nothing, refuse the write, or change nothing.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import { mandates } from '../repositories/mandates.js';
import { payoutMethods, recipients } from '../repositories/recipients.js';
import { walletChallenges } from '../repositories/wallet-challenges.js';
import type { Schema } from '../schema.js';
import { testAccount, testAccounts, testContract, testHex32 } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.identity;

interface Rows {
  readonly context: ProjectContext;
  readonly methodId: string;
  readonly challengeId: string;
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

const proof = (): string => createHash('sha256').update(randomBytes(64)).digest('hex');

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
    const challenge = await walletChallenges.create(tx, {
      payoutMethodId: method.id,
      message: 'sign me',
      lifetimeSeconds: 600,
    });
    return { context, methodId: method.id, challengeId: challenge.id };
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
  b = await world('bravo');
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

const cases: Record<string, () => Promise<void>> = {
  'walletChallenges.create': async () => {
    for (const other of foreign()) {
      const planted = asA(async (tx) =>
        walletChallenges.create(tx, {
          payoutMethodId: other.methodId,
          message: 'x',
          lifetimeSeconds: 60,
        }),
      );
      expect(await codeOf(planted)).toBe('23503');
    }
  },
  'walletChallenges.get': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => walletChallenges.get(tx, other.challengeId))).toBeUndefined();
    }
    expect(await asA(async (tx) => walletChallenges.get(tx, a.first.challengeId))).toBeDefined();
  },
  'walletChallenges.consume': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => walletChallenges.consume(tx, other.challengeId, other.methodId)),
      ).toBeUndefined();
      expect((await stored(other.challengeId))?.consumed_at).toBeNull();
    }
  },
  'walletChallenges.recordProof': async () => {
    for (const other of foreign()) {
      // Spent, as a proof needs, so only the tenant can stop the write.
      await admin.query(
        'update ujira.wallet_challenges set consumed_at = now() where id = $1 and consumed_at is null',
        [other.challengeId],
      );
      expect(
        await asA(async (tx) => walletChallenges.recordProof(tx, other.challengeId, proof())),
      ).toBe(false);
      expect((await stored(other.challengeId))?.proven_at).toBeNull();
    }
  },
  'walletChallenges.accept': async () => {
    for (const other of foreign()) {
      // Proven, as acceptance needs, so only the tenant can stop the write.
      await admin.query(
        `update ujira.wallet_challenges
            set consumed_at = coalesce(consumed_at, now()),
                proof_sha256 = coalesce(proof_sha256, decode($2, 'hex')),
                proven_at = coalesce(proven_at, now())
          where id = $1`,
        [other.challengeId, proof()],
      );
      expect(await asA(async (tx) => walletChallenges.accept(tx, other.challengeId))).toBe(false);
      expect((await stored(other.challengeId))?.accepted_at).toBeNull();
    }
  },
};

describe('identity across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});
