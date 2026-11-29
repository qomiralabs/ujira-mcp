// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The receipt log in Postgres, for UJIRA_STORE=postgres. It keeps exactly what
// the file log keeps, one receipt per mandate and task, under the tenant that
// owns the mandate: a console mandate's under its owner's principal, the public
// demo's under the demo's own.
//
// A receipt names its mandate by contract. The engine pays only from the
// console's mandates, each registered before its first payout, and from the
// public demo mandate, which is registered here the first time it writes,
// from the principal and agent its receipt names. Any other contract is
// refused, so a receipt never lands under a tenant picked by guesswork.

import {
  receiptLog,
  type Database,
  type ConsoleMandateRef,
  type ReceiptLogEntry,
  type UpsertResult,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import { railName } from '../rails/rail.js';
import { consoleTime, type ConsoleTenants } from '../tenancy/console-tenants.js';
import type { Receipt, ReceiptFilter, ReceiptStore } from './log.js';

export interface PostgresReceiptStoreOptions {
  readonly db: Database;
  readonly tenants: ConsoleTenants;
  /**
   * Whether a contract the console does not know is a public demo mandate,
   * whose receipts go to the demo's principal. The server names the one demo
   * mandate it runs; an import of old files takes every unknown one.
   */
  readonly publicDemo: (contract: string) => boolean;
}

export function receiptToEntry(r: Receipt): ReceiptLogEntry {
  return {
    taskId: r.task_id,
    principalWallet: r.principal,
    agent: r.agent,
    network: r.network,
    recipient: r.recipient,
    destination: r.destination,
    amount: r.amount,
    asset: r.asset,
    rail: r.rail,
    outcome: r.outcome,
    ...(r.reason === undefined ? {} : { reason: r.reason }),
    ...(r.blocked_by === undefined ? {} : { blockedBy: r.blocked_by }),
    ...(r.contract_error === undefined ? {} : { contractError: r.contract_error }),
    ...(r.payout_id === undefined ? {} : { payoutId: r.payout_id }),
    ...(r.tx_hash === undefined ? {} : { txHash: r.tx_hash }),
    ...(r.request_tx_hash === undefined ? {} : { requestTxHash: r.request_tx_hash }),
    ...(r.sdp_disbursement_id === undefined ? {} : { sdpDisbursementId: r.sdp_disbursement_id }),
    ...(r.sdp_payment_id === undefined ? {} : { sdpPaymentId: r.sdp_payment_id }),
    ...(r.sdp_tx_hash === undefined ? {} : { sdpTxHash: r.sdp_tx_hash }),
    ...(r.settles_as === undefined ? {} : { settlesAs: r.settles_as }),
    createdAt: consoleTime(r.created_at, 'created_at'),
    updatedAt: consoleTime(r.updated_at, 'updated_at'),
  };
}

export function entryToReceipt(mandate: string, e: ReceiptLogEntry): Receipt {
  return {
    task_id: e.taskId,
    mandate,
    principal: e.principalWallet,
    agent: e.agent,
    network: e.network,
    recipient: e.recipient,
    destination: e.destination,
    amount: e.amount,
    asset: e.asset,
    rail: railName.parse(e.rail),
    outcome: e.outcome,
    ...(e.reason === undefined ? {} : { reason: e.reason }),
    ...(e.blockedBy === undefined ? {} : { blocked_by: e.blockedBy }),
    ...(e.contractError === undefined ? {} : { contract_error: e.contractError }),
    ...(e.payoutId === undefined ? {} : { payout_id: e.payoutId }),
    ...(e.txHash === undefined ? {} : { tx_hash: e.txHash }),
    ...(e.requestTxHash === undefined ? {} : { request_tx_hash: e.requestTxHash }),
    ...(e.sdpDisbursementId === undefined ? {} : { sdp_disbursement_id: e.sdpDisbursementId }),
    ...(e.sdpPaymentId === undefined ? {} : { sdp_payment_id: e.sdpPaymentId }),
    ...(e.sdpTxHash === undefined ? {} : { sdp_tx_hash: e.sdpTxHash }),
    ...(e.settlesAs === undefined ? {} : { settles_as: e.settlesAs }),
    created_at: e.createdAt.toISOString(),
    updated_at: e.updatedAt.toISOString(),
  };
}

export class PostgresReceiptStore implements ReceiptStore {
  private readonly o: PostgresReceiptStoreOptions;

  constructor(o: PostgresReceiptStoreOptions) {
    this.o = o;
  }

  private async mandateFor(receipt: Receipt): Promise<ConsoleMandateRef> {
    const known = await this.o.tenants.ofMandate(receipt.mandate);
    if (known !== undefined) return known;
    if (!this.o.publicDemo(receipt.mandate)) {
      throw new EngineError(
        'config_invalid',
        'a receipt names a mandate this store does not hold; register the mandate first',
      );
    }
    return this.o.tenants.register(
      { kind: 'public_demo', ownerWallet: receipt.principal },
      { contract: receipt.mandate, principalWallet: receipt.principal, agent: receipt.agent },
      'public_demo',
    );
  }

  /** What the write did, so an import can show a second run wrote nothing. */
  async write(receipt: Receipt): Promise<UpsertResult> {
    const entry = receiptToEntry(receipt);
    const ref = await this.mandateFor(receipt);
    return this.o.db.tenant(ref).transaction((tx) => receiptLog.upsert(tx, ref.mandateId, entry));
  }

  async upsert(receipt: Receipt): Promise<Receipt> {
    await this.write(receipt);
    return receipt;
  }

  async find(mandate: string, taskId: string): Promise<Receipt | undefined> {
    const ref = await this.o.tenants.ofMandate(mandate);
    if (ref === undefined) return undefined;
    const entry = await this.o.db
      .tenant(ref)
      .transaction((tx) => receiptLog.find(tx, ref.mandateId, taskId));
    return entry === undefined ? undefined : entryToReceipt(mandate, entry);
  }

  async list(mandate: string, filter: ReceiptFilter = {}): Promise<Receipt[]> {
    const ref = await this.o.tenants.ofMandate(mandate);
    if (ref === undefined) return [];
    const entries = await this.o.db
      .tenant(ref)
      .transaction((tx) => receiptLog.list(tx, ref.mandateId, filter));
    return entries.map((e) => entryToReceipt(mandate, e));
  }
}
