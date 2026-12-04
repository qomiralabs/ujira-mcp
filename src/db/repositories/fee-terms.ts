// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Fee terms and the fee legs charged under them. Terms are append only and
// numbered by the database: a change is the next version, so a payout keeps
// the exact terms it was charged under. The terms in force for a token are
// the newest version that has started.
//
// A payout's fee leg is written with the payout, by payouts.create; here it is
// only read back, beside the terms it names.

import { sql, type Kysely } from 'kysely';

import type { TokenAmount } from '../../money/index.js';
import { FEE_BOUNDS, type FeeBound, type FeeTerms } from '../../payouts/fees.js';
import { amountParam, tokenFromRow } from '../money-mapper.js';
import type { Schema } from '../schema.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

// The same forms the columns check, so a caller gets a typed error naming the
// field instead of a constraint violation.
const NETWORK = /^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$/;
const REFERENCE = /^[A-Za-z0-9._:/#-]{1,128}$/;

/** Most versions one read of a project's terms returns. */
export const MAX_FEE_TERMS_LISTED = 100;

export interface NewFeeTerms {
  // The network the terms apply on; the amounts' chain must be its chain.
  readonly network: string;
  readonly rateBps: number;
  readonly minimum: TokenAmount;
  readonly maximum: TokenAmount | null;
  // When they start; now when absent. Never before they are written.
  readonly validFrom?: Date;
  // The agreement they come from, such as a contract or ticket reference.
  readonly reference?: string;
}

/** A payout's fee leg as recorded, with the version of the terms it names. */
export interface PayoutFeeLeg {
  readonly id: string;
  readonly payoutId: string;
  readonly termsId: string;
  readonly termsVersion: number;
  readonly rateBps: number;
  readonly amount: TokenAmount;
  readonly bound: FeeBound;
  // The mandate's max_fee_bps the fee was held to, when it was read.
  readonly mandateMaxFeeBps: number | null;
  readonly createdAt: Date;
}

/** What payouts.create writes beside a payout. */
export interface NewPayoutFeeLeg {
  readonly termsId: string;
  readonly amount: TokenAmount;
  readonly bound: FeeBound;
  readonly mandateMaxFeeBps: number | null;
}

const feeTermsColumns = [
  'id',
  'version',
  'network',
  'chain',
  'asset',
  'scale',
  'rate_bps',
  'minimum_amount',
  'maximum_amount',
  'valid_from',
] as const;

interface FeeTermsRow {
  id: string;
  version: number;
  network: string;
  chain: string;
  asset: string;
  scale: number;
  rate_bps: number;
  minimum_amount: string;
  maximum_amount: string | null;
  valid_from: Date;
}

function toTerms(row: FeeTermsRow): FeeTerms {
  const unit = { asset: row.asset, chain: row.chain, scale: row.scale };
  return {
    id: row.id,
    version: row.version,
    network: row.network,
    rateBps: row.rate_bps,
    minimum: tokenFromRow({ ...unit, amount: row.minimum_amount }),
    maximum:
      row.maximum_amount === null ? null : tokenFromRow({ ...unit, amount: row.maximum_amount }),
    validFrom: row.valid_from,
  };
}

function boundOf(value: string): FeeBound {
  const bound = FEE_BOUNDS.find((known) => known === value);
  if (bound === undefined) throw new Error('a fee leg holds a bound this code does not know');
  return bound;
}

function checkedTerms(input: NewFeeTerms): NewFeeTerms {
  if (!NETWORK.test(input.network)) throw new RepositoryInputError('network');
  if (input.minimum.chain !== input.network.split(':')[0]) {
    throw new RepositoryInputError('network');
  }
  if (!Number.isSafeInteger(input.rateBps) || input.rateBps < 0 || input.rateBps > 100) {
    throw new RepositoryInputError('rateBps');
  }
  if (input.minimum.amount < 0n) throw new RepositoryInputError('minimum');
  if (input.maximum !== null) {
    // Read as plain strings, so the check still holds once there is a second token.
    const [maxAsset, minAsset, maxChain, minChain]: string[] = [
      input.maximum.asset,
      input.minimum.asset,
      input.maximum.chain,
      input.minimum.chain,
    ];
    const same = maxAsset === minAsset && maxChain === minChain;
    if (!same || input.maximum.amount < input.minimum.amount) {
      throw new RepositoryInputError('maximum');
    }
  }
  if (input.reference !== undefined && !REFERENCE.test(input.reference)) {
    throw new RepositoryInputError('reference');
  }
  if (input.validFrom !== undefined && Number.isNaN(input.validFrom.getTime())) {
    throw new RepositoryInputError('validFrom');
  }
  return input;
}

export const feeTerms = {
  // Writes the next version. A start before now is refused by the database,
  // 23514; two writers racing for one version, 23505, and nothing is written.
  record: async (db: Tx, input: NewFeeTerms): Promise<FeeTerms> => {
    const terms = checkedTerms(input);
    const row = await db
      .insertInto('ujira.fee_terms')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        network: terms.network,
        chain: terms.minimum.chain,
        asset: terms.minimum.asset,
        scale: terms.minimum.scale,
        rate_bps: terms.rateBps,
        minimum_amount: amountParam(terms.minimum),
        maximum_amount: terms.maximum === null ? null : amountParam(terms.maximum),
        ...(terms.validFrom === undefined ? {} : { valid_from: terms.validFrom }),
        ...(terms.reference === undefined ? {} : { reference: terms.reference }),
      })
      .returning(feeTermsColumns)
      .executeTakeFirstOrThrow();
    return toTerms(row);
  },

  // The terms in force for a token at `at`, or now; undefined when none have
  // started, which means no fee.
  current: async (
    db: Tx,
    network: string,
    asset: string,
    at?: Date,
  ): Promise<FeeTerms | undefined> => {
    if (!NETWORK.test(network)) throw new RepositoryInputError('network');
    const row = await db
      .selectFrom('ujira.fee_terms')
      .select(feeTermsColumns)
      // The project's own, even when the transaction may read its siblings.
      .where('project_id', '=', CURRENT_PROJECT)
      .where('network', '=', network)
      .where('asset', '=', asset)
      .where('valid_from', '<=', at ?? sql<Date>`now()`)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row === undefined ? undefined : toTerms(row);
  },

  // Every version, the newest of each token first, including terms not yet
  // started, at most MAX_FEE_TERMS_LISTED.
  list: async (db: Tx): Promise<FeeTerms[]> => {
    const rows = await db
      .selectFrom('ujira.fee_terms')
      .select(feeTermsColumns)
      .orderBy('network')
      .orderBy('asset')
      .orderBy('version', 'desc')
      .limit(MAX_FEE_TERMS_LISTED)
      .execute();
    return rows.map(toTerms);
  },
};

