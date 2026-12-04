// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sends the transactions principals sign with the fee paid by UJIRA's fee
// sponsor, so a principal never needs XLM. Each principal may use the sponsor
// up to a daily cap, across all of its projects; each signed in member up to
// a daily cap across every principal they sign for, since one wallet can make
// several principals; and everyone together up to a daily cap for the whole
// service, so no number of wallets can drain the sponsor for everyone. The
// totals are kept in the database so every instance of the server sees the
// same ones.
//
// The fee is reserved at the fee bump's maximum before the transaction leaves
// and settled at what the network charged once it is final. A caller past any
// cap gets a refusal that says which one and when the day turns, and nothing
// is sent. The sponsor's own balance is watched by the server's alert watch,
// which writes fee_sponsor_low.

import { z } from 'zod';

import {
  type CallOptions,
  type ChainAdapter,
  type FeeBudget,
  type Hex32,
  type SigningRequest,
  type SubmitResult,
} from '../chain/adapter.js';
import { feeSponsorships, type Database, type ProjectContext } from '../db/index.js';
import { EngineError } from '../errors.js';
import { errorCode, logLine, type Log } from '../log.js';
import { FeeSponsorCapError, type FeeSponsorCapScope } from './errors.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface FeeSponsorSettings {
  /** Stroops each principal may have the sponsor pay in one UTC day. */
  readonly dailyCap: bigint;
  /** Stroops each signed in member may have it pay in one UTC day, across principals. */
  readonly memberDailyCap: bigint;
  /** Stroops the sponsor pays for everyone together in one UTC day. */
  readonly globalDailyCap: bigint;
}

// Five XLM a day covers dozens of mandate actions at testnet prices, where a
// resource fee is well under one XLM, and bounds what one principal can cost.
export const DEFAULT_FEE_SPONSOR_DAILY_CAP = 50_000_000n;

// Two principals' worth: a person trying UJIRA with more than one organisation
// is not held back, and one who makes more gains nothing by it.
export const DEFAULT_FEE_SPONSOR_MEMBER_DAILY_CAP = 100_000_000n;

// A hundred XLM a day, a small part of what testnet friendbot gives a sponsor,
// so the sponsor outlives a bad day and the low balance alert has time to
// fire. Raise it with the traffic, not before.
export const DEFAULT_FEE_SPONSOR_GLOBAL_DAILY_CAP = 1_000_000_000n;

export const DEFAULT_FEE_SPONSOR_SETTINGS: FeeSponsorSettings = {
  dailyCap: DEFAULT_FEE_SPONSOR_DAILY_CAP,
  memberDailyCap: DEFAULT_FEE_SPONSOR_MEMBER_DAILY_CAP,
  globalDailyCap: DEFAULT_FEE_SPONSOR_GLOBAL_DAILY_CAP,
};

// The network's fees are signed 64 bit integers.
const INT64_MAX = (1n << 63n) - 1n;

const stroops = z
  .string()
  .regex(/^\d{1,19}$/)
  .transform((s) => BigInt(s))
  .refine((n) => n >= 1n && n <= INT64_MAX);

const settingsSchema = z.object({
  UJIRA_FEE_SPONSOR_DAILY_CAP: stroops.optional(),
  UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP: stroops.optional(),
  UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP: stroops.optional(),
});

export function loadFeeSponsorSettings(env: Env = process.env): FeeSponsorSettings {
  const present = Object.fromEntries(
    Object.keys(settingsSchema.shape).flatMap((k) =>
      env[k] === undefined || env[k] === '' ? [] : [[k, env[k]]],
    ),
  );
  const parsed = settingsSchema.safeParse(present);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(', ');
    throw new EngineError('config_invalid', `${names} must be a whole number of stroops above 0`);
  }
  const d = parsed.data;
  return {
    dailyCap: d.UJIRA_FEE_SPONSOR_DAILY_CAP ?? DEFAULT_FEE_SPONSOR_DAILY_CAP,
    memberDailyCap: d.UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP ?? DEFAULT_FEE_SPONSOR_MEMBER_DAILY_CAP,
    globalDailyCap: d.UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP ?? DEFAULT_FEE_SPONSOR_GLOBAL_DAILY_CAP,
  };
}

export type FeeReservation =
  | { readonly kind: 'reserved' | 'replay'; readonly used: bigint }
  | { readonly kind: 'capped'; readonly cap: FeeSponsorCapScope; readonly used: bigint };

/** Who a sponsored transaction is for: the tenant, and the signed in wallet sending it. */
export interface FeePayer extends ProjectContext {
  /** Null when no wallet is signed in, which the sponsor refuses. */
  readonly wallet: string | null;
}

/** Where the daily totals live: the database in the server, memory in tests. */
export interface FeeLedger {
  reserve(
    tenant: ProjectContext,
    entry: {
      readonly innerTxHash: Hex32;
      readonly day: string;
      readonly maxFee: bigint;
      readonly dailyCap: bigint;
      readonly memberWallet: string;
      readonly memberDailyCap: bigint;
      readonly globalDailyCap: bigint;
    },
  ): Promise<FeeReservation>;
  settle(
    tenant: ProjectContext,
    entry: { readonly innerTxHash: Hex32; readonly charged: bigint },
  ): Promise<boolean>;
  release(tenant: ProjectContext, entry: { readonly innerTxHash: Hex32 }): Promise<boolean>;
}

