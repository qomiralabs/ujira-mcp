// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The payout services' database side, on the repositories. Each call is one
// tenant transaction under the caller's project, so a mandate or a recipient
// of another project reads as nothing and cannot be written against.

import {
  feeTerms,
  mandates,
  payoutBatches,
  payoutMethodOf,
  payoutMethods,
  payouts,
  recipients,
  type Database,
  type PayoutJobQueue,
  type PayoutMethod,
} from '../db/index.js';
import type { PayoutBatchStore } from './payout-batch.js';
import type { PayoutStore } from './payout-service.js';

export function databasePayoutStore(db: Database, jobs: PayoutJobQueue): PayoutStore {
  return {
    target: (context, mandateId, recipientId) =>
      db.tenant(context).transaction(async (tx) => {
        const mandate = await mandates.get(tx, mandateId);
        const recipient = await recipients.get(tx, recipientId);
        if (mandate === undefined || recipient?.mandateId !== mandate.id) {
          return { mandate, recipient: undefined, method: null };
        }
        const method = payoutMethodOf(await payoutMethods.forRecipients(tx, [recipient.id]));
        // Read in the same transaction as the payout's target, so the terms
        // are the ones in force when it was asked for.
        const terms = await feeTerms.current(tx, mandate.network, mandate.asset);
        return { mandate, recipient, method: method ?? null, feeTerms: terms ?? null };
      }),

    hasTask: (context, mandateId, taskId) =>
      db
        .tenant(context)
        .transaction(async (tx) => (await payouts.findByTask(tx, mandateId, taskId)) !== undefined),

    recordCheck: (context, methodId, check) =>
      db.tenant(context).transaction(async (tx) => {
        await payoutMethods.recordCheck(tx, methodId, check);
      }),

    create: (context, input) =>
      db.tenant(context).transaction((tx) => payouts.create(tx, input, jobs)),
  };
}

export function databasePayoutBatchStore(db: Database, jobs: PayoutJobQueue): PayoutBatchStore {
  const single = databasePayoutStore(db, jobs);
  return {
    // Four queries whatever the batch's size: the mandate, its recipients,
    // their wallets and the fee terms.
    targets: (context, mandateId, recipientIds) =>
      db.tenant(context).transaction(async (tx) => {
        const mandate = await mandates.get(tx, mandateId);
        if (mandate === undefined) return { mandate, recipients: new Map() };
        const found = (await recipients.getMany(tx, recipientIds)).filter(
          (recipient) => recipient.mandateId === mandate.id,
        );
        const methods = new Map<string, PayoutMethod[]>();
        for (const method of await payoutMethods.forRecipients(
          tx,
          found.map((recipient) => recipient.id),
        )) {
          methods.set(method.recipientId, [...(methods.get(method.recipientId) ?? []), method]);
        }
        const terms = await feeTerms.current(tx, mandate.network, mandate.asset);
        return {
          mandate,
          feeTerms: terms ?? null,
          recipients: new Map(
            found.map((recipient) => [
              recipient.id,
              { recipient, method: payoutMethodOf(methods.get(recipient.id) ?? []) ?? null },
            ]),
          ),
        };
      }),

    takenTasks: (context, mandateId, taskIds) =>
      db.tenant(context).transaction((tx) => payoutBatches.takenTasks(tx, mandateId, taskIds)),

    recordCheck: (context, methodId, check) => single.recordCheck(context, methodId, check),

    find: (context, idempotencyKey) =>
      db.tenant(context).transaction((tx) => payoutBatches.findByKey(tx, idempotencyKey)),

    create: (context, input) =>
      db.tenant(context).transaction((tx) => payoutBatches.create(tx, input, jobs)),
  };
}
