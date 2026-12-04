// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Issuing the one receipt a finished payout gets. It runs inside the worker
// job's tenant transaction, as the worker login, which is the only one that
// may write a receipt. The database copies the outcome and the money from
// the payout, and the receipt is unique on the payout, so running this twice,
// or two runs racing, leaves exactly one receipt: the second finds the first.
//
// The receipt is sealed in the same transaction: the hash of its document as
// it reads now, signed when a receipt key is set. So no receipt is ever
// issued without a record of what it said when it was, and a seal is as
// unique as its receipt.
//
// No chain call is made here. A paid payout already recorded the transaction
// that paid it on its leg; the receipt references it, and the chain is read
// when someone asks to verify. Seals reach the chain later, in batches, from
// the worker's seal sweep, so a chain that is down never holds a receipt up.

import type { ChainAdapter, MessageSigner } from '../chain/adapter.js';
import {
  payoutLegs,
  payouts,
  receipts,
  receiptSeals,
  type IssuedReceipt,
  type TenantSession,
} from '../db/index.js';
import { isTerminal } from '../payouts/status.js';
import { ReceiptNoTransactionError, ReceiptNotFinishedError } from './errors.js';
import { receiptFromDetail } from './model.js';
import { sealFor } from './seal.js';

type Tx = Parameters<Parameters<TenantSession['transaction']>[0]>[0];

/** Undefined when the tenant has no such payout. */
export async function issueReceipt(
  tx: Tx,
  payoutId: string,
  chain: Pick<ChainAdapter, 'receiptRef'>,
  signer?: MessageSigner,
): Promise<IssuedReceipt | undefined> {
  const payout = await payouts.get(tx, payoutId);
  if (payout === undefined) return undefined;
  if (!isTerminal(payout.status)) throw new ReceiptNotFinishedError();
  let ref: string | null = null;
  if (payout.status === 'paid') {
    // Every leg of a payout is paid by the one execute transaction.
    const [first] = await payoutLegs.list(tx, payout.id);
    if (first?.txHash === null || first?.txHash === undefined) {
      throw new ReceiptNoTransactionError();
    }
    ref = chain.receiptRef(first.txHash, 0);
  }
  const issued = await receipts.issue(tx, payout.id, ref);
  const [detail] = await receipts.details(tx, [issued.receipt]);
  // The receipt was written or read in this transaction, under this tenant.
  if (detail === undefined) throw new Error('an issued receipt cannot be read');
  await receiptSeals.seal(tx, sealFor(receiptFromDetail(detail), signer));
  return issued;
}