/** The ledger on the fee sponsorship tables, one short tenant transaction per call. */
export function databaseFeeLedger(db: Database): FeeLedger {
  return {
    reserve: (tenant, entry) =>
      db.tenant(tenant).transaction((tx) => feeSponsorships.reserve(tx, entry)),
    settle: (tenant, entry) =>
      db.tenant(tenant).transaction((tx) => feeSponsorships.settle(tx, entry)),
    release: (tenant, entry) =>
      db.tenant(tenant).transaction((tx) => feeSponsorships.release(tx, entry)),
  };
}

const DAY_MS = 86_400_000;

/** The UTC day of a moment, as YYYY-MM-DD. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Whole seconds until the next UTC midnight, at least one. */
export function secondsToNextUtcDay(ms: number): number {
  const next = (Math.floor(ms / DAY_MS) + 1) * DAY_MS;
  return Math.max(1, Math.ceil((next - ms) / 1000));
}

export interface SponsoredSubmitterOptions {
  readonly adapter: ChainAdapter;
  readonly ledger: FeeLedger;
  readonly settings: FeeSponsorSettings;
  readonly log: Log;
  /** Milliseconds since the epoch; the server clock unless a test sets one. */
  readonly now?: () => number;
}

export class SponsoredSubmitter {
  private readonly o: SponsoredSubmitterOptions;
  private readonly now: () => number;

  constructor(options: SponsoredSubmitterOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  /**
   * Checks the envelope against its signing request, then relays it inside a
   * fee bump charged to the tenant's principal, the signed in member and the
   * service's day. Throws FeeSponsorCapError past any cap, before anything is
   * sent, and the adapter's ChainError otherwise.
   */
  submit(
    payer: FeePayer,
    signedXdr: string,
    expected: SigningRequest,
    o: CallOptions,
  ): Promise<SubmitResult> {
    let budget: FeeBudget;
    try {
      budget = this.budget(payer);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('no fee budget'));
    }
    return this.o.adapter.submitSigned(signedXdr, expected, o, budget);
  }

  /**
   * What a sponsored send for `payer` is charged to: the principal's, the
   * signed in member's and the service's day. Also for a send the adapter
   * checks on terms other than a signing request's, such as a forward.
   */
  budget(payer: FeePayer): FeeBudget {
    const { wallet } = payer;
    // Every route that relays has already refused a caller with no wallet, so
    // reaching here without one is a bug, not a request to answer.
    if (wallet === null) {
      throw new Error('a sponsored transaction needs the wallet that sends it');
    }
    const tenant: ProjectContext = { principalId: payer.principalId, projectId: payer.projectId };
    const at = this.now();
    const day = utcDay(at);
    const { ledger, settings, log } = this.o;
    const caps: Readonly<Record<FeeSponsorCapScope, bigint>> = {
      principal: settings.dailyCap,
      member: settings.memberDailyCap,
      global: settings.globalDailyCap,
    };
    const budget: FeeBudget = {
      reserve: async (fee) => {
        const got = await ledger.reserve(tenant, {
          innerTxHash: fee.innerTxHash,
          day,
          maxFee: fee.maxFee,
          dailyCap: settings.dailyCap,
          memberWallet: wallet,
          memberDailyCap: settings.memberDailyCap,
          globalDailyCap: settings.globalDailyCap,
        });
        if (got.kind === 'capped') {
          // Ids and numbers only: the wallet is a person's address.
          log(
            logLine('fee_sponsor_cap_reached', {
              principalId: tenant.principalId,
              projectId: tenant.projectId,
              cap: got.cap,
              day,
              usedStroops: got.used,
              maxFeeStroops: fee.maxFee,
              capStroops: caps[got.cap],
            }),
          );
          throw new FeeSponsorCapError(secondsToNextUtcDay(at), got.cap);
        }
      },
      settle: async (fee, charged) => {
        try {
          await ledger.settle(tenant, { innerTxHash: fee.innerTxHash, charged });
        } catch (error) {
          // The reservation stays at its maximum, which only ever overcounts.
          log(
            logLine('fee_sponsor_settle_failed', {
              principalId: tenant.principalId,
              projectId: tenant.projectId,
              innerTxHash: fee.innerTxHash,
              error: errorCode(error),
            }),
          );
        }
      },
      release: async (fee) => {
        try {
          await ledger.release(tenant, { innerTxHash: fee.innerTxHash });
        } catch (error) {
          log(
            logLine('fee_sponsor_release_failed', {
              principalId: tenant.principalId,
              projectId: tenant.projectId,
              innerTxHash: fee.innerTxHash,
              error: errorCode(error),
            }),
          );
        }
      },
    };
    return budget;
  }
}
