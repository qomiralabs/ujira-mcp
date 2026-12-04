// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Fee terms and fee legs against a real database: versions are the
// database's own, terms never change and never start in the past, and a fee
// leg is held to the same arithmetic the code uses, so the code and the
// database cannot disagree on a unit. Fees are charged here on a pubnet
// mandate, since testnet takes none.

import fc from 'fast-check';
import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { InvalidLegsError } from '../../payouts/errors.js';
import { computeFee, feeCap, type FeeTerms } from '../../payouts/fees.js';
import type { Database } from '../database.js';
import type { Schema } from '../schema.js';
import { insertTenant } from '../testing/admin-tenants.js';
import { databaseAsServiceRoles } from '../testing/databases.js';
import { createTestDatabase, type TestDatabase } from '../testing/harness.js';
import {
  TESTNET,
  newPayout,
  payoutWorld,
  usdc,
  type PayoutWorld,
} from '../testing/payout-fixture.js';
import { feeTerms, type NewFeeTerms } from './fee-terms.js';
import { unwiredJobQueue } from './payout-jobs.js';
import { payoutViews } from './payout-views.js';
import { payouts, type NewPayout } from './payouts.js';
import { receipts } from './receipts.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');
const PUBNET = 'stellar:pubnet';
const UNIT = 10_000_000n;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;
let world: PayoutWorld;

const asApp = async <T>(work: (tx: Tx) => Promise<T>): Promise<T> =>
  db.tenant(world.context).transaction(work);

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

const standard = (over: Partial<NewFeeTerms> = {}): NewFeeTerms => ({
  network: PUBNET,
  rateBps: 90,
  minimum: usdc(0n),
  maximum: null,
  ...over,
});

const record = (input: NewFeeTerms = standard()) => asApp((tx) => feeTerms.record(tx, input));

// The payout the code would write: its fee and fee leg worked out by computeFee.
function charged(terms: FeeTerms, amount: bigint, cap: number | null): NewPayout {
  const fee = computeFee(usdc(amount), terms, cap);
  if (fee.bound === null) throw new Error('terms always decide a bound');
  return newPayout(world, {
    amount: usdc(amount),
    fee: fee.amount,
    feeLeg: { termsId: terms.id, amount: fee.amount, bound: fee.bound, mandateMaxFeeBps: cap },
    legs: [{ payoutMethodId: world.methodId, amount: usdc(amount), fee: fee.amount }],
  });
}

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 3);
});

