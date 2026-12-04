// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The forwarding matrix. Two principals with two projects each, every one
// with a mandate, a forwarding account and a deposit in it. Every forwarding
// method runs as A's first project against B's rows and A's other project,
// and must find nothing, refuse the write, or land it in A's own project.
// The rules the tables hold whoever writes are here too: a payment is
// recorded once across every tenant, a deposit is forwarded at most once,
// and what the chain recorded never changes.

import { createHash, randomBytes } from 'node:crypto';

import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { Database, ProjectContext } from '../database.js';
import {
  forwardingAccounts,
  forwardingDeposits,
  forwardingTargets,
  type NewForwardingDeposit,
} from '../repositories/forwarding.js';
import { mandates } from '../repositories/mandates.js';
import type { Schema } from '../schema.js';
import { testAccount, testAccounts, testContract } from '../testing/accounts.js';
import { insertProject, insertTenant } from '../testing/admin-tenants.js';
import { caseProblems } from '../testing/cross-tenant.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import { CROSS_TENANT_SUITES } from './registry.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const REPOSITORIES = CROSS_TENANT_SUITES.forwarding;
const NETWORK = 'stellar:testnet';

type Tx = Kysely<Schema>;

interface Rows {
  readonly context: ProjectContext;
  readonly mandateId: string;
  readonly accountId: string;
  readonly depositId: string;
  readonly paymentId: string;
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

const hex = (): string => createHash('sha256').update(randomBytes(32)).digest('hex');
let nextPayment = 1_000_000;
const paymentId = (): string => String((nextPayment += 1));

function deposit(
  accountId: string,
  over: Partial<NewForwardingDeposit> = {},
): NewForwardingDeposit {
  return {
    accountId,
    network: NETWORK,
    paymentId: paymentId(),
    txHash: hex(),
    sender: testAccount(),
    asset: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    amount: 250_000_000n,
    scale: 7,
    memo: { type: 'text', value: 'withdrawal 42' },
    status: 'ready',
    holdReason: null,
    receivedAt: new Date('2026-12-04T10:00:00Z'),
    ...over,
  };
}

const asWorker = <T>(context: ProjectContext, work: (tx: Tx) => Promise<T>): Promise<T> =>
  db.withTenant('worker', { ...context, scope: 'project' }, work);

async function rows(context: ProjectContext): Promise<Rows> {
  const { mandateId, accountId } = await db.tenant(context).transaction(async (tx) => {
    const mandate = await mandates.create(
      tx,
      {
        name: 'Payroll',
        network: NETWORK,
        contractAddress: testContract(),
        asset: 'USDC',
        scale: 7,
        agent: { address: testAccount() },
        principalWallet: testAccount(),
      },
      testAccounts,
    );
    const requested = await forwardingAccounts.request(tx, {
      network: NETWORK,
      mandateId: mandate.id,
      ownerWallet: mandate.principalWallet,
    });
    return { mandateId: mandate.id, accountId: requested.account.id };
  });
  const made = deposit(accountId);
  await asWorker(context, async (tx) => {
    await forwardingAccounts.recordOpening(tx, accountId, {
      address: testAccount(),
      openTxHash: hex(),
    });
    await forwardingAccounts.activate(tx, accountId);
    await forwardingDeposits.record(tx, made);
  });
  const id = await admin.query<{ id: string }>(
    'select id from ujira.forwarding_deposits where payment_id = $1',
    [made.paymentId],
  );
  const depositId = id.rows[0]?.id;
  if (depositId === undefined) throw new Error('no deposit written');
  return { context, mandateId, accountId, depositId, paymentId: made.paymentId };
}

async function world(name: string) {
  const first = await insertTenant(admin, name);
  const second = {
    principalId: first.principalId,
    projectId: await insertProject(admin, first.principalId, `${name} two`),
  };
  return { first: await rows(first), second: await rows(second) };
}

const asA = <T>(work: (tx: Tx) => Promise<T>): Promise<T> =>
  db.tenant(a.first.context).transaction(work);
const asAWorker = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => asWorker(a.first.context, work);
// The rows A must not reach: all of B's, and A's other project.
const foreign = (): readonly Rows[] => [b.first, b.second, a.second];

async function statusOf(table: string, id: string): Promise<string | undefined> {
  const result = await admin.query<{ status: string }>(
    `select status from ujira.${table} where id = $1`,
    [id],
  );
  return result.rows[0]?.status;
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
  'forwardingAccounts.request': async () => {
    // A's own request finds the account it has; another tenant's mandate fails its key.
    const own = await asA(async (tx) =>
      forwardingAccounts.request(tx, {
        network: NETWORK,
        mandateId: a.first.mandateId,
        ownerWallet: testAccount(),
      }),
    );
    expect(own).toMatchObject({ created: false, account: { id: a.first.accountId } });
    const fresh = await insertProject(admin, a.first.context.principalId, 'alpha three');
    for (const other of foreign()) {
      const planted = db
        .tenant({ principalId: a.first.context.principalId, projectId: fresh })
        .transaction(async (tx) =>
          forwardingAccounts.request(tx, {
            network: NETWORK,
            mandateId: other.mandateId,
            ownerWallet: testAccount(),
          }),
        );
      expect(await codeOf(planted)).toBe('23503');
    }
  },
  'forwardingAccounts.onNetwork': async () => {
    expect((await asA(async (tx) => forwardingAccounts.onNetwork(tx, NETWORK)))?.id).toBe(
      a.first.accountId,
    );
  },
  'forwardingAccounts.byId': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => forwardingAccounts.byId(tx, other.accountId))).toBeUndefined();
    }
  },
  'forwardingAccounts.recordOpening': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          forwardingAccounts.recordOpening(tx, other.accountId, {
            address: testAccount(),
            openTxHash: hex(),
          }),
        ),
      ).toBeUndefined();
      expect(await statusOf('forwarding_accounts', other.accountId)).toBe('active');
    }
  },
  'forwardingAccounts.reopen': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) => forwardingAccounts.reopen(tx, other.accountId, hex())),
      ).toBe(false);
    }
  },
  'forwardingAccounts.activate': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) => forwardingAccounts.activate(tx, other.accountId)),
      ).toBeUndefined();
    }
  },
  'forwardingAccounts.fail': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          forwardingAccounts.fail(tx, other.accountId, ['extra_signer']),
        ),
      ).toBeUndefined();
      expect(await statusOf('forwarding_accounts', other.accountId)).toBe('active');
    }
  },
  'forwardingAccounts.checked': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) => forwardingAccounts.checked(tx, other.accountId, '42')),
      ).toBe(false);
    }
  },
  'forwardingDeposits.record': async () => {
    // A payment already recorded in another tenant is not recorded again here.
    for (const other of foreign()) {
      const again = await asAWorker(async (tx) =>
        forwardingDeposits.record(tx, deposit(a.first.accountId, { paymentId: other.paymentId })),
      );
      expect(again).toBe(false);
    }
    // And a deposit cannot name another tenant's account.
    for (const other of foreign()) {
      const planted = asAWorker(async (tx) =>
        forwardingDeposits.record(tx, deposit(other.accountId)),
      );
      expect(await codeOf(planted)).toBe('23503');
    }
  },
  'forwardingDeposits.byId': async () => {
    for (const other of foreign()) {
      expect(await asA(async (tx) => forwardingDeposits.byId(tx, other.depositId))).toBeUndefined();
    }
    expect(await asA(async (tx) => forwardingDeposits.byId(tx, a.first.depositId))).toBeDefined();
  },
  'forwardingDeposits.page': async () => {
    const ids = new Set(
      (await asA(async (tx) => forwardingDeposits.page(tx, { limit: 100 }))).map((d) => d.id),
    );
    expect(ids.has(a.first.depositId)).toBe(true);
    for (const other of foreign()) expect(ids.has(other.depositId)).toBe(false);
  },
  'forwardingDeposits.submitted': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) => forwardingDeposits.submitted(tx, other.accountId, 100)),
      ).toEqual([]);
    }
  },
  'forwardingDeposits.prepare': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) =>
          forwardingDeposits.prepare(tx, other.depositId, {
            envelope: 'AAAAAgAAAAB=',
            expiresAt: new Date(Date.now() + 300_000),
          }),
        ),
      ).toBeUndefined();
    }
  },
  'forwardingDeposits.submit': async () => {
    for (const other of foreign()) {
      expect(
        await asA(async (tx) => forwardingDeposits.submit(tx, other.depositId, hex())),
      ).toBeUndefined();
      expect(await statusOf('forwarding_deposits', other.depositId)).toBe('ready');
    }
  },
  'forwardingDeposits.settle': async () => {
    for (const other of foreign()) {
      expect(
        await asAWorker(async (tx) =>
          forwardingDeposits.settle(tx, other.depositId, hex(), 'forwarded'),
        ),
      ).toBeUndefined();
    }
  },
};

