// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The old console's registry, its receipt log and the faucet's claims, for
// UJIRA_STORE=postgres. The console works without sign in, so finding which
// tenant a console mandate belongs to cannot run under one: consoleTenants
// calls the three definer functions for that, inside db.unscoped(). What
// follows runs inside the tenant's own transaction, under the usual policies,
// so a call made for one tenant cannot touch another's rows whatever ids it is
// handed. Faucet claims belong to no tenant and live in the demo schema.

import { sql, type Kysely } from 'kysely';

import type { ProjectContext } from '../database.js';
import type { Schema } from '../schema.js';
import { bytesHex32, hex32Bytes } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

// A wallet's console mandates live under a principal owned by that wallet; the
// public demo's receipts under one owned by whoever owns the demo mandate.
export type ConsoleTenantKey =
  | { readonly kind: 'wallet'; readonly wallet: string }
  | { readonly kind: 'public_demo'; readonly ownerWallet: string };

export type ConsoleMandateKind = 'registry' | 'public_demo';

export interface ConsoleMandateRef extends ProjectContext {
  readonly mandateId: string;
}

// A registry mandate as the console holds it. The recipient list comes back
// as stored; the console checks its shape, as it checks its file.
export interface ConsoleRegistryRow extends ConsoleMandateRef {
  readonly contractAddress: string;
  readonly principalWallet: string;
  readonly createdAt: Date;
  // 64 lowercase hex digits, or null for a mandate whose creation was not seen.
  readonly createdTxHash: string | null;
  readonly recipients: unknown;
}

export type ReceiptOutcome =
  'paid' | 'blocked' | 'approval_required' | 'approved_then_paid' | 'settling';

