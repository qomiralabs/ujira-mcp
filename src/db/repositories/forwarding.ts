// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Forwarding accounts and their deposits. Everything here runs under the
// caller's tenant: the policies hide another project's rows, and a new row
// takes its tenant from the transaction, never from the caller. Every move is
// conditional on the state it moves from, so two callers racing on one row
// see one of them win and the other told so, never both.

import { sql, type Kysely, type Updateable } from 'kysely';

import type { Schema } from '../schema.js';
import { olderThan, PAGE_TIME, pageKey } from './newest-first.js';
import { RepositoryInputError, bytesHex32, hex32Bytes } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

/** The most deposits one read returns. */
export const MAX_DEPOSIT_PAGE = 100;
/** The most accounts one sweep read returns. */
export const MAX_FORWARDING_TARGETS = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NETWORK = /^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$/;
const ADDRESS = /^[A-Z0-9]{1,69}$/;
const PAYMENT_ID = /^[0-9]{1,20}(-[0-9]{1,4})?$/;
const CURSOR = /^[0-9-]{1,64}$/;
const ASSET = /^(native|[A-Za-z0-9]{1,12}:[A-Z0-9]{1,69})$/;
const FAULT = /^[a-z_]{1,32}$/;
const ENVELOPE = /^[A-Za-z0-9+/]+={0,2}$/;
const AMOUNT = /^[1-9][0-9]{0,38}$/;
const I128_MAX = (1n << 127n) - 1n;

export type ForwardingAccountStatus = 'pending' | 'opening' | 'active' | 'failed';
export type ForwardingDepositStatus = 'held' | 'ready' | 'submitted' | 'forwarded' | 'failed';
export type HoldReason = 'wrong_asset' | 'below_minimum';
export type MemoType = 'text' | 'id' | 'hash' | 'return';