describe('forwarding across tenants', () => {
  it('has a case for every repository method, and no case without one', () => {
    expect(caseProblems(REPOSITORIES, Object.keys(cases))).toEqual([]);
  });

  it.each(Object.keys(cases))('%s cannot reach another tenant', async (name) => {
    const run = cases[name];
    if (run === undefined) throw new Error(`no case named ${name}`);
    await run();
  });
});

describe('what the forwarding tables hold whoever writes', () => {
  it('records a payment once however often it is read', async () => {
    const once = deposit(a.first.accountId);
    expect(await asAWorker(async (tx) => forwardingDeposits.record(tx, once))).toBe(true);
    expect(await asAWorker(async (tx) => forwardingDeposits.record(tx, once))).toBe(false);
    expect(
      await asAWorker(async (tx) =>
        forwardingDeposits.record(tx, { ...once, txHash: hex(), amount: 1n }),
      ),
    ).toBe(false);
    const count = await admin.query<{ n: string }>(
      'select count(*)::text as n from ujira.forwarding_deposits where payment_id = $1',
      [once.paymentId],
    );
    expect(count.rows[0]?.n).toBe('1');
  });

  it('forwards a deposit at most once, and only a forward shown not to land frees it again', async () => {
    const made = deposit(a.first.accountId);
    await asAWorker(async (tx) => forwardingDeposits.record(tx, made));
    const id = (
      await admin.query<{ id: string }>(
        'select id from ujira.forwarding_deposits where payment_id = $1',
        [made.paymentId],
      )
    ).rows[0]?.id;
    if (id === undefined) throw new Error('no deposit');
    const first = hex();
    expect((await asA(async (tx) => forwardingDeposits.submit(tx, id, first)))?.status).toBe(
      'submitted',
    );
    // A second send, racing or replayed, finds it no longer ready.
    expect(await asA(async (tx) => forwardingDeposits.submit(tx, id, hex()))).toBeUndefined();
    // Settling names the forward; another hash moves nothing.
    expect(
      await asAWorker(async (tx) => forwardingDeposits.settle(tx, id, hex(), 'ready')),
    ).toBeUndefined();
    const back = await asAWorker(async (tx) => forwardingDeposits.settle(tx, id, first, 'ready'));
    expect(back).toMatchObject({ status: 'ready', forwardTxHash: null, submittedAt: null });
    const second = hex();
    await asA(async (tx) => forwardingDeposits.submit(tx, id, second));
    const done = await asAWorker(async (tx) =>
      forwardingDeposits.settle(tx, id, second, 'forwarded'),
    );
    expect(done?.forwardedAt).toBeInstanceOf(Date);
    // Forwarded is final, and a forward hash names one deposit.
    expect(
      await codeOf(
        admin.query(`update ujira.forwarding_deposits set status = 'ready' where id = $1`, [id]),
      ),
    ).toBe('UJ002');
    const other = deposit(a.first.accountId);
    await asAWorker(async (tx) => forwardingDeposits.record(tx, other));
    const otherId = (
      await admin.query<{ id: string }>(
        'select id from ujira.forwarding_deposits where payment_id = $1',
        [other.paymentId],
      )
    ).rows[0]?.id;
    if (otherId === undefined) throw new Error('no deposit');
    expect(await codeOf(asA(async (tx) => forwardingDeposits.submit(tx, otherId, second)))).toBe(
      '23505',
    );
  });

  it('never forwards a held deposit, and keeps what the chain recorded', async () => {
    const held = deposit(a.first.accountId, {
      asset: 'native',
      status: 'held',
      holdReason: 'wrong_asset',
    });
    await asAWorker(async (tx) => forwardingDeposits.record(tx, held));
    const id = (
      await admin.query<{ id: string }>(
        'select id from ujira.forwarding_deposits where payment_id = $1',
        [held.paymentId],
      )
    ).rows[0]?.id;
    if (id === undefined) throw new Error('no deposit');
    expect(await asA(async (tx) => forwardingDeposits.submit(tx, id, hex()))).toBeUndefined();
    expect(
      await codeOf(
        admin.query(`update ujira.forwarding_deposits set amount = 1 where payment_id = $1`, [
          a.first.paymentId,
        ]),
      ),
    ).toBe('UJ002');
    // Written only ready or held, whoever writes it.
    expect(
      await codeOf(
        asAWorker(async (tx) =>
          tx
            .insertInto('ujira.forwarding_deposits')
            .values({
              principal_id: a.first.context.principalId,
              project_id: a.first.context.projectId,
              account_id: a.first.accountId,
              network: NETWORK,
              chain: 'stellar',
              payment_id: paymentId(),
              tx_hash: Buffer.from(hex(), 'hex'),
              sender: testAccount(),
              asset: 'native',
              amount: '5',
              scale: 7,
              memo_type: null,
              memo: null,
              status: 'forwarded',
              hold_reason: null,
              received_at: new Date(),
            })
            .execute(),
        ),
      ),
    ).not.toBeUndefined();
  });

  it('keeps one account per project, and its address once it is active', async () => {
    expect(
      await codeOf(
        admin.query(`update ujira.forwarding_accounts set address = $2 where id = $1`, [
          a.first.accountId,
          testAccount(),
        ]),
      ),
    ).toBe('UJ002');
    expect(
      await codeOf(
        admin.query(
          `insert into ujira.forwarding_accounts
             (principal_id, project_id, network, chain, mandate_id, owner_wallet)
           values ($1, $2, $3, 'stellar', $4, $5)`,
          [
            a.first.context.principalId,
            a.first.context.projectId,
            NETWORK,
            a.first.mandateId,
            testAccount(),
          ],
        ),
      ),
    ).toBe('23505');
  });

  it('lets only the worker sweep list the accounts with work, by id alone', async () => {
    const targets = await db.unscoped(async (tx) => forwardingTargets.page(tx, 500), 'worker');
    const ids = new Set(targets.map((t) => t.accountId));
    for (const r of [a.first, a.second, b.first, b.second]) expect(ids.has(r.accountId)).toBe(true);
    expect(await codeOf(db.unscoped(async (tx) => forwardingTargets.page(tx, 10), 'app'))).toBe(
      '42501',
    );
  });
});
