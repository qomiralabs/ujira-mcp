// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Stellar side of forwarding accounts, as functions of their inputs so
// every rule here is tested without a network.
//
// Custody is what this file is about. The account is made with a key UJIRA
// generates, because a wallet cannot hand over a fresh key of its own. That
// key signs the one transaction that opens the account and, inside that same
// transaction, sets its own weight to zero after naming the owner's wallet as
// the only signer. The transaction is all or nothing, so there is never a
// ledger in which the generated key can move funds, and the key is never
// stored. What the account looks like afterwards is read back and judged, so
// the rule holds by what anyone can see on chain, not by what this code says.
//
// A forward is a transfer by the asset contract from the forwarding account
// to the mandate, and nothing else: the check below refuses any other
// contract, function, destination, amount or extra operation, so the fee
// sponsor never pays to send funds anywhere but the mandate.

import {
  Asset,
  Contract,
  Operation,
  TransactionBuilder,
  type Account,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';
import { z } from 'zod';

import { ChainError, type ForwardingFault, type IncomingPayment } from '../adapter.js';
import { isAccountAddress, isContractAddress } from './addresses.js';
import { address, i128 } from './codec.js';

/** How long the opening transaction may wait for a ledger before the network refuses it. */
export const OPEN_WINDOW_SECONDS = 120;
/** Per operation, above the base fee so a busy network still takes it; the sponsor pays. */
export const OPEN_FEE_PER_OPERATION = 1_000;
/** The most payment records one Horizon page holds. */
export const MAX_PAYMENTS_PAGE = 200;

/** The classic asset mandates hold, with the contract that moves it. */
export interface ForwardingAsset {
  readonly code: string;
  readonly issuer: string;
  readonly contract: string;
}

const mismatch = (why: string) =>
  new ChainError('SIGNING_REQUEST_MISMATCH', `The forwarding transaction was refused: ${why}`, {
    reason: 'forward_shape',
  });

/**
 * The transaction that opens a forwarding account, unsigned. The sponsor is
 * its source and pays for it; the new account signs for its own operations.
 * The owner is added as signer while the sponsorship is open, so the sponsor
 * pays that reserve too, and the new key's weight goes to zero last, once
 * nothing after it needs its signature.
 */
export function buildOpenTransaction(p: {
  readonly sponsor: Account;
  readonly forwarder: string;
  readonly owner: string;
  readonly asset: Pick<ForwardingAsset, 'code' | 'issuer'>;
  readonly passphrase: string;
}): Transaction {
  const sponsor = p.sponsor.accountId();
  const tx = new TransactionBuilder(p.sponsor, {
    fee: String(OPEN_FEE_PER_OPERATION),
    networkPassphrase: p.passphrase,
  })
    .addOperation(
      Operation.beginSponsoringFutureReserves({ source: sponsor, sponsoredId: p.forwarder }),
    )
    .addOperation(
      Operation.createAccount({ source: sponsor, destination: p.forwarder, startingBalance: '0' }),
    )
    .addOperation(
      Operation.changeTrust({
        source: p.forwarder,
        asset: new Asset(p.asset.code, p.asset.issuer),
      }),
    )
    .addOperation(
      Operation.setOptions({
        source: p.forwarder,
        signer: { ed25519PublicKey: p.owner, weight: 1 },
        lowThreshold: 1,
        medThreshold: 1,
        highThreshold: 1,
      }),
    )
    .addOperation(Operation.endSponsoringFutureReserves({ source: p.forwarder }))
    .addOperation(Operation.setOptions({ source: p.forwarder, masterWeight: 0 }))
    .setTimeout(OPEN_WINDOW_SECONDS)
    .build();
  checkOpenTransaction(tx, { sponsor, forwarder: p.forwarder, owner: p.owner, asset: p.asset });
  return tx;
}

/**
 * Refuses an opening transaction that is not exactly the six operations
 * above for this account, owner and asset. Run before the sponsor signs: its
 * signature pays for whatever the envelope says.
 */
export function checkOpenTransaction(
  tx: Transaction,
  want: {
    readonly sponsor: string;
    readonly forwarder: string;
    readonly owner: string;
    readonly asset: Pick<ForwardingAsset, 'code' | 'issuer'>;
  },
): void {
  if (want.owner === want.forwarder || want.owner === want.sponsor) {
    throw mismatch('the owner must be a wallet of its own');
  }
  const ops = tx.operations;
  const [begin, create, trust, signer, end, lock] = ops;
  const ok =
    tx.source === want.sponsor &&
    ops.length === 6 &&
    begin?.type === 'beginSponsoringFutureReserves' &&
    begin.source === want.sponsor &&
    begin.sponsoredId === want.forwarder &&
    create?.type === 'createAccount' &&
    create.source === want.sponsor &&
    create.destination === want.forwarder &&
    create.startingBalance === '0.0000000' &&
    trust?.type === 'changeTrust' &&
    trust.source === want.forwarder &&
    trust.line instanceof Asset &&
    trust.line.getCode() === want.asset.code &&
    trust.line.getIssuer() === want.asset.issuer &&
    signer?.type === 'setOptions' &&
    signer.source === want.forwarder &&
    signer.signer !== undefined &&
    'ed25519PublicKey' in signer.signer &&
    signer.signer.ed25519PublicKey === want.owner &&
    signer.signer.weight === 1 &&
    signer.masterWeight === undefined &&
    signer.lowThreshold === 1 &&
    signer.medThreshold === 1 &&
    signer.highThreshold === 1 &&
    signer.setFlags === undefined &&
    signer.homeDomain === undefined &&
    signer.inflationDest === undefined &&
    end?.type === 'endSponsoringFutureReserves' &&
    end.source === want.forwarder &&
    lock?.type === 'setOptions' &&
    lock.source === want.forwarder &&
    lock.masterWeight === 0 &&
    lock.signer === undefined &&
    lock.lowThreshold === undefined &&
    lock.medThreshold === undefined &&
    lock.highThreshold === undefined;
  if (!ok) throw mismatch('it is not the transaction that opens a forwarding account');
}

/** Who may sign for an account, and what it trusts, as the chain holds it. */
export interface AccountAuthority {
  readonly signers: readonly { readonly key: string; readonly weight: number }[];
  readonly thresholds: { readonly low: number; readonly med: number; readonly high: number };
  /** CODE:ISSUER of each trustline. */
  readonly trustlines: readonly string[];
}

/**
 * Everything that makes an account unsafe or unusable as a forwarding
 * account, or nothing. The owner must be able to do everything alone, and no
 * other key may count at all, the account's own key included.
 */
export function forwardingFaults(
  account: string,
  view: AccountAuthority,
  owner: string,
  asset: Pick<ForwardingAsset, 'code' | 'issuer'>,
): readonly ForwardingFault[] {
  const faults: ForwardingFault[] = [];
  const weighted = view.signers.filter((s) => s.weight > 0);
  if (weighted.some((s) => s.key === account)) faults.push('master_key_active');
  const mine = weighted.find((s) => s.key === owner);
  const { low, med, high } = view.thresholds;
  if (mine === undefined || mine.weight < Math.max(low, med, high, 1)) {
    faults.push('owner_not_signer');
  }
  if (weighted.some((s) => s.key !== owner && s.key !== account)) faults.push('extra_signer');
  if (!view.trustlines.includes(`${asset.code}:${asset.issuer}`)) faults.push('no_trustline');
  return faults;
}

const HEX64 = /^[0-9a-f]{64}$/;
const shape = (what: string) =>
  new ChainError('UNAVAILABLE', `Horizon answered ${what} in an unexpected shape`, {
    reason: 'horizon_unavailable',
  });

const horizonAuthority = z.object({
  account_id: z.string(),
  signers: z.array(z.object({ key: z.string().max(69), weight: z.int().min(0).max(255) })).max(21),
  thresholds: z.object({
    low_threshold: z.int().min(0).max(255),
    med_threshold: z.int().min(0).max(255),
    high_threshold: z.int().min(0).max(255),
  }),
  balances: z.array(
    z.object({
      asset_type: z.string(),
      asset_code: z.string().optional(),
      asset_issuer: z.string().optional(),
    }),
  ),
});

/** Horizon's account record as the authority it describes. */
export function authorityFromHorizon(body: unknown): AccountAuthority {
  const read = horizonAuthority.safeParse(body);
  if (!read.success) throw shape('an account');
  const a = read.data;
  return {
    signers: a.signers.map((s) => ({ key: s.key, weight: s.weight })),
    thresholds: {
      low: a.thresholds.low_threshold,
      med: a.thresholds.med_threshold,
      high: a.thresholds.high_threshold,
    },
    trustlines: a.balances.flatMap((b) =>
      b.asset_code === undefined || b.asset_issuer === undefined
        ? []
        : [`${b.asset_code}:${b.asset_issuer}`],
    ),
  };
}

const balanceChange = z.object({
  asset_type: z.string().max(32),
  asset_code: z.string().max(12).optional(),
  asset_issuer: z.string().max(69).optional(),
  type: z.string().max(32),
  from: z.string().max(69).optional(),
  to: z.string().max(69).optional(),
  amount: z.string().max(64),
});

const paymentRecord = z.object({
  id: z.string().regex(/^[0-9]{1,20}$/),
  paging_token: z.string().regex(/^[0-9-]{1,64}$/),
  type: z.string().max(64),
  transaction_hash: z.string().regex(HEX64),
  transaction_successful: z.boolean().optional(),
  created_at: z.iso.datetime(),
  from: z.string().max(69).optional(),
  to: z.string().max(69).optional(),
  asset_type: z.string().max(32).optional(),
  asset_code: z.string().max(12).optional(),
  asset_issuer: z.string().max(69).optional(),
  amount: z.string().max(64).optional(),
  funder: z.string().max(69).optional(),
  account: z.string().max(69).optional(),
  starting_balance: z.string().max(64).optional(),
  into: z.string().max(69).optional(),
  asset_balance_changes: z.array(balanceChange).max(100).nullish(),
  transaction: z
    .object({ memo_type: z.string().max(16), memo: z.string().max(128).optional() })
    .optional(),
});

const paymentsPage = z.object({
  _embedded: z.object({ records: z.array(paymentRecord).max(MAX_PAYMENTS_PAGE) }),
});

export type HorizonPayment = z.output<typeof paymentRecord>;

/** One page of Horizon's payments for an account, as records this module reads. */
export function paymentsFromHorizon(body: unknown): readonly HorizonPayment[] {
  const read = paymentsPage.safeParse(body);
  if (!read.success) throw shape('payments');
  return read.data._embedded.records;
}

// Every Stellar amount is written with seven decimals.
const AMOUNT = /^(0|[1-9][0-9]{0,30})\.([0-9]{7})$/;

function minorOf(amount: string | undefined): bigint {
  const match = AMOUNT.exec(amount ?? '');
  if (match?.[1] === undefined || match[2] === undefined) throw shape('an amount');
  return BigInt(match[1]) * 10_000_000n + BigInt(match[2]);
}

function assetOf(r: {
  readonly asset_type?: string | undefined;
  readonly asset_code?: string | undefined;
  readonly asset_issuer?: string | undefined;
}): string {
  if (r.asset_type === 'native') return 'native';
  if (r.asset_code === undefined || r.asset_issuer === undefined) throw shape('an asset');
  return `${r.asset_code}:${r.asset_issuer}`;
}

const MEMO_TYPES = new Set(['text', 'id', 'hash', 'return']);
// Control characters would make a memo that reads like another one on screen.
const CONTROL = /\p{Cc}/gu;

function memoOf(r: HorizonPayment): IncomingPayment['memo'] {
  const tx = r.transaction;
  if (tx === undefined || !MEMO_TYPES.has(tx.memo_type)) return null;
  const value = (tx.memo ?? '').replace(CONTROL, '').slice(0, 64);
  return { type: tx.memo_type as 'text' | 'id' | 'hash' | 'return', value };
}

/**
 * The payments into `account` in a page of records, oldest first. A payment
 * out of the account, the opening transfer of no funds, and anything that
 * failed are not deposits. A merge into the account carries no amount, so it
 * is counted as skipped and shows only in the account's balance.
 */
export function incomingFrom(
  records: readonly HorizonPayment[],
  account: string,
  asset: Pick<ForwardingAsset, 'code' | 'issuer'>,
  cursor: string | null,
): { payments: IncomingPayment[]; cursor: string | null; skipped: number } {
  const forwardable = `${asset.code}:${asset.issuer}`;
  const payments: IncomingPayment[] = [];
  let next = cursor;
  let skipped = 0;
  for (const r of records) {
    next = r.paging_token;
    if (r.transaction_successful === false) continue;
    const base = { txHash: r.transaction_hash, memo: memoOf(r), at: new Date(r.created_at) };
    switch (r.type) {
      case 'payment':
      case 'path_payment_strict_receive':
      case 'path_payment_strict_send': {
        if (r.to !== account) break;
        if (r.from === undefined) throw shape('a payment');
        const kind = assetOf(r);
        payments.push({
          ...base,
          id: r.id,
          from: r.from,
          asset: kind,
          forwardable: kind === forwardable,
          amount: minorOf(r.amount),
        });
        break;
      }
      case 'create_account': {
        if (r.account !== account || r.funder === undefined) break;
        const amount = minorOf(r.starting_balance);
        if (amount === 0n) break;
        payments.push({
          ...base,
          id: r.id,
          from: r.funder,
          asset: 'native',
          forwardable: false,
          amount,
        });
        break;
      }
      case 'invoke_host_function': {
        (r.asset_balance_changes ?? []).forEach((change, index) => {
          if (change.type !== 'transfer' || change.to !== account) return;
          if (change.from === undefined) throw shape('a transfer');
          const kind = assetOf(change);
          payments.push({
            ...base,
            id: `${r.id}-${String(index)}`,
            from: change.from,
            asset: kind,
            forwardable: kind === forwardable,
            amount: minorOf(change.amount),
          });
        });
        break;
      }
      case 'account_merge':
        if (r.into === account) skipped += 1;
        break;
      default:
        break;
    }
  }
  return { payments: payments.filter((p) => p.amount > 0n), cursor: next, skipped };
}

/** The contract call a forward makes, as the one host function it may hold. */
function forwardCall(p: {
  readonly asset: string;
  readonly forwarder: string;
  readonly mandate: string;
  readonly amount: bigint;
}): xdr.Operation {
  return new Contract(p.asset).call(
    'transfer',
    address(p.forwarder),
    address(p.mandate),
    i128(p.amount),
  );
}

/**
 * Refuses any transaction that is not one transfer of `amount` by the asset
 * contract from the forwarding account to the mandate, with the forwarding
 * account as its source and no authorization but its own for that transfer.
 * The destination must be a contract, so a forward can never pay an account.
 */
export function checkForwardTransaction(
  tx: Transaction,
  want: {
    readonly asset: string;
    readonly forwarder: string;
    readonly mandate: string;
    readonly amount: bigint;
  },
): void {
  if (!isAccountAddress(want.forwarder)) throw mismatch('the source is not an account');
  if (!isContractAddress(want.mandate)) throw mismatch('a forward only pays a mandate contract');
  if (want.amount <= 0n) throw mismatch('the amount is not positive');
  if (tx.source !== want.forwarder) throw mismatch('its source is not the forwarding account');
  if (tx.memo.type !== 'none') throw mismatch('a forward carries no memo');
  const [op] = tx.operations;
  if (tx.operations.length !== 1 || op?.type !== 'invokeHostFunction') {
    throw mismatch('it is not one contract call');
  }
  if (op.source !== undefined && op.source !== want.forwarder) {
    throw mismatch('its operation acts for another account');
  }
  const body = forwardCall(want).body;
  if (body.type !== 'invokeHostFunction') throw mismatch('it is not one contract call');
  const expected = body.invokeHostFunctionOp.hostFunction;
  if (op.func.toXdr('base64') !== expected.toXdr('base64')) {
    throw mismatch('it is not a transfer of this amount from this account into this mandate');
  }
  if (expected.type !== 'hostFunctionTypeInvokeContract') throw mismatch('it is not a transfer');
  const call = expected.invokeContract.toXdr('base64');
  for (const entry of op.auth ?? []) {
    const root = entry.rootInvocation;
    const fn = root.function;
    if (
      entry.credentials.type !== 'sorobanCredentialsSourceAccount' ||
      root.subInvocations.length !== 0 ||
      fn.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
      fn.contractFn.toXdr('base64') !== call
    ) {
      throw mismatch('it authorizes more than this transfer');
    }
  }
}