beforeEach(async () => {
  world = await payoutWorld(db, await insertTenant(admin, 'Acme'), { network: PUBNET });
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('fee terms', () => {
  it('numbers each version per token, and takes the newest one that has started', async () => {
    expect(await asApp((tx) => feeTerms.current(tx, PUBNET, 'USDC'))).toBeUndefined();
    const first = await record();
    const second = await record(standard({ rateBps: 70 }));
    const later = await record(
      standard({ rateBps: 50, validFrom: new Date(Date.now() + 86_400_000) }),
    );
    expect([first.version, second.version, later.version]).toEqual([1, 2, 3]);
    const current = await asApp((tx) => feeTerms.current(tx, PUBNET, 'USDC'));
    expect(current).toEqual(second);
    const tomorrow = await asApp((tx) =>
      feeTerms.current(tx, PUBNET, 'USDC', new Date(Date.now() + 2 * 86_400_000)),
    );
    expect(tomorrow?.id).toBe(later.id);
    expect((await asApp((tx) => feeTerms.list(tx))).map((t) => t.version)).toEqual([3, 2, 1]);
  });

  it('keeps a minimum and maximum in the token minor units', async () => {
    const written = await record(standard({ minimum: usdc(UNIT / 10n), maximum: usdc(5n * UNIT) }));
    expect(written.minimum).toEqual(usdc(UNIT / 10n));
    expect(written.maximum).toEqual(usdc(5n * UNIT));
  });

  it('refuses terms that start before they are written', async () => {
    expect(await codeOf(record(standard({ validFrom: new Date(Date.now() - 60_000) })))).toBe(
      '23514',
    );
  });

  it('takes no fee on testnet: only zero terms are written there', async () => {
    expect(await codeOf(record(standard({ network: TESTNET })))).toBe('23514');
    expect(
      await codeOf(record(standard({ network: TESTNET, rateBps: 0, minimum: usdc(1n) }))),
    ).toBe('23514');
    expect((await record(standard({ network: TESTNET, rateBps: 0 }))).rateBps).toBe(0);
  });

  it('refuses a rate above the contract ceiling and a maximum below the minimum, before SQL', async () => {
    await expect(record(standard({ rateBps: 101 }))).rejects.toThrow(RepositoryInputError);
    await expect(record(standard({ minimum: usdc(2n), maximum: usdc(1n) }))).rejects.toThrow(
      RepositoryInputError,
    );
    await expect(record(standard({ reference: 'has space' }))).rejects.toThrow(
      RepositoryInputError,
    );
  });

  it('is append only, to everyone', async () => {
    const written = await record();
    expect(
      await codeOf(
        admin.query('update ujira.fee_terms set rate_bps = 10 where id = $1', [written.id]),
      ),
    ).toBe('UJ002');
    expect(
      await codeOf(admin.query('delete from ujira.fee_terms where id = $1', [written.id])),
    ).toBe('UJ002');
  });
});

describe('fee legs', () => {
  it('writes the fee with its payout, its leg shares and its terms, and reads them back', async () => {
    const terms = await record(standard({ minimum: usdc(1_000n) }));
    const input = charged(terms, 10n * UNIT, 100);
    const created = await asApp((tx) => payouts.create(tx, input, unwiredJobQueue));
    expect(created.payout.fee).toEqual(usdc(900_000n));
    expect(created.legs[0]?.fee).toEqual(usdc(900_000n));
    expect(created.feeLeg).toMatchObject({
      termsId: terms.id,
      termsVersion: 1,
      rateBps: 90,
      amount: usdc(900_000n),
      bound: 'rate',
      mandateMaxFeeBps: 100,
    });
    const view = await asApp((tx) => payoutViews.get(tx, created.payout.id));
    expect(view?.feeLeg).toEqual(created.feeLeg);
    // A retry answers the same fee, whatever the terms are now.
    await record(standard({ rateBps: 10 }));
    const again = await asApp((tx) => payouts.create(tx, input, unwiredJobQueue));
    expect(again.created).toBe(false);
    expect(again.feeLeg).toEqual(created.feeLeg);
  });

  it('puts the fee and its terms on the receipt', async () => {
    const terms = await record();
    const created = await asApp((tx) =>
      payouts.create(tx, charged(terms, 10n * UNIT, 50), unwiredJobQueue),
    );
    await db.withTenant('worker', { ...world.context, scope: 'project' }, async (tx) => {
      await payouts.transition(tx, created.payout.id, { from: 'queued', to: 'failed' });
      await receipts.issue(tx, created.payout.id, null);
    });
    const [detail] = await asApp(async (tx) => {
      const receipt = await receipts.forPayout(tx, created.payout.id);
      if (receipt === undefined) throw new Error('no receipt');
      return receipts.details(tx, [receipt]);
    });
    expect(detail?.receipt.fee).toEqual(usdc(feeCap(10n * UNIT, 50)));
    expect(detail?.feeTerms).toEqual({ termsVersion: 1, rateBps: 90, bound: 'mandate_cap' });
  });

  it('refuses a fee leg that disagrees with its terms, by a unit or by the rule', async () => {
    // 10 USDC at 90 bps is 900000, raised to a 950000 minimum, under the
    // mandate's 100 bps cap of 1000000.
    const terms = await record(standard({ minimum: usdc(950_000n) }));
    const right = charged(terms, 10n * UNIT, 100);
    const leg = right.feeLeg;
    if (leg === undefined) throw new Error('fixture');
    const off = (amount: bigint, bound = leg.bound): NewPayout => ({
      ...right,
      fee: usdc(amount),
      feeLeg: { ...leg, amount: usdc(amount), bound },
      legs: [{ payoutMethodId: world.methodId, amount: usdc(10n * UNIT), fee: usdc(amount) }],
    });
    const write = (input: NewPayout) => asApp((tx) => payouts.create(tx, input, unwiredJobQueue));
    expect(leg).toMatchObject({ amount: usdc(950_000n), bound: 'minimum' });
    expect(await codeOf(write(off(950_001n)))).toBe('UJ005');
    expect(await codeOf(write(off(949_999n)))).toBe('UJ005');
    expect(await codeOf(write(off(950_000n, 'rate')))).toBe('UJ005');
    expect((await write(right)).payout.fee).toEqual(usdc(950_000n));
  });

  it('refuses a payout fee with no fee leg, in the code and at commit', async () => {
    const terms = await record();
    const right = charged(terms, 10n * UNIT, 100);
    const { feeLeg, ...bare } = right;
    expect(feeLeg).toBeDefined();
    await expect(asApp((tx) => payouts.create(tx, bare, unwiredJobQueue))).rejects.toThrow(
      InvalidLegsError,
    );
    // Past the repository: a payout and a leg that charge a fee, with no fee
    // leg, are refused when the transaction commits.
    const raw = asApp(async (tx) => {
      const row = await tx
        .insertInto('ujira.payouts')
        .values({
          principal_id: world.context.principalId,
          project_id: world.context.projectId,
          idempotency_key: 'raw-fee-no-leg',
          request_hash: Buffer.alloc(32, 1),
          mandate_id: world.mandateId,
          recipient_id: world.recipientId,
          task_id: 'raw-fee-no-leg',
          onchain_payout_id: Buffer.alloc(32, 2),
          network: PUBNET,
          chain: 'stellar',
          amount: '100000000',
          fee_amount: '900000',
          asset: 'USDC',
          scale: 7,
          metadata: '{}',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const method = await tx
        .selectFrom('ujira.payout_methods')
        .select(['method', 'destination_address'])
        .where('id', '=', world.methodId)
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('ujira.payout_legs')
        .values({
          principal_id: world.context.principalId,
          project_id: world.context.projectId,
          payout_id: row.id,
          recipient_id: world.recipientId,
          leg_index: 0,
          payout_method_id: world.methodId,
          method: method.method,
          destination_address: method.destination_address,
          network: PUBNET,
          chain: 'stellar',
          asset: 'USDC',
          scale: 7,
          amount: '100000000',
          fee_amount: '900000',
        })
        .execute();
    });
    expect(await codeOf(raw)).toBe('UJ005');
  });

  it('agrees with the code on every total, rate, minimum, maximum and cap', async () => {
    const termsArb = fc.record({
      rateBps: fc.integer({ min: 1, max: 100 }),
      minimum: fc.bigInt({ min: 0n, max: 10n ** 9n }),
      span: fc.option(fc.bigInt({ min: 0n, max: 10n ** 9n })),
      cap: fc.option(fc.integer({ min: 0, max: 100 })),
      total: fc.oneof(
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        fc.bigInt({ min: 1n, max: 10n ** 30n }),
      ),
    });
    await fc.assert(
      fc.asyncProperty(termsArb, async ({ rateBps, minimum, span, cap, total }) => {
        const terms = await record(
          standard({
            rateBps,
            minimum: usdc(minimum),
            maximum: span === null ? null : usdc(minimum + span),
          }),
        );
        const input = charged(terms, total, cap);
        // The database works out the same fee and the same rule, and so
        // accepts the leg; one unit more is refused.
        const made = await asApp((tx) => payouts.create(tx, input, unwiredJobQueue));
        expect(made.feeLeg?.amount).toEqual(input.fee);
        const leg = input.feeLeg;
        if (leg === undefined) throw new Error('fixture');
        const over = usdc(leg.amount.amount + 1n);
        const refused = asApp((tx) =>
          payouts.create(
            tx,
            newPayout(world, {
              amount: usdc(total),
              fee: over,
              feeLeg: { ...leg, amount: over },
              legs: [{ payoutMethodId: world.methodId, amount: usdc(total), fee: over }],
            }),
            unwiredJobQueue,
          ),
        );
        expect(await codeOf(refused)).toBe('UJ005');
      }),
      { numRuns: 60 },
    );
  });
});
