// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The one transaction that opens a principal's Stellar account with the
// reserves paid by the sponsor: the sponsor begins sponsoring the new
// account, creates it with nothing in it, the new account adds its USDC
// trustline, and the new account ends the sponsorship. Stellar applies all
// four or none.
//
// The sponsor is the transaction's source, since the account it opens does
// not exist yet to be one, so the sponsor pays the fee too. The owner signs
// for the two operations that name its account, and those two can only add a
// trustline and close the sponsorship: nothing in the transaction can move
// anything the owner holds, and the sponsor never becomes a signer on the
// account. openingProblem is the check that holds the server to that before
// the sponsor signs.

import {
  Account,
  Asset,
  Operation,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';

import { OWN_SEND_INCLUSION_FEE } from './source-send.js';

/**
 * The network's base reserve in stroops. Validators can vote it to a new
 * value; it has been half an XLM since 2019. A change only moves what the
 * caps count, never what the network locks.
 */
export const BASE_RESERVE_STROOPS = 5_000_000n;

/** An account locks two base reserves and a trustline one more: 1.5 XLM. */
export const OPENING_RESERVE_STROOPS = 3n * BASE_RESERVE_STROOPS;

/** Four operations at the sponsor's own inclusion bid, so a busy ledger still takes it. */
export const OPENING_OPERATIONS = 4;
export const OPENING_MAX_FEE_STROOPS = BigInt(OWN_SEND_INCLUSION_FEE) * BigInt(OPENING_OPERATIONS);

/** The largest trustline limit, which is what a trustline with no limit named gets. */
const NO_LIMIT = '922337203685.4775807';
const NOTHING = '0.0000000';

export interface OpeningParts {
  /** The sponsor as the network has it now, at the sequence this transaction will take. */
  readonly source: Account;
  readonly owner: string;
  readonly asset: { readonly code: string; readonly issuer: string };
  readonly passphrase: string;
  /** Unix seconds after which the network refuses it. */
  readonly maxTime: number;
}

export function openingTx(p: OpeningParts): Transaction {
  const sponsor = p.source.accountId();
  return new TransactionBuilder(p.source, {
    fee: OWN_SEND_INCLUSION_FEE,
    networkPassphrase: p.passphrase,
    timebounds: { minTime: 0, maxTime: p.maxTime },
  })
    .addOperation(
      Operation.beginSponsoringFutureReserves({ sponsoredId: p.owner, source: sponsor }),
    )
    .addOperation(
      Operation.createAccount({ destination: p.owner, startingBalance: '0', source: sponsor }),
    )
    .addOperation(
      Operation.changeTrust({ asset: new Asset(p.asset.code, p.asset.issuer), source: p.owner }),
    )
    .addOperation(Operation.endSponsoringFutureReserves({ source: p.owner }))
    .build();
}

/**
 * Why `tx` is not exactly the opening of `owner`'s account by `sponsor`, or
 * null when it is. Any other operation, any other source, a starting balance
 * or a memo is refused, so a stored envelope that was changed can never get
 * the sponsor's signature.
 */
export function openingProblem(
  tx: Transaction,
  owner: string,
  sponsor: string,
  asset: { readonly code: string; readonly issuer: string },
): string | null {
  if (tx.source !== sponsor) return 'its source is not the sponsor';
  if (tx.memo.type !== 'none') return 'it carries a memo';
  if (BigInt(tx.fee) > OPENING_MAX_FEE_STROOPS) return 'it bids more than the opening fee';
  const ops = tx.operations;
  if (ops.length !== OPENING_OPERATIONS) return 'it does not have the four opening operations';
  const [begin, create, trust, end] = ops;
  if (
    begin?.type !== 'beginSponsoringFutureReserves' ||
    begin.source !== sponsor ||
    begin.sponsoredId !== owner
  ) {
    return 'it does not begin with the sponsor sponsoring the new account';
  }
  if (
    create?.type !== 'createAccount' ||
    create.source !== sponsor ||
    create.destination !== owner ||
    create.startingBalance !== NOTHING
  ) {
    return 'it does not create the new account empty, from the sponsor';
  }
  if (
    trust?.type !== 'changeTrust' ||
    trust.source !== owner ||
    !(trust.line instanceof Asset) ||
    trust.line.getCode() !== asset.code ||
    trust.line.getIssuer() !== asset.issuer ||
    trust.limit !== NO_LIMIT
  ) {
    return 'it does not add the trustline for the asset mandates hold';
  }
  if (end?.type !== 'endSponsoringFutureReserves' || end.source !== owner) {
    return 'it does not end the sponsorship from the new account';
  }
  return null;
}
