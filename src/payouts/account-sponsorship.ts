// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Opens a Stellar account for a principal whose wallet has none, with the
// reserves paid by UJIRA's sponsor, so a principal never needs XLM to start.
// The wallet owns the account; the sponsor pays 1.5 XLM of reserve, which
// stays locked in the sponsor's own account, and is never a signer.
//
// The cost is bounded three ways. One account per principal and one per
// wallet, ever, held by unique indexes. Every opening counts against a
// daily total of reserves for everyone. And the opening's fee counts against
// the fee sponsor's own daily caps, per principal, per member and for
// everyone, like any transaction the sponsor pays for.
//
// An opening is prepared for the signed in wallet, signed in the console,
// and submitted here: its reserve and its fee are counted before anything is
// sent, and given back when the network never took it. A submit whose answer
// was lost stays counted until its envelope has run out of time, and is then
// settled or given back by what the chain shows.

import { z } from 'zod';

import {
  callOptions,
  ChainError,
  PREPARE_TIMEOUT_MS,
  type AccountSponsor,
  type FeeBudget,
  type SponsoredFee,
} from '../chain/adapter.js';
import {
  accountSponsorships,
  constraintViolation,
  type AccountSponsorship,
  type AccountSponsorshipStatus,
  type Database,
  type NewAccountOpening,
  type PreparedOpening,
  type ProjectContext,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import { errorCode, logLine, type Log } from '../log.js';
import { FeeSponsorCapError } from './errors.js';
import {
  secondsToNextUtcDay,
  utcDay,
  type FeeLedger,
  type FeeSponsorSettings,
} from './fee-sponsorship.js';
import { SUBMIT_TIMEOUT_MS } from './mandates.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface AccountSponsorSettings {
  /** Stroops of reserve the sponsor may lock for new accounts in one UTC day, for everyone. */
  readonly globalDailyCap: bigint;
}

// Thirty XLM a day: twenty new accounts at 1.5 XLM each. The reserve stays
// locked while the account lives, so this is what the sponsor's balance must
// grow by each day at most. Raise it with signups, not before.
export const DEFAULT_ACCOUNT_SPONSOR_DAILY_CAP = 300_000_000n;

export const DEFAULT_ACCOUNT_SPONSOR_SETTINGS: AccountSponsorSettings = {
  globalDailyCap: DEFAULT_ACCOUNT_SPONSOR_DAILY_CAP,
};

/** How long after an envelope runs out the chain is trusted to show whether it landed. */
export const SETTLE_GRACE_MS = 60_000;

const INT64_MAX = (1n << 63n) - 1n;

const settingsSchema = z.object({
  UJIRA_ACCOUNT_SPONSOR_DAILY_CAP: z
    .string()
    .regex(/^\d{1,19}$/)
    .transform((s) => BigInt(s))
    .refine((n) => n >= 1n && n <= INT64_MAX)
    .optional(),
});

export function loadAccountSponsorSettings(env: Env = process.env): AccountSponsorSettings {
  const raw = env['UJIRA_ACCOUNT_SPONSOR_DAILY_CAP'];
  const parsed = settingsSchema.safeParse(
    raw === undefined || raw === '' ? {} : { UJIRA_ACCOUNT_SPONSOR_DAILY_CAP: raw },
  );
  if (!parsed.success) {
    throw new EngineError(
      'config_invalid',
      'UJIRA_ACCOUNT_SPONSOR_DAILY_CAP must be a whole number of stroops above 0',
    );
  }
  return {
    globalDailyCap:
      parsed.data.UJIRA_ACCOUNT_SPONSOR_DAILY_CAP ?? DEFAULT_ACCOUNT_SPONSOR_DAILY_CAP,
  };
}

export type AccountSponsorshipErrorCode =
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'SIGNING_REQUEST_USED'
  | 'SIGNING_REQUEST_EXPIRED'
  /** The wallet already has an account: nothing to sponsor. */
  | 'ACCOUNT_EXISTS'
  /** The principal, or the wallet, already has its one sponsored account. */
  | 'ALREADY_SPONSORED'
  /** This server has no sponsor. */
  | 'SPONSOR_OFF';

const MESSAGES: Readonly<Record<AccountSponsorshipErrorCode, string>> = {
  FORBIDDEN: 'This takes a dashboard session, signed in with a wallet',
  NOT_FOUND: 'No such account opening',
  SIGNING_REQUEST_USED: 'That account opening was already submitted',
  SIGNING_REQUEST_EXPIRED: 'That account opening ran out of time; prepare it again',
  ACCOUNT_EXISTS: 'Your wallet already has a Stellar account',
  ALREADY_SPONSORED: 'UJIRA has already opened an account for this organisation or this wallet',
  SPONSOR_OFF: 'This server does not open accounts',
};