// One receipt of the log. Hashes are 64 lowercase hex digits; times are the
// engine's own.
export interface ReceiptLogEntry {
  readonly taskId: string;
  readonly principalWallet: string;
  readonly agent: string;
  readonly network: string;
  readonly recipient: string;
  readonly destination: string;
  readonly amount: bigint;
  readonly asset: string;
  readonly rail: string;
  readonly outcome: ReceiptOutcome;
  readonly reason?: string;
  readonly blockedBy?: 'quote' | 'contract';
  readonly contractError?: number;
  readonly payoutId?: string;
  readonly txHash?: string;
  readonly requestTxHash?: string;
  readonly sdpDisbursementId?: string;
  readonly sdpPaymentId?: string;
  readonly sdpTxHash?: string;
  readonly settlesAs?: 'paid' | 'approved_then_paid';
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ReceiptLogFilter {
  readonly taskId?: string;
  readonly outcome?: ReceiptOutcome;
  readonly limit?: number;
}

// What an upsert did, so an import can show that a second run wrote nothing.
export type UpsertResult = 'inserted' | 'updated' | 'unchanged';

export interface FaucetClaimRow {
  readonly address: string;
  readonly txHash: string;
  readonly claimedAt: Date;
}

function tenantKey(key: ConsoleTenantKey): { key: string; owner: string } {
  return key.kind === 'wallet'
    ? { key: `wallet:${key.wallet}`, owner: key.wallet }
    : { key: 'public_demo', owner: key.ownerWallet };
}

const OUTCOMES: ReadonlySet<string> = new Set<ReceiptOutcome>([
  'paid',
  'blocked',
  'approval_required',
  'approved_then_paid',
  'settling',
]);

// The column checks make these unreachable unless the code and the migration
// drift apart, which is worth failing loudly on.
function outcomeOf(value: string): ReceiptOutcome {
  if (!OUTCOMES.has(value))
    throw new Error('a receipt row holds an outcome this code does not know');
  return value as ReceiptOutcome;
}

function blockedByOf(value: string | null): 'quote' | 'contract' | undefined {
  if (value === null) return undefined;
  if (value !== 'quote' && value !== 'contract') {
    throw new Error('a receipt row holds a blocked_by this code does not know');
  }
  return value;
}

function settlesAsOf(value: string | null): 'paid' | 'approved_then_paid' | undefined {
  if (value === null) return undefined;
  if (value !== 'paid' && value !== 'approved_then_paid') {
    throw new Error('a receipt row holds a settles_as this code does not know');
  }
  return value;
}

function optionalHash(value: string | undefined, field: string): Buffer | null {
  return value === undefined ? null : hex32Bytes(value, field);
}

export const consoleTenants = {
  // The tenant of the key, made with a "Main" project on first use.
  tenant: async (
    db: Tx,
    input: { readonly key: ConsoleTenantKey; readonly principalName: string },
  ): Promise<ProjectContext> => {
    const { key, owner } = tenantKey(input.key);
    const result = await sql<{ principal_id: string; project_id: string }>`
      select principal_id, project_id from ujira.console_tenant(${key}, ${owner}, ${input.principalName})
    `.execute(db);
    const row = result.rows[0];
    if (row === undefined) throw new Error('console_tenant returned no row');
    return { principalId: row.principal_id, projectId: row.project_id };
  },

  // The tenant of a console or public demo mandate, or undefined for any other
  // contract, including a mandate made through /v1.
  ofMandate: async (
    db: Tx,
    network: string,
    contractAddress: string,
  ): Promise<ConsoleMandateRef | undefined> => {
    const result = await sql<{ principal_id: string; project_id: string; mandate_id: string }>`
      select principal_id, project_id, mandate_id
        from ujira.console_mandate_tenant(${network}, ${contractAddress})
    `.execute(db);
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : { principalId: row.principal_id, projectId: row.project_id, mandateId: row.mandate_id };
  },

  // Every registry mandate on the network, oldest first.
  registry: async (db: Tx, network: string): Promise<ConsoleRegistryRow[]> => {
    const result = await sql<{
      principal_id: string;
      project_id: string;
      mandate_id: string;
      contract_address: string;
      principal_wallet: string;
      created_at: Date;
      created_tx_hash: Buffer | null;
      recipients: unknown;
    }>`
      select principal_id, project_id, mandate_id, contract_address, principal_wallet,
             created_at, created_tx_hash, recipients
        from ujira.console_registry(${network})
    `.execute(db);
    return result.rows.map((row) => ({
      principalId: row.principal_id,
      projectId: row.project_id,
      mandateId: row.mandate_id,
      contractAddress: row.contract_address,
      principalWallet: row.principal_wallet,
      createdAt: row.created_at,
      createdTxHash: row.created_tx_hash === null ? null : bytesHex32(row.created_tx_hash),
      recipients: row.recipients,
    }));
  },
};

export const consoleMandates = {
  // Marks one of the transaction's mandates as the console's. Marking it again
  // changes nothing, whatever kind the second call names.
  register: async (
    db: Tx,
    input: { readonly mandateId: string; readonly kind: ConsoleMandateKind },
  ): Promise<void> => {
    await db
      .insertInto('ujira.console_mandates')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        mandate_id: input.mandateId,
        kind: input.kind,
      })
      // Idempotent for the tenant that holds the mandate; any other tenant hits
      // the primary key and fails, rather than being told nothing happened.
      .onConflict((conflict) =>
        conflict.columns(['principal_id', 'project_id', 'mandate_id']).doNothing(),
      )
      .execute();
  },

  get: async (
    db: Tx,
    mandateId: string,
  ): Promise<{ readonly kind: ConsoleMandateKind; readonly recipients: unknown } | undefined> => {
    const row = await db
      .selectFrom('ujira.console_mandates')
      .select(['kind', 'recipients'])
      .where('mandate_id', '=', mandateId)
      .executeTakeFirst();
    if (row === undefined) return undefined;
    if (row.kind !== 'registry' && row.kind !== 'public_demo') {
      throw new Error('a console mandate row holds a kind this code does not know');
    }
    return { kind: row.kind, recipients: row.recipients };
  },

  // Replaces the console's recipient names for the mandate. False when the
  // transaction has no such console mandate, or it already held exactly these.
  setRecipients: async (
    db: Tx,
    mandateId: string,
    recipients: readonly unknown[],
  ): Promise<boolean> => {
    const value = JSON.stringify(recipients);
    const result = await db
      .updateTable('ujira.console_mandates')
      .set({ recipients: value })
      .where('mandate_id', '=', mandateId)
      .where(sql<boolean>`recipients is distinct from ${value}::jsonb`)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

const receiptColumns = [
  'task_id',
  'principal_wallet',
  'agent',
  'network',
  'recipient',
  'destination',
  'amount',
  'asset',
  'rail',
  'outcome',
  'reason',
  'blocked_by',
  'contract_error',
  'payout_id',
  'tx_hash',
  'request_tx_hash',
  'sdp_disbursement_id',
  'sdp_payment_id',
  'sdp_tx_hash',
  'settles_as',
  'created_at',
  'updated_at',
] as const;

// Every column an upsert may change, compared as one row so an identical
// receipt is not written again.
const CHANGED = sql<boolean>`(
  receipt_log.principal_wallet, receipt_log.agent, receipt_log.network, receipt_log.recipient,
  receipt_log.destination, receipt_log.amount, receipt_log.asset, receipt_log.rail,
  receipt_log.outcome, receipt_log.reason, receipt_log.blocked_by, receipt_log.contract_error,
  receipt_log.payout_id, receipt_log.tx_hash, receipt_log.request_tx_hash,
  receipt_log.sdp_disbursement_id, receipt_log.sdp_payment_id, receipt_log.sdp_tx_hash,
  receipt_log.settles_as, receipt_log.created_at, receipt_log.updated_at
) is distinct from (
  excluded.principal_wallet, excluded.agent, excluded.network, excluded.recipient,
  excluded.destination, excluded.amount, excluded.asset, excluded.rail,
  excluded.outcome, excluded.reason, excluded.blocked_by, excluded.contract_error,
  excluded.payout_id, excluded.tx_hash, excluded.request_tx_hash,
  excluded.sdp_disbursement_id, excluded.sdp_payment_id, excluded.sdp_tx_hash,
  excluded.settles_as, excluded.created_at, excluded.updated_at
)`;

function toEntry(row: {
  task_id: string;
  principal_wallet: string;
  agent: string;
  network: string;
  recipient: string;
  destination: string;
  amount: string;
  asset: string;
  rail: string;
  outcome: string;
  reason: string | null;
  blocked_by: string | null;
  contract_error: string | null;
  payout_id: Buffer | null;
  tx_hash: Buffer | null;
  request_tx_hash: Buffer | null;
  sdp_disbursement_id: string | null;
  sdp_payment_id: string | null;
  sdp_tx_hash: Buffer | null;
  settles_as: string | null;
  created_at: Date;
  updated_at: Date;
}): ReceiptLogEntry {
  const blockedBy = blockedByOf(row.blocked_by);
  const settlesAs = settlesAsOf(row.settles_as);
  // Absent fields stay absent, as they are in the file.
  return {
    taskId: row.task_id,
    principalWallet: row.principal_wallet,
    agent: row.agent,
    network: row.network,
    recipient: row.recipient,
    destination: row.destination,
    amount: BigInt(row.amount),
    asset: row.asset,
    rail: row.rail,
    outcome: outcomeOf(row.outcome),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(blockedBy === undefined ? {} : { blockedBy }),
    ...(row.contract_error === null
      ? {}
      : { contractError: Number.parseInt(row.contract_error, 10) }),
    ...(row.payout_id === null ? {} : { payoutId: bytesHex32(row.payout_id) }),
    ...(row.tx_hash === null ? {} : { txHash: bytesHex32(row.tx_hash) }),
    ...(row.request_tx_hash === null ? {} : { requestTxHash: bytesHex32(row.request_tx_hash) }),
    ...(row.sdp_disbursement_id === null ? {} : { sdpDisbursementId: row.sdp_disbursement_id }),
    ...(row.sdp_payment_id === null ? {} : { sdpPaymentId: row.sdp_payment_id }),
    ...(row.sdp_tx_hash === null ? {} : { sdpTxHash: bytesHex32(row.sdp_tx_hash) }),
    ...(settlesAs === undefined ? {} : { settlesAs }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const receiptLog = {
  // Inserts the receipt of the task, or replaces the one the mandate holds for
  // it. A mandate that is not one of the transaction's console mandates is
  // refused by its key, 23503.
  upsert: async (db: Tx, mandateId: string, entry: ReceiptLogEntry): Promise<UpsertResult> => {
    const values = {
      principal_wallet: entry.principalWallet,
      agent: entry.agent,
      network: entry.network,
      recipient: entry.recipient,
      destination: entry.destination,
      amount: entry.amount.toString(),
      asset: entry.asset,
      rail: entry.rail,
      outcome: entry.outcome,
      reason: entry.reason ?? null,
      blocked_by: entry.blockedBy ?? null,
      contract_error: entry.contractError ?? null,
      payout_id: optionalHash(entry.payoutId, 'payoutId'),
      tx_hash: optionalHash(entry.txHash, 'txHash'),
      request_tx_hash: optionalHash(entry.requestTxHash, 'requestTxHash'),
      sdp_disbursement_id: entry.sdpDisbursementId ?? null,
      sdp_payment_id: entry.sdpPaymentId ?? null,
      sdp_tx_hash: optionalHash(entry.sdpTxHash, 'sdpTxHash'),
      settles_as: entry.settlesAs ?? null,
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
    };
    const row = await db
      .insertInto('ujira.receipt_log')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        mandate_id: mandateId,
        task_id: entry.taskId,
        ...values,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['principal_id', 'project_id', 'mandate_id', 'task_id'])
          .doUpdateSet(values)
          .where(CHANGED),
      )
      // xmax is zero only on a row this statement inserted.
      .returning(sql<boolean>`xmax = 0`.as('inserted'))
      .executeTakeFirst();
    if (row === undefined) return 'unchanged';
    return row.inserted ? 'inserted' : 'updated';
  },

  find: async (db: Tx, mandateId: string, taskId: string): Promise<ReceiptLogEntry | undefined> => {
    const row = await db
      .selectFrom('ujira.receipt_log')
      .select(receiptColumns)
      .where('mandate_id', '=', mandateId)
      .where('task_id', '=', taskId)
      .executeTakeFirst();
    return row === undefined ? undefined : toEntry(row);
  },

  // Newest first by the engine's update time; of two updated in the same
  // instant, the one first written later comes first.
  list: async (
    db: Tx,
    mandateId: string,
    filter: ReceiptLogFilter = {},
  ): Promise<ReceiptLogEntry[]> => {
    let query = db
      .selectFrom('ujira.receipt_log')
      .select(receiptColumns)
      .where('mandate_id', '=', mandateId)
      .orderBy('updated_at', 'desc')
      .orderBy('seq', 'desc');
    if (filter.taskId !== undefined) query = query.where('task_id', '=', filter.taskId);
    if (filter.outcome !== undefined) query = query.where('outcome', '=', filter.outcome);
    if (filter.limit !== undefined) query = query.limit(Math.max(0, Math.trunc(filter.limit)));
    return (await query.execute()).map(toEntry);
  },

  // How many receipts the transaction's project holds, for an import's report.
  count: async (db: Tx): Promise<number> => {
    const row = await db
      .selectFrom('ujira.receipt_log')
      .select(sql<string>`count(*)`.as('count'))
      .executeTakeFirstOrThrow();
    return Number.parseInt(row.count, 10);
  },
};

export const faucetClaims = {
  // Oldest first, the order the file keeps them in.
  all: async (db: Tx): Promise<FaucetClaimRow[]> => {
    const rows = await db
      .selectFrom('demo.faucet_claims')
      .select(['address', 'tx_hash', 'claimed_at'])
      .orderBy('claimed_at')
      .orderBy('address')
      .execute();
    return rows.map((row) => ({
      address: row.address,
      txHash: bytesHex32(row.tx_hash),
      claimedAt: row.claimed_at,
    }));
  },

  // Keeps the latest claim per address, and forgets the ones the caller let go
  // past its cap. Unchanged when the claim is already the one held.
  record: async (
    db: Tx,
    claim: FaucetClaimRow,
    forget: readonly string[] = [],
  ): Promise<UpsertResult> => {
    const values = { tx_hash: hex32Bytes(claim.txHash, 'txHash'), claimed_at: claim.claimedAt };
    const row = await db
      .insertInto('demo.faucet_claims')
      .values({ address: claim.address, ...values })
      .onConflict((conflict) =>
        conflict
          .column('address')
          .doUpdateSet(values)
          .where(
            sql<boolean>`(faucet_claims.tx_hash, faucet_claims.claimed_at) is distinct from (excluded.tx_hash, excluded.claimed_at)`,
          ),
      )
      .returning(sql<boolean>`xmax = 0`.as('inserted'))
      .executeTakeFirst();
    if (forget.length > 0) {
      await db
        .deleteFrom('demo.faucet_claims')
        .where('address', 'in', [...forget])
        .execute();
    }
    if (row === undefined) return 'unchanged';
    return row.inserted ? 'inserted' : 'updated';
  },
};

// For the cross-tenant tests, which need a case for each tenant method here.
export const consoleStoreRepositories = { consoleMandates, receiptLog } as const;