export interface ForwardingAccount {
  readonly id: string;
  readonly network: string;
  readonly mandateId: string;
  readonly ownerWallet: string;
  readonly address: string | null;
  readonly status: ForwardingAccountStatus;
  readonly openTxHash: string | null;
  readonly openAttempts: number;
  readonly faults: readonly string[];
  readonly paymentsCursor: string | null;
  readonly activatedAt: Date | null;
  readonly checkedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ForwardingDeposit {
  readonly id: string;
  readonly accountId: string;
  readonly network: string;
  readonly paymentId: string;
  readonly txHash: string;
  readonly sender: string;
  /** `native`, or CODE:ISSUER. */
  readonly asset: string;
  /** Minor units of `asset`, at `scale`. */
  readonly amount: bigint;
  readonly scale: number;
  readonly memo: { readonly type: MemoType; readonly value: string } | null;
  readonly status: ForwardingDepositStatus;
  readonly holdReason: HoldReason | null;
  readonly forward: { readonly envelope: string; readonly expiresAt: Date } | null;
  readonly forwardTxHash: string | null;
  readonly submittedAt: Date | null;
  readonly forwardedAt: Date | null;
  readonly receivedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Hands the next page on from this row. */
  readonly pageKey: string;
}

export interface NewForwardingDeposit {
  readonly accountId: string;
  readonly network: string;
  readonly paymentId: string;
  readonly txHash: string;
  readonly sender: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly scale: number;
  readonly memo: { readonly type: MemoType; readonly value: string } | null;
  readonly status: 'held' | 'ready';
  readonly holdReason: HoldReason | null;
  readonly receivedAt: Date;
}

/** An account the forwarding sweep has work on. */
export interface ForwardingTarget {
  readonly principalId: string;
  readonly projectId: string;
  readonly accountId: string;
}

function checkedId(value: string, field: string): string {
  if (!UUID.test(value)) throw new RepositoryInputError(field);
  return value;
}

function checked(value: string, pattern: RegExp, field: string): string {
  if (!pattern.test(value)) throw new RepositoryInputError(field);
  return value;
}

function checkedLimit(value: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new RepositoryInputError(field);
  return value;
}

function chainOf(network: string): string {
  return network.slice(0, network.indexOf(':'));
}

const accountColumns = [
  'id',
  'network',
  'mandate_id',
  'owner_wallet',
  'address',
  'status',
  'open_tx_hash',
  'open_attempts',
  'faults',
  'payments_cursor',
  'activated_at',
  'checked_at',
  'created_at',
  'updated_at',
] as const;

function toAccount(row: {
  id: string;
  network: string;
  mandate_id: string;
  owner_wallet: string;
  address: string | null;
  status: string;
  open_tx_hash: Buffer | null;
  open_attempts: string;
  faults: string | null;
  payments_cursor: string | null;
  activated_at: Date | null;
  checked_at: Date;
  created_at: Date;
  updated_at: Date;
}): ForwardingAccount {
  return {
    id: row.id,
    network: row.network,
    mandateId: row.mandate_id,
    ownerWallet: row.owner_wallet,
    address: row.address,
    status: row.status as ForwardingAccountStatus,
    openTxHash: row.open_tx_hash === null ? null : bytesHex32(row.open_tx_hash),
    openAttempts: Number.parseInt(row.open_attempts, 10),
    faults: row.faults === null ? [] : row.faults.split(','),
    paymentsCursor: row.payments_cursor,
    activatedAt: row.activated_at,
    checkedAt: row.checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const depositColumns = [
  'id',
  'account_id',
  'network',
  'payment_id',
  'tx_hash',
  'sender',
  'asset',
  'amount',
  'scale',
  'memo_type',
  'memo',
  'status',
  'hold_reason',
  'forward_envelope',
  'forward_expires_at',
  'forward_tx_hash',
  'submitted_at',
  'forwarded_at',
  'received_at',
  'created_at',
  'updated_at',
] as const;

interface DepositRow {
  id: string;
  account_id: string;
  network: string;
  payment_id: string;
  tx_hash: Buffer;
  sender: string;
  asset: string;
  amount: string;
  scale: number;
  memo_type: string | null;
  memo: string | null;
  status: string;
  hold_reason: string | null;
  forward_envelope: string | null;
  forward_expires_at: Date | null;
  forward_tx_hash: Buffer | null;
  submitted_at: Date | null;
  forwarded_at: Date | null;
  received_at: Date;
  created_at: Date;
  updated_at: Date;
  page_time: string;
}

function toDeposit(row: DepositRow): ForwardingDeposit {
  return {
    id: row.id,
    accountId: row.account_id,
    network: row.network,
    paymentId: row.payment_id,
    txHash: bytesHex32(row.tx_hash),
    sender: row.sender,
    asset: row.asset,
    amount: BigInt(checked(row.amount, AMOUNT, 'amount')),
    scale: row.scale,
    memo:
      row.memo_type === null || row.memo === null
        ? null
        : { type: row.memo_type as MemoType, value: row.memo },
    status: row.status as ForwardingDepositStatus,
    holdReason: row.hold_reason as HoldReason | null,
    forward:
      row.forward_envelope === null || row.forward_expires_at === null
        ? null
        : { envelope: row.forward_envelope, expiresAt: row.forward_expires_at },
    forwardTxHash: row.forward_tx_hash === null ? null : bytesHex32(row.forward_tx_hash),
    submittedAt: row.submitted_at,
    forwardedAt: row.forwarded_at,
    receivedAt: row.received_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pageKey: pageKey(row),
  };
}

async function accountWhere(
  db: Tx,
  where: { readonly id: string } | { readonly network: string },
): Promise<ForwardingAccount | undefined> {
  let query = db.selectFrom('ujira.forwarding_accounts').select(accountColumns);
  query =
    'id' in where
      ? query.where('id', '=', checkedId(where.id, 'accountId'))
      : query.where('network', '=', checked(where.network, NETWORK, 'network'));
  const row = await query.executeTakeFirst();
  return row === undefined ? undefined : toAccount(row);
}

export const forwardingAccounts = {
  /**
   * Asks for the project's account on a network, or returns the one it
   * already has. A mandate this project does not have fails its key, 23503.
   */
  request: async (
    db: Tx,
    input: { readonly network: string; readonly mandateId: string; readonly ownerWallet: string },
  ): Promise<{ readonly created: boolean; readonly account: ForwardingAccount }> => {
    const network = checked(input.network, NETWORK, 'network');
    const row = await db
      .insertInto('ujira.forwarding_accounts')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        network,
        chain: chainOf(network),
        mandate_id: checkedId(input.mandateId, 'mandateId'),
        owner_wallet: checked(input.ownerWallet, ADDRESS, 'ownerWallet'),
      })
      .onConflict((conflict) =>
        conflict.columns(['principal_id', 'project_id', 'network']).doNothing(),
      )
      .returning(accountColumns)
      .executeTakeFirst();
    if (row !== undefined) return { created: true, account: toAccount(row) };
    const existing = await accountWhere(db, { network });
    // The conflict was on a key only this tenant can hold.
    if (existing === undefined)
      throw new Error('a forwarding account conflicted but cannot be read');
    return { created: false, account: existing };
  },

  /** The project's account on a network, if it asked for one. */
  onNetwork: (db: Tx, network: string): Promise<ForwardingAccount | undefined> =>
    accountWhere(db, { network }),

  byId: (db: Tx, id: string): Promise<ForwardingAccount | undefined> => accountWhere(db, { id }),

  /**
   * Records the address and the opening transaction before it is sent, and
   * counts the attempt. Only from pending, or from opening while the earlier
   * send is known not to have landed. Undefined when the account is not in
   * either.
   */
  recordOpening: async (
    db: Tx,
    id: string,
    opened: { readonly address: string; readonly openTxHash: string },
  ): Promise<ForwardingAccount | undefined> => {
    const row = await db
      .updateTable('ujira.forwarding_accounts')
      .set({
        status: 'opening',
        address: checked(opened.address, ADDRESS, 'address'),
        open_tx_hash: hex32Bytes(opened.openTxHash, 'openTxHash'),
        open_attempts: sql<string>`open_attempts + 1`,
      })
      .where('id', '=', checkedId(id, 'accountId'))
      .where('status', 'in', ['pending', 'opening'])
      .where('open_attempts', '<', '1000')
      .returning(accountColumns)
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  },

  /** An opening shown not to have landed: back to pending, so the next try uses a new key. */
  reopen: async (db: Tx, id: string, openTxHash: string): Promise<boolean> => {
    const moved = await db
      .updateTable('ujira.forwarding_accounts')
      .set({ status: 'pending', address: null, open_tx_hash: null })
      .where('id', '=', checkedId(id, 'accountId'))
      .where('status', '=', 'opening')
      .where('open_tx_hash', '=', hex32Bytes(openTxHash, 'openTxHash'))
      .executeTakeFirst();
    return moved.numUpdatedRows === 1n;
  },

  /** The account read back with nothing wrong: offered from now on. */
  activate: async (db: Tx, id: string): Promise<ForwardingAccount | undefined> => {
    const row = await db
      .updateTable('ujira.forwarding_accounts')
      .set({ status: 'active', faults: null, checked_at: sql<Date>`now()` })
      .where('id', '=', checkedId(id, 'accountId'))
      .where('status', '=', 'opening')
      .returning(accountColumns)
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  },

  /** Given up on, with what was found wrong; never offered. */
  fail: async (
    db: Tx,
    id: string,
    faults: readonly string[],
  ): Promise<ForwardingAccount | undefined> => {
    if (faults.length < 1 || faults.length > 10 || !faults.every((f) => FAULT.test(f))) {
      throw new RepositoryInputError('faults');
    }
    const row = await db
      .updateTable('ujira.forwarding_accounts')
      .set({ status: 'failed', faults: faults.join(',') })
      .where('id', '=', checkedId(id, 'accountId'))
      .where('status', 'in', ['pending', 'opening'])
      .returning(accountColumns)
      .executeTakeFirst();
    return row === undefined ? undefined : toAccount(row);
  },

  /**
   * The sweep looked at an open account now, and read its payments up to
   * `cursor` when given. Only an open one: an account still opening keeps
   * the time it last moved, which says when its opening was sent.
   */
  checked: async (db: Tx, id: string, cursor: string | null): Promise<boolean> => {
    const moved = await db
      .updateTable('ujira.forwarding_accounts')
      .set(
        cursor === null
          ? { checked_at: sql<Date>`now()` }
          : { checked_at: sql<Date>`now()`, payments_cursor: checked(cursor, CURSOR, 'cursor') },
      )
      .where('id', '=', checkedId(id, 'accountId'))
      .where('status', '=', 'active')
      .executeTakeFirst();
    return moved.numUpdatedRows === 1n;
  },
};

async function depositOf(db: Tx, id: string): Promise<ForwardingDeposit | undefined> {
  const row = await db
    .selectFrom('ujira.forwarding_deposits')
    .select([...depositColumns, PAGE_TIME.as('page_time')])
    .where('id', '=', checkedId(id, 'depositId'))
    .executeTakeFirst();
  return row === undefined ? undefined : toDeposit(row);
}

async function moveDeposit(
  db: Tx,
  id: string,
  from: ForwardingDepositStatus,
  set: Updateable<Schema['ujira.forwarding_deposits']>,
  forwardTxHash?: string,
): Promise<ForwardingDeposit | undefined> {
  let query = db
    .updateTable('ujira.forwarding_deposits')
    .set(set)
    .where('id', '=', checkedId(id, 'depositId'))
    .where('status', '=', from);
  if (forwardTxHash !== undefined) {
    query = query.where('forward_tx_hash', '=', hex32Bytes(forwardTxHash, 'forwardTxHash'));
  }
  const row = await query
    .returning([...depositColumns, PAGE_TIME.as('page_time')])
    .executeTakeFirst();
  return row === undefined ? undefined : toDeposit(row);
}

export const forwardingDeposits = {
  /**
   * Records a payment once. False when it is already recorded, here or in any
   * tenant: the payment id is the chain's and unique on the network.
   */
  record: async (db: Tx, deposit: NewForwardingDeposit): Promise<boolean> => {
    const network = checked(deposit.network, NETWORK, 'network');
    if (deposit.amount <= 0n || deposit.amount > I128_MAX) throw new RepositoryInputError('amount');
    if ((deposit.status === 'held') !== (deposit.holdReason !== null)) {
      throw new RepositoryInputError('holdReason');
    }
    const row = await db
      .insertInto('ujira.forwarding_deposits')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        account_id: checkedId(deposit.accountId, 'accountId'),
        network,
        chain: chainOf(network),
        payment_id: checked(deposit.paymentId, PAYMENT_ID, 'paymentId'),
        tx_hash: hex32Bytes(deposit.txHash, 'txHash'),
        sender: checked(deposit.sender, ADDRESS, 'sender'),
        asset: checked(deposit.asset, ASSET, 'asset'),
        amount: deposit.amount.toString(),
        scale: deposit.scale,
        memo_type: deposit.memo?.type ?? null,
        memo: deposit.memo?.value ?? null,
        status: deposit.status,
        hold_reason: deposit.holdReason,
        received_at: deposit.receivedAt,
      })
      .onConflict((conflict) => conflict.columns(['network', 'payment_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    return row !== undefined;
  },

  byId: depositOf,

  /** Newest first, at most `limit`, after the row whose key is `after`. */
  page: async (
    db: Tx,
    request: { readonly limit: number; readonly after?: string },
  ): Promise<ForwardingDeposit[]> => {
    let query = db
      .selectFrom('ujira.forwarding_deposits')
      .select([...depositColumns, PAGE_TIME.as('page_time')]);
    if (request.after !== undefined) query = query.where(olderThan(request.after));
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(checkedLimit(request.limit, MAX_DEPOSIT_PAGE + 1, 'limit'))
      .execute();
    return rows.map(toDeposit);
  },

  /** The forwards of an account waiting on the chain, oldest first. */
  submitted: async (db: Tx, accountId: string, limit: number): Promise<ForwardingDeposit[]> => {
    const rows = await db
      .selectFrom('ujira.forwarding_deposits')
      .select([...depositColumns, PAGE_TIME.as('page_time')])
      .where('account_id', '=', checkedId(accountId, 'accountId'))
      .where('status', '=', 'submitted')
      .orderBy('submitted_at')
      .orderBy('id')
      .limit(checkedLimit(limit, MAX_DEPOSIT_PAGE, 'limit'))
      .execute();
    return rows.map(toDeposit);
  },

  /** Keeps the forward prepared for the owner to sign, while the deposit is ready. */
  prepare: (
    db: Tx,
    id: string,
    forward: { readonly envelope: string; readonly expiresAt: Date },
  ): Promise<ForwardingDeposit | undefined> => {
    if (forward.envelope.length < 4 || forward.envelope.length > 32_768) {
      throw new RepositoryInputError('envelope');
    }
    return moveDeposit(db, id, 'ready', {
      forward_envelope: checked(forward.envelope, ENVELOPE, 'envelope'),
      forward_expires_at: forward.expiresAt,
    });
  },

  /**
   * Names the forward about to be sent, before it is sent. Undefined when the
   * deposit is no longer ready, as when another send got there first: then
   * nothing may be sent.
   */
  submit: (db: Tx, id: string, forwardTxHash: string): Promise<ForwardingDeposit | undefined> =>
    moveDeposit(db, id, 'ready', {
      status: 'submitted',
      forward_tx_hash: hex32Bytes(forwardTxHash, 'forwardTxHash'),
    }),

  /**
   * Settles the forward named: landed, failed on chain, or shown never to
   * have landed and so back to ready. Undefined when the deposit is not
   * waiting on that forward.
   */
  settle: (
    db: Tx,
    id: string,
    forwardTxHash: string,
    outcome: 'forwarded' | 'failed' | 'ready',
  ): Promise<ForwardingDeposit | undefined> =>
    moveDeposit(db, id, 'submitted', { status: outcome }, forwardTxHash),
};

/**
 * The accounts the forwarding sweep has work on, across every tenant, through
 * the one definer function: tenant and account ids and nothing else. The
 * worker only, in db.unscoped().
 */
export const forwardingTargets = {
  page: async (db: Tx, limit: number): Promise<readonly ForwardingTarget[]> => {
    const max = checkedLimit(limit, MAX_FORWARDING_TARGETS, 'limit');
    const { rows } = await sql<{ principal_id: string; project_id: string; account_id: string }>`
      select principal_id, project_id, account_id from ujira.forwarding_targets(${max}::integer)
    `.execute(db);
    return rows.map((row) => ({
      principalId: row.principal_id,
      projectId: row.project_id,
      accountId: row.account_id,
    }));
  },
};