/** A refusal with a fixed message; callers branch on `code`. */
export class AccountSponsorshipError extends Error {
  readonly code: AccountSponsorshipErrorCode;

  constructor(code: AccountSponsorshipErrorCode) {
    super(MESSAGES[code]);
    this.name = 'AccountSponsorshipError';
    this.code = code;
  }
}

/** The day's reserves for everyone are used up; nothing was sent. */
export class AccountSponsorCapError extends Error {
  readonly retryAfterSeconds: number;
  readonly reason = 'ACCOUNT_SPONSOR_GLOBAL_CAP';

  constructor(retryAfterSeconds: number) {
    super('UJIRA has opened all the accounts it sponsors today; try again tomorrow (UTC)');
    this.name = 'AccountSponsorCapError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type ReservedOpening =
  | { readonly kind: 'reserved' }
  | { readonly kind: 'capped'; readonly used: bigint }
  | { readonly kind: 'stale' }
  /** A second account for the principal or the wallet. */
  | { readonly kind: 'taken' };

/** Where openings live: the database in the server, memory in tests. */
export interface AccountSponsorshipStore {
  /** This project's opening, if it has one. */
  visible(tenant: ProjectContext): Promise<AccountSponsorship | undefined>;
  prepare(tenant: ProjectContext, input: NewAccountOpening): Promise<PreparedOpening>;
  reserve(
    tenant: ProjectContext,
    input: {
      readonly id: string;
      readonly day: string;
      readonly globalDailyCap: bigint;
      readonly now: Date;
    },
  ): Promise<ReservedOpening>;
  settle(tenant: ProjectContext, id: string): Promise<boolean>;
  release(tenant: ProjectContext, id: string): Promise<boolean>;
}

const ONE_PER = new Set([
  'account_sponsorships_one_per_principal',
  'account_sponsorships_one_per_account',
]);

/** The store on the account sponsorship table, one short tenant transaction per call. */
export function databaseAccountSponsorshipStore(db: Database): AccountSponsorshipStore {
  return {
    visible: async (tenant) => {
      const rows = await db.tenant(tenant).transaction((tx) => accountSponsorships.visible(tx));
      return rows[0];
    },
    prepare: (tenant, input) =>
      db.tenant(tenant).transaction((tx) => accountSponsorships.prepare(tx, input)),
    reserve: async (tenant, input) => {
      try {
        return await db.tenant(tenant).transaction((tx) => accountSponsorships.reserve(tx, input));
      } catch (error) {
        const refused = constraintViolation(error);
        if (refused?.kind === 'unique' && ONE_PER.has(refused.constraint ?? '')) {
          return { kind: 'taken' };
        }
        throw error;
      }
    },
    settle: (tenant, id) =>
      db.tenant(tenant).transaction((tx) => accountSponsorships.settle(tx, { id })),
    release: (tenant, id) =>
      db.tenant(tenant).transaction((tx) => accountSponsorships.release(tx, { id })),
  };
}

/** Who is asking, in one project; only a signed in wallet can have an account opened. */
export interface SponsorshipCaller extends ProjectContext {
  readonly wallet: string | null;
}

export interface AccountStatusView {
  /** The signed in wallet. */
  readonly account: string;
  /** Whether the wallet has a Stellar account. */
  readonly exists: boolean;
  /** Whether this server can open one for it. */
  readonly sponsorAvailable: boolean;
  /** What the sponsor locks for a new account, in stroops, as a string. */
  readonly reserveStroops: string;
  /** This project's opening, if it has one. */
  readonly sponsorship: {
    readonly status: AccountSponsorshipStatus;
    readonly txHash: string;
  } | null;
}

export interface OpeningRequestView {
  readonly id: string;
  readonly network: string;
  readonly xdr: string;
  readonly signer: string;
  readonly action: 'open_account';
  readonly summary: string;
  readonly expiresAt: string;
}

export interface AccountSponsorshipServiceOptions {
  readonly sponsor: AccountSponsor;
  readonly store: AccountSponsorshipStore;
  /** The fee sponsor's ledger and caps, which the opening's fee counts against. */
  readonly fees: FeeLedger;
  readonly feeSettings: FeeSponsorSettings;
  readonly settings: AccountSponsorSettings;
  /** What a new account locks, shown before anything is prepared. */
  readonly reserveStroops: bigint;
  readonly log: Log;
  /** Milliseconds since the epoch; the server clock unless a test sets one. */
  readonly now?: () => number;
}

export class AccountSponsorshipService {
  private readonly o: AccountSponsorshipServiceOptions;
  private readonly now: () => number;

  constructor(options: AccountSponsorshipServiceOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  private wallet(caller: SponsorshipCaller): string {
    if (caller.wallet === null) throw new AccountSponsorshipError('FORBIDDEN');
    return caller.wallet;
  }

  private tenant(caller: SponsorshipCaller): ProjectContext {
    return { principalId: caller.principalId, projectId: caller.projectId };
  }

  /**
   * This project's opening, with one whose answer was lost settled or given
   * back once its envelope can no longer land.
   */
  private async current(
    tenant: ProjectContext,
    requestId: string,
  ): Promise<AccountSponsorship | undefined> {
    const found = await this.o.store.visible(tenant);
    if (found?.status !== 'reserved') return found;
    if (found.expiresAt.getTime() + SETTLE_GRACE_MS > this.now()) return found;
    const landed = await this.o.sponsor.accountExists(found.account, callOptions(requestId));
    const moved = landed
      ? await this.o.store.settle(tenant, found.id)
      : await this.o.store.release(tenant, found.id);
    if (moved) {
      this.o.log(
        logLine('account_sponsorship_reconciled', {
          principalId: tenant.principalId,
          projectId: tenant.projectId,
          outcome: landed ? 'created' : 'released',
        }),
      );
    }
    return { ...found, status: landed ? 'created' : 'released' };
  }

  async status(caller: SponsorshipCaller, requestId: string): Promise<AccountStatusView> {
    const wallet = this.wallet(caller);
    const row = await this.current(this.tenant(caller), requestId);
    const exists = await this.o.sponsor.accountExists(wallet, callOptions(requestId));
    return {
      account: wallet,
      exists,
      sponsorAvailable: this.o.sponsor.sponsorsAccounts,
      reserveStroops: this.o.reserveStroops.toString(),
      sponsorship: row === undefined ? null : { status: row.status, txHash: row.txHash },
    };
  }

  /** The opening of the signed in wallet's account, for that wallet to sign. */
  async prepare(caller: SponsorshipCaller, requestId: string): Promise<OpeningRequestView> {
    const wallet = this.wallet(caller);
    if (!this.o.sponsor.sponsorsAccounts) throw new AccountSponsorshipError('SPONSOR_OFF');
    const tenant = this.tenant(caller);
    const row = await this.current(tenant, requestId);
    if (row?.status === 'reserved' || row?.status === 'created') {
      throw new AccountSponsorshipError('ALREADY_SPONSORED');
    }
    const opening = await this.o.sponsor.prepareAccountOpening(
      wallet,
      callOptions(requestId, PREPARE_TIMEOUT_MS),
    );
    if (opening.kind === 'exists') throw new AccountSponsorshipError('ACCOUNT_EXISTS');
    const req = opening.request;
    const stored = await this.o.store.prepare(tenant, {
      account: req.signer,
      envelope: req.xdr,
      txHash: req.txHash,
      expiresAt: new Date(req.expiresAt),
      day: utcDay(this.now()),
      reserve: req.reserve,
      maxFee: req.maxFee,
    });
    // Another request of this project reserved it while this one prepared.
    if (stored.kind === 'held') throw new AccountSponsorshipError('ALREADY_SPONSORED');
    return {
      id: stored.sponsorship.id,
      network: req.network,
      xdr: req.xdr,
      signer: req.signer,
      action: 'open_account',
      summary: req.summary,
      expiresAt: req.expiresAt,
    };
  }

  /** Sends what the wallet signed, with the reserve and the fee counted first. */
  async submit(
    caller: SponsorshipCaller,
    input: { readonly signingRequestId: string; readonly xdr: string },
    requestId: string,
  ): Promise<{ readonly txHash: string }> {
    const wallet = this.wallet(caller);
    if (!this.o.sponsor.sponsorsAccounts) throw new AccountSponsorshipError('SPONSOR_OFF');
    const tenant = this.tenant(caller);
    const row = await this.current(tenant, requestId);
    if (row?.id !== input.signingRequestId) throw new AccountSponsorshipError('NOT_FOUND');
    // Only the wallet the account is for can send its opening.
    if (row.account !== wallet) throw new AccountSponsorshipError('FORBIDDEN');
    if (row.status === 'reserved' || row.status === 'created') {
      throw new AccountSponsorshipError('SIGNING_REQUEST_USED');
    }
    const at = this.now();
    if (row.status === 'released' || row.expiresAt.getTime() <= at) {
      throw new AccountSponsorshipError('SIGNING_REQUEST_EXPIRED');
    }
    const budget = this.budget(tenant, row, wallet, at);
    let sent: { readonly txHash: string };
    try {
      sent = await this.o.sponsor.submitAccountOpening(
        input.xdr,
        {
          network: this.o.sponsor.network,
          xdr: row.envelope,
          signer: row.account,
          expiresAt: row.expiresAt.toISOString(),
        },
        callOptions(requestId, SUBMIT_TIMEOUT_MS),
        budget,
      );
    } catch (error) {
      // It landed and failed, so the account was not opened and nothing is
      // locked; the fee it cost was settled by the budget.
      if (error instanceof ChainError && error.code === 'TX_FAILED' && error.txHash !== undefined) {
        await this.quietly('account_sponsorship_release_failed', tenant, () =>
          this.o.store.release(tenant, row.id),
        );
      }
      throw error;
    }
    // If this fails the row stays reserved, and the next read settles it from the chain.
    await this.quietly('account_sponsorship_settle_failed', tenant, () =>
      this.o.store.settle(tenant, row.id),
    );
    // Ids and numbers only: the wallet is a person's address.
    this.o.log(
      logLine('account_sponsored', {
        principalId: tenant.principalId,
        projectId: tenant.projectId,
        reserveStroops: row.reserve,
        txHash: sent.txHash,
      }),
    );
    return sent;
  }

  /** Runs a write whose failure only ever overcounts, and logs it instead of throwing. */
  private async quietly(
    event: string,
    tenant: ProjectContext,
    work: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.o.log(
        logLine(event, {
          principalId: tenant.principalId,
          projectId: tenant.projectId,
          error: errorCode(error),
        }),
      );
    }
  }

  /**
   * The reserve against the day's total for everyone, then the fee against
   * the fee sponsor's caps. A refusal of either sends nothing and leaves
   * nothing counted.
   */
  private budget(
    tenant: ProjectContext,
    row: AccountSponsorship,
    wallet: string,
    at: number,
  ): FeeBudget {
    const { store, fees, feeSettings, settings, log } = this.o;
    const day = utcDay(at);
    return {
      reserve: async (fee: SponsoredFee) => {
        const got = await store.reserve(tenant, {
          id: row.id,
          day,
          globalDailyCap: settings.globalDailyCap,
          now: new Date(at),
        });
        switch (got.kind) {
          case 'capped':
            log(
              logLine('account_sponsor_cap_reached', {
                principalId: tenant.principalId,
                projectId: tenant.projectId,
                day,
                usedStroops: got.used,
                reserveStroops: row.reserve,
                capStroops: settings.globalDailyCap,
              }),
            );
            throw new AccountSponsorCapError(secondsToNextUtcDay(at));
          case 'stale':
            throw new AccountSponsorshipError('SIGNING_REQUEST_USED');
          case 'taken':
            throw new AccountSponsorshipError('ALREADY_SPONSORED');
          case 'reserved':
            break;
        }
        let charged;
        try {
          charged = await fees.reserve(tenant, {
            innerTxHash: fee.innerTxHash,
            day,
            maxFee: fee.maxFee,
            dailyCap: feeSettings.dailyCap,
            memberWallet: wallet,
            memberDailyCap: feeSettings.memberDailyCap,
            globalDailyCap: feeSettings.globalDailyCap,
          });
        } catch (error) {
          await this.quietly('account_sponsorship_release_failed', tenant, () =>
            store.release(tenant, row.id),
          );
          throw error;
        }
        if (charged.kind === 'capped') {
          await this.quietly('account_sponsorship_release_failed', tenant, () =>
            store.release(tenant, row.id),
          );
          throw new FeeSponsorCapError(secondsToNextUtcDay(at), charged.cap);
        }
      },
      settle: async (fee, chargedStroops) => {
        await this.quietly('fee_sponsor_settle_failed', tenant, () =>
          fees.settle(tenant, { innerTxHash: fee.innerTxHash, charged: chargedStroops }),
        );
      },
      release: async (fee) => {
        await this.quietly('fee_sponsor_release_failed', tenant, () =>
          fees.release(tenant, { innerTxHash: fee.innerTxHash }),
        );
        await this.quietly('account_sponsorship_release_failed', tenant, () =>
          store.release(tenant, row.id),
        );
      },
    };
  }
}