// The fee legs of these payouts, by payout id. A fixed number of queries
// whatever the count, in the caller's transaction.
export async function feeLegsOf(
  db: Tx,
  payoutIds: readonly string[],
): Promise<Map<string, PayoutFeeLeg>> {
  if (payoutIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('ujira.payout_fee_legs as l')
    .innerJoin('ujira.fee_terms as t', 't.id', 'l.fee_terms_id')
    .select([
      'l.id',
      'l.payout_id',
      'l.fee_terms_id',
      't.version',
      'l.rate_bps',
      'l.chain',
      'l.asset',
      'l.scale',
      'l.amount',
      'l.bound',
      'l.mandate_max_fee_bps',
      'l.created_at',
    ])
    .where('l.payout_id', 'in', [...payoutIds])
    .execute();
  return new Map(
    rows.map((row) => [
      row.payout_id,
      {
        id: row.id,
        payoutId: row.payout_id,
        termsId: row.fee_terms_id,
        termsVersion: row.version,
        rateBps: row.rate_bps,
        amount: tokenFromRow({
          asset: row.asset,
          chain: row.chain,
          scale: row.scale,
          amount: row.amount,
        }),
        bound: boundOf(row.bound),
        mandateMaxFeeBps: row.mandate_max_fee_bps,
        createdAt: row.created_at,
      },
    ]),
  );
}

// Writes a payout's fee leg; the database checks it against its terms and
// the payout's total, UJ005, and against the payout's fee at commit.
export async function writeFeeLeg(
  db: Tx,
  payout: {
    readonly id: string;
    readonly recipient_id: string;
    readonly network: string;
    readonly chain: string;
    readonly asset: string;
    readonly scale: number;
  },
  leg: NewPayoutFeeLeg,
): Promise<PayoutFeeLeg> {
  if (
    leg.mandateMaxFeeBps !== null &&
    (!Number.isSafeInteger(leg.mandateMaxFeeBps) ||
      leg.mandateMaxFeeBps < 0 ||
      leg.mandateMaxFeeBps > 100)
  ) {
    throw new RepositoryInputError('mandateMaxFeeBps');
  }
  await db
    .insertInto('ujira.payout_fee_legs')
    .values({
      principal_id: CURRENT_PRINCIPAL,
      project_id: CURRENT_PROJECT,
      payout_id: payout.id,
      recipient_id: payout.recipient_id,
      network: payout.network,
      chain: payout.chain,
      asset: payout.asset,
      scale: payout.scale,
      fee_terms_id: leg.termsId,
      amount: amountParam(leg.amount),
      bound: leg.bound,
      mandate_max_fee_bps: leg.mandateMaxFeeBps,
    })
    .execute();
  const written = (await feeLegsOf(db, [payout.id])).get(payout.id);
  if (written === undefined) throw new Error('a fee leg was written but cannot be read');
  return written;
}

// For the cross-tenant matrix, which requires a case for each method here.
export const feeTermsRepositories = { feeTerms } as const;
