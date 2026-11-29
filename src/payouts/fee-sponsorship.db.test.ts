// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The fee ledger the server runs on, against a real database as the role the
// API runs as: the daily cap is one total per principal across its projects,
// one per member across their principals and one for the whole service, and
// each call is its own short tenant transaction.

import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { entryPoints, members, projects, type Database, type ProjectContext } from '../db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  type TestDatabase,
} from '../db/testing/index.js';
import { databaseFeeLedger, type FeeLedger, type FeeReservation } from './fee-sponsorship.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const DAY = '2026-11-27';

let database: TestDatabase;
let db: Database;
let other: Database;
let ledger: FeeLedger;
let otherLedger: FeeLedger;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database, 4);
  other = databaseAsServiceRoles(roleUrls, database, 4);
  ledger = databaseFeeLedger(db);
  otherLedger = databaseFeeLedger(other);
});

afterAll(async () => {
  await other.close();
  await db.close();
  await database.drop();
});

const txHash = (): string => createHash('sha256').update(randomUUID()).digest('hex');

function wallet(): string {
  return `G${randomUUID().replace(/-/g, '').toUpperCase()}`;
}

interface Payer extends ProjectContext {
  readonly wallet: string;
}

async function newTenant(owner: string = wallet()): Promise<Payer> {
  const created = await db.unscoped((tx) =>
    entryPoints.createPrincipal(tx, { name: 'Tenant', projectName: 'Main', ownerWallet: owner }),
  );
  return { principalId: created.principalId, projectId: created.projectId, wallet: owner };
}

async function siblingOf(tenant: Payer): Promise<Payer> {
  const projectId = await db
    .tenant(tenant)
    .transaction((tx) => projects.create(tx, { name: 'Second' }));
  return { ...tenant, projectId };
}

const caps = { dailyCap: 1_000n, memberDailyCap: 1n << 40n, globalDailyCap: 1n << 40n };

describe('the database fee ledger', () => {
  it('reserves, settles and releases, with one cap across every project of a principal', async () => {
    const main = await newTenant();
    const second = await siblingOf(main);
    const reserve = (tenant: Payer, innerTxHash: string, maxFee: bigint) =>
      ledger.reserve(tenant, {
        innerTxHash,
        day: DAY,
        maxFee,
        ...caps,
        memberWallet: tenant.wallet,
      });

    const first = txHash();
    expect(await reserve(main, first, 600n)).toEqual({ kind: 'reserved', used: 600n });
    expect(await reserve(second, txHash(), 500n)).toEqual({
      kind: 'capped',
      cap: 'principal',
      used: 600n,
    });
    expect(await ledger.settle(main, { innerTxHash: first, charged: 100n })).toBe(true);
    expect(await reserve(second, txHash(), 500n)).toEqual({ kind: 'reserved', used: 600n });

    const refused = txHash();
    expect(await reserve(second, refused, 400n)).toEqual({ kind: 'reserved', used: 1_000n });
    expect(await ledger.release(second, { innerTxHash: refused })).toBe(true);
    expect(await reserve(main, txHash(), 400n)).toEqual({ kind: 'reserved', used: 1_000n });

    const stranger = await newTenant();
    expect(await reserve(stranger, txHash(), 1_000n)).toEqual({ kind: 'reserved', used: 1_000n });
  });

  it('holds a wallet that made several principals to one member cap, however the calls race', async () => {
    const owner = wallet();
    // Three principals of one wallet, as one person signing up three times would make.
    const payers = [await newTenant(owner), await newTenant(owner), await newTenant(owner)];
    const day = '2030-06-01';
    const results = await Promise.all(
      Array.from({ length: 12 }, async (_unused, index): Promise<FeeReservation> => {
        const payer = payers[index % 3];
        if (payer === undefined) throw new Error('three payers');
        return (index % 2 === 0 ? ledger : otherLedger).reserve(payer, {
          innerTxHash: txHash(),
          day,
          maxFee: 400n,
          // Each principal could take all twelve on its own cap.
          dailyCap: 1_000_000n,
          memberWallet: owner,
          memberDailyCap: 1_000n,
          globalDailyCap: 1n << 40n,
        });
      }),
    );
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(2);
    expect(results.filter((r) => r.kind === 'capped' && r.cap === 'member')).toHaveLength(10);
  });

  it('holds everyone together to the global cap, however the calls race', async () => {
    const payers = await Promise.all(Array.from({ length: 5 }, async () => newTenant()));
    const day = '2030-06-02';
    const results = await Promise.all(
      Array.from({ length: 15 }, async (_unused, index): Promise<FeeReservation> => {
        const payer = payers[index % 5];
        if (payer === undefined) throw new Error('five payers');
        return (index % 2 === 0 ? ledger : otherLedger).reserve(payer, {
          innerTxHash: txHash(),
          day,
          maxFee: 300n,
          dailyCap: 1_000_000n,
          memberWallet: payer.wallet,
          memberDailyCap: 1_000_000n,
          globalDailyCap: 1_000n,
        });
      }),
    );
    expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(3);
    expect(results.filter((r) => r.kind === 'capped' && r.cap === 'global')).toHaveLength(12);
  });

  it('charges a member added to the principal on their own total', async () => {
    const owner = await newTenant();
    const colleague = wallet();
    await db
      .tenant(owner)
      .transaction((tx) => members.add(tx, { walletAddress: colleague, role: 'admin' }));
    const day = '2030-06-03';
    const reserve = (from: string) =>
      ledger.reserve(owner, {
        innerTxHash: txHash(),
        day,
        maxFee: 600n,
        dailyCap: 1_000_000n,
        memberWallet: from,
        memberDailyCap: 1_000n,
        globalDailyCap: 1n << 40n,
      });
    expect((await reserve(owner.wallet)).kind).toBe('reserved');
    expect(await reserve(owner.wallet)).toMatchObject({ kind: 'capped', cap: 'member' });
    expect((await reserve(colleague)).kind).toBe('reserved');
  });
});
