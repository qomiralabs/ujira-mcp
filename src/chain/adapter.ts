// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The boundary between UJIRA and a chain. Payouts, receipts, auth and the API
// talk to a ChainAdapter and never to a chain library, so the rules that move
// money are written once and a second network is a second adapter. Every
// call that reaches the network is bounded by its CallOptions, so a stuck
// RPC can delay a payout but never hold a worker forever.

import type { ContractRefusedError } from '../errors.js';
import type { Hex32 } from '../ids.js';
import type {
  AllowEntry,
  Limits,
  MandateConfigView,
  MandateStateView,
  PayoutEntry,
  PayoutRequest,
  TxLookup,
  TxSigner,
} from './types.js';

export type {
  AllowEntry,
  Limits,
  MandateConfigView,
  MandateStateView,
  MessageSigner,
  TxSigner,
} from './types.js';

export const CHAIN_ADAPTER_VERSION = 1;
export type NetworkId = 'stellar:testnet' | 'stellar:pubnet';
// 64 lower case hex digits, the same type the payout ids already use.
export type { Hex32 } from '../ids.js';

/** How long a chain call may take when the caller names no deadline of its own. */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;

/**
 * How long a prepareMandateAction may take. An adapter may have to send and
 * wait for a ledger before it can simulate, such as when a fee sponsor renews
 * contract entries every mandate shares, so a prepare gets a submit's room
 * rather than a read's.
 */
export const PREPARE_TIMEOUT_MS = 100_000;

export interface CallOptions {
  readonly signal: AbortSignal; // every call is bounded; default 10 s
  readonly correlationId: string; // the payout or request id, for logs
}

export interface SigningRequest {
  readonly network: NetworkId;
  readonly xdr: string; // unsigned transaction envelope, base64
  readonly signer: string; // the account that must sign
  readonly action: MandateAction['kind'];
  readonly summary: string; // what the wallet is about to sign, in words
  readonly expiresAt: string; // ISO 8601
}

export type MandateAction =
  | {
      kind: 'create';
      principal: string;
      agent: string;
      executor: string;
      approvers: readonly string[];
      approvalsRequired: number;
      limits: Limits;
      recipients: readonly AllowEntry[];
    }
  | { kind: 'fund'; from: string; amount: bigint }
  | { kind: 'allow_recipients'; entries: readonly AllowEntry[] }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'revoke' }
  | { kind: 'approve'; approver: string; payoutId: Hex32 }
  | { kind: 'reject'; approver: string; payoutId: Hex32 }
  | { kind: 'withdraw'; amount: bigint };

export interface PayoutIntent {
  readonly mandate: string; // contract address
  readonly payoutId: Hex32; // sha256 over the mandate and the task id, as the engine derives it today
  readonly taskRef: Hex32;
  readonly recipientRef: Hex32;
  readonly legs: readonly { readonly destination: string; readonly amount: bigint }[];
  readonly fee: bigint; // 0 on testnet
  readonly deadline: bigint; // unix seconds
}

/**
 * `expiresAt` is when an open payout lapses, in unix seconds by the chain's
 * clock, when the adapter can tell. From then on it can never execute, and the
 * contract lets anyone cancel it, which releases what it holds.
 */
export type ChainPayoutState =
  | { kind: 'absent' }
  | { kind: 'pending'; approvals: number; expiresAt?: bigint }
  | { kind: 'approved'; expiresAt?: bigint }
  | { kind: 'executed' }
  | { kind: 'rejected' }
  | { kind: 'cancelled' };

/** What cancelLapsedPayout found on chain, or did. */
export type LapsedCancel =
  /** Cancelled, by this call when `txHash` is set, or before it. */
  | { readonly kind: 'cancelled'; readonly txHash?: string }
  /** Open and inside its time to live, so nothing was sent. */
  | { readonly kind: 'not_lapsed'; readonly expiresAt: bigint }
  /** Finished some other way. */
  | { readonly kind: 'closed'; readonly status: 'executed' | 'rejected' }
  /** The mandate holds no payout under that id. */
  | { readonly kind: 'absent' };

export type CheckResult = { ok: true } | { ok: false; specError: string }; // e.g. DAILY_CAP_EXCEEDED

/** What a request that landed left on chain: waiting for approvers, or ready to execute. */
export type RequestedState = 'pending' | 'approved';

export interface SendHooks {
  /**
   * Runs once the transaction is signed and before it is sent, with the hash
   * it lands under, so a caller can record the send before it can happen. A
   * throw sends nothing, and the call fails UNAVAILABLE with reason
   * before_send_failed. It may run once more with another hash: the network
   * refused the first send before applying it, for a sequence number another
   * sender took, so the first hash can never land and the second replaces it.
   */
  readonly beforeSend?: (txHash: Hex32) => Promise<void>;
}

/** A network fee the fee sponsor is about to pay for a principal signed transaction. */
export interface SponsoredFee {
  /** The principal signed transaction, as 64 hex digits; the same for every retry of one envelope. */
  readonly innerTxHash: Hex32;
  /** The most the sponsor can be charged, in the network's smallest fee unit. */
  readonly maxFee: bigint;
}

/**
 * What a sponsored submission is charged to. The adapter reserves the fee
 * before anything is sent, so a refusal there sends nothing; once the network
 * has answered it settles at what was charged, or releases the reservation
 * when the network never took the transaction. A timeout does neither: the
 * transaction may still land, so the reservation stands at its maximum.
 */
/** What the chain took from a signed envelope. */
export interface SubmitResult {
  readonly txHash: string;
  /**
   * The address a create deployed, as the chain returned it. Only a create
   * has one; it is absent when the answer carried none.
   */
  readonly contract?: string;
}

export interface FeeBudget {
  /** Throws to refuse the fee; nothing is sent then. */
  reserve(fee: SponsoredFee): Promise<void>;
  /** The transaction is final and `charged` was paid. Must not throw. */
  settle(fee: SponsoredFee, charged: bigint): Promise<void>;
  /** The network refused the transaction before applying it, so nothing was paid. Must not throw. */
  release(fee: SponsoredFee): Promise<void>;
}

export interface ChainAdapter {
  readonly version: typeof CHAIN_ADAPTER_VERSION;
  readonly network: NetworkId;
  health(o: CallOptions): Promise<{ ok: boolean; latestLedger: number }>;
  parseAccount(raw: string): string;
  readMandate(
    contract: string,
    o: CallOptions,
  ): Promise<{ config: MandateConfigView; state: MandateStateView }>;
  prepareMandateAction(
    contract: string | null,
    action: MandateAction,
    o: CallOptions,
  ): Promise<SigningRequest>;
  /**
   * Relays a principal signed envelope. When the adapter has a fee sponsor the
   * envelope goes out inside a fee bump the sponsor pays, charged to `budget`,
   * which is then required; the hash returned is the fee bump's.
   */
  submitSigned(
    signedXdr: string,
    expected: SigningRequest,
    o: CallOptions,
    budget?: FeeBudget,
  ): Promise<SubmitResult>;
  checkPayout(intent: PayoutIntent, agent: string, o: CallOptions): Promise<CheckResult>; // simulation only
  /** `state` is what the contract answered, when the adapter can tell; read payoutState otherwise. */
  requestPayout(
    intent: PayoutIntent,
    agent: TxSigner,
    o: CallOptions,
  ): Promise<{ txHash: string; state?: RequestedState }>;
  executePayout(
    contract: string,
    payoutId: Hex32,
    executor: TxSigner,
    o: CallOptions,
    hooks?: SendHooks,
  ): Promise<{ txHash: string }>;
  payoutState(contract: string, payoutId: Hex32, o: CallOptions): Promise<ChainPayoutState>;
  /**
   * Cancels a payout that has lapsed, signed by `caller`, which is the
   * executor: the contract takes this cancel from anyone once a payout lapsed
   * and refuses it before, so it gives the executor no power any address
   * lacks. Sends nothing for a payout that is not open or not lapsed by the
   * adapter's clock. A refusal is CONTRACT_REFUSED, as for any call.
   */
  cancelLapsedPayout(
    contract: string,
    payoutId: Hex32,
    caller: TxSigner,
    o: CallOptions,
  ): Promise<LapsedCancel>;
  transaction(
    txHash: string,
    o: CallOptions,
  ): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }>;
  checkDestination(
    account: string,
    asset: string,
    o: CallOptions,
  ): Promise<
    | { receivable: true }
    | { receivable: false; reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO' }
  >;
  walletProofMessage(p: {
    purpose: 'sign_in' | 'recipient_wallet';
    address: string;
    origin: string;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
  }): string;
  verifyWalletProof(address: string, message: string, signatureBase64: string): boolean; // SEP-53
  receiptRef(txHash: string, eventIndex: number): string; // ujira:tx:v1:stellar:testnet:<hash>:<index>
  /**
   * What a transaction moved in the asset mandates hold, and the contract
   * functions it called, from the network's full history, so a receipt of any
   * age can be checked against the chain. NOT_FOUND when the network never
   * had the transaction.
   */
  transfers(txHash: string, o: CallOptions): Promise<TransactionTransfers>;
}

/** A transaction read back for the 32 byte digest it carries. */
export type DigestRecord =
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'FAILED'; readonly ledger: number }
  | {
      readonly status: 'SUCCESS';
      readonly ledger: number;
      /** The account that sent it, so a reader can tell who published. */
      readonly source: string;
      /** Null when the transaction carries no digest. */
      readonly digest: string | null;
      /** When the network closed the ledger it is in. */
      readonly at: Date;
    };

/**
 * Puts a 32 byte digest on chain, where anyone can read it with the time it
 * landed and the account that sent it, and reads one back. Apart from
 * ChainAdapter so only the code that publishes or checks digests needs it.
 */
export interface DigestPublisher {
  readonly network: NetworkId;
  /** Sends one transaction from `signer`'s own account, which pays its fee. */
  /** `digest` is 64 lower case hex digits. */
  publishDigest(digest: string, signer: TxSigner, o: CallOptions): Promise<{ txHash: string }>;
  digestRecord(txHash: string, o: CallOptions): Promise<DigestRecord>;
}

/** One movement of the asset mandates hold, in its minor units. */
export interface ChainTransfer {
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
}

/** A contract function a transaction called. */
export interface ContractCall {
  readonly contract: string;
  readonly fn: string;
}

export type TransactionTransfers =
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'FAILED'; readonly ledger: number }
  | {
      readonly status: 'SUCCESS';
      readonly ledger: number;
      readonly calls: readonly ContractCall[];
      readonly transfers: readonly ChainTransfer[];
    };

export const CHAIN_ERROR_CODES = [
  'TIMEOUT',
  'UNAVAILABLE',
  'INVALID_ADDRESS',
  'CONTRACT_REFUSED',
  'TX_FAILED',
  'SIGNATURE_INVALID',
  'SIGNING_REQUEST_MISMATCH',
] as const;
export type ChainErrorCode = (typeof CHAIN_ERROR_CODES)[number];

/**
 * The one error an adapter throws. Messages are safe to show a caller: none
 * carries a key, an RPC URL or a raw response body.
 */
export class ChainError extends Error {
  readonly code: ChainErrorCode;
  /** The mandate spec's error name, such as DAILY_CAP_EXCEEDED; set with CONTRACT_REFUSED. */
  readonly specError: string | undefined;
  /**
   * A finer reason in snake case, such as horizon_unavailable, for the
   * console routes, which answered with these codes before the adapter existed.
   */
  readonly reason: string | undefined;
  /** Set when a transaction was sent, so a caller can look it up before trying again. */
  readonly txHash: string | undefined;

  constructor(
    code: ChainErrorCode,
    message: string,
    options: { specError?: string; reason?: string; txHash?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ChainError';
    this.code = code;
    this.specError = options.specError;
    this.reason = options.reason;
    this.txHash = options.txHash;
  }
}

/** Options for one call, bounded by `timeoutMs` from now. */
export function callOptions(
  correlationId: string,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): CallOptions {
  return { signal: AbortSignal.timeout(timeoutMs), correlationId };
}

/**
 * Runs `work` until it settles or the call's signal aborts, whichever comes
 * first. An abort answers TIMEOUT at once; the work may still finish in the
 * background, so anything it sent must be looked up, never assumed lost.
 */
export async function withDeadline<T>(
  o: CallOptions,
  what: string,
  work: () => Promise<T>,
  mapError: (error: unknown) => ChainError,
): Promise<T> {
  const timeout = () =>
    new ChainError('TIMEOUT', `${what} did not finish before its deadline`, {
      cause: o.signal.reason,
    });
  if (o.signal.aborted) throw timeout();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(timeout());
    };
    o.signal.addEventListener('abort', onAbort, { once: true });
  });
  const running = work().catch((error: unknown) => {
    throw mapError(error);
  });
  // Whichever loses the race must not surface later as an unhandled rejection.
  running.catch(() => undefined);
  aborted.catch(() => undefined);
  try {
    return await Promise.race([running, aborted]);
  } finally {
    if (onAbort !== undefined) o.signal.removeEventListener('abort', onAbort);
  }
}

export interface StatusTx {
  readonly status: number;
  readonly txHash: string;
}

export type RequestSimulation =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly error: ContractRefusedError };

/**
 * One mandate as the single mandate payout engine and the console use it:
 * the full payout record and the contract's numeric answers, which the
 * engine's receipts carry. Reached through an adapter, never built on a
 * gateway outside src/chain. Errors are EngineError and ContractRefusedError,
 * as the engine has always handled them.
 */
export interface MandateContract {
  readonly contractId: string;
  config(): Promise<MandateConfigView>;
  state(): Promise<MandateStateView>;
  /** What the recipient has been paid today, by the mandate's clock. */
  dailyUsed(recipientRef: Hex32): Promise<bigint>;
  isAllowed(recipientRef: Hex32, destination: string): Promise<boolean>;
  payout(payoutId: Hex32): Promise<PayoutEntry | null>;
  transaction(hash: string): Promise<TxLookup>;
  /** The contract's own verdict on a request, without sending it. */
  simulateRequest(agent: string, req: PayoutRequest): Promise<RequestSimulation>;
  requestPayout(agent: TxSigner, req: PayoutRequest): Promise<StatusTx>;
  approve(approver: TxSigner, payoutId: Hex32): Promise<StatusTx>;
  execute(executor: TxSigner, payoutId: Hex32): Promise<{ readonly txHash: string }>;
  cancel(caller: TxSigner, payoutId: Hex32): Promise<{ readonly txHash: string }>;
  allowRecipients(
    principal: TxSigner,
    entries: readonly AllowEntry[],
  ): Promise<{ readonly txHash: string }>;
}

/**
 * What a contract's ledger entries hold. A mandate is unusable at the normal
 * fee once its instance, its code or the asset's record of its balance lapse,
 * and its rules for a recipient sit in the allowlist and day usage entries.
 */
export type KeptEntryKind = 'instance' | 'code' | 'balance' | 'allowed' | 'daily';

export interface KeptEntry {
  readonly kind: KeptEntryKind;
  /** Opaque to the caller; handed back to extend or restore this entry. */
  readonly id: string;
  /** Missing means the chain never held it, such as day usage before a first payout. */
  readonly state: 'live' | 'archived' | 'missing';
  /** Ledgers until it archives; 0 unless live. */
  readonly ledgersLeft: number;
}

export interface KeepAliveTarget {
  readonly contract: string;
  /** The asset contract whose balance entry for `contract` matters; null for a factory. */
  readonly asset: string | null;
  /** Allowlist pairs whose entries and day usage are kept too. */
  readonly recipients: readonly AllowEntry[];
}

/**
 * Why a forwarding account is not one UJIRA may offer. Anything that lets a
 * key other than the owner's move funds is a fault, the account's own key
 * above all, because that key was made by UJIRA.
 */
export type ForwardingFault =
  /** The account's own key still has weight. */
  | 'master_key_active'
  /** The owner is not a signer able to do everything on its own. */
  | 'owner_not_signer'
  /** Some other key has weight. */
  | 'extra_signer'
  /** No trustline to the asset mandates hold, so an exchange cannot pay it. */
  | 'no_trustline';

export type ForwardingAccountState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly faults: readonly ForwardingFault[] };

/** A payment into a forwarding account, as the chain recorded it. */
export interface IncomingPayment {
  /** The chain's own id for this payment, unique on the network. */
  readonly id: string;
  readonly txHash: Hex32;
  /** Who sent it: an account, or a contract for a contract transfer. */
  readonly from: string;
  /** `native`, or CODE:ISSUER. */
  readonly asset: string;
  /** True only for the asset mandates hold, the only one that is ever forwarded. */
  readonly forwardable: boolean;
  /** Minor units of `asset`. */
  readonly amount: bigint;
  /** What the sender wrote on it, as the chain keeps it; display only. */
  readonly memo: {
    readonly type: 'text' | 'id' | 'hash' | 'return';
    readonly value: string;
  } | null;
  readonly at: Date;
}

export interface IncomingPage {
  readonly payments: readonly IncomingPayment[];
  /** Where the next read starts; the one passed in when nothing new was read. */
  readonly cursor: string | null;
  /** Records past the cursor that moved funds in some way this reads none of, such as a merge. */
  readonly skipped: number;
}

/**
 * One transfer from a forwarding account into its mandate, for the owner's
 * wallet to sign. The fee sponsor pays its fee once it comes back signed.
 */
export interface ForwardRequest {
  readonly network: NetworkId;
  /** Unsigned transaction envelope, base64. */
  readonly xdr: string;
  readonly forwarder: string;
  /** The owner's wallet, the forwarding account's only signer. */
  readonly signer: string;
  /** The mandate contract, the only place a forward can send to. */
  readonly mandate: string;
  readonly amount: bigint;
  readonly summary: string;
  /** ISO 8601; also the transaction's own upper time bound, after which it can never land. */
  readonly expiresAt: string;
}

export interface OpenHooks {
  /**
   * Runs once the transaction is signed and before it is sent, with the new
   * account and the hash it lands under. A throw sends nothing.
   */
  readonly beforeSend: (opened: {
    readonly address: string;
    readonly txHash: Hex32;
  }) => Promise<void>;
}

/**
 * Forwarding accounts: a plain account address an exchange can withdraw to,
 * whose deposits the owner moves into their mandate. UJIRA opens the account
 * and pays its reserves and fees, and never holds a key that can move what is
 * in it.
 */
export interface ForwardingChain {
  readonly network: NetworkId;
  /**
   * Opens a new account whose only signer is `owner`, with a trustline to the
   * asset mandates hold, its reserves paid by the fee sponsor. The account's
   * own key is made here, signs only this transaction, loses its weight inside
   * it, and is never kept.
   */
  openForwardingAccount(
    owner: string,
    o: CallOptions,
    hooks: OpenHooks,
  ): Promise<{ readonly address: string; readonly txHash: string }>;
  /** The account as the chain holds it, judged against `owner`. */
  forwardingAccount(
    address: string,
    owner: string,
    o: CallOptions,
  ): Promise<ForwardingAccountState>;
  /** Payments into the account after `cursor`, oldest first, at most `limit` records read. */
  incomingPayments(
    address: string,
    cursor: string | null,
    limit: number,
    o: CallOptions,
  ): Promise<IncomingPage>;
  prepareForward(
    p: {
      readonly forwarder: string;
      readonly signer: string;
      readonly mandate: string;
      readonly amount: bigint;
    },
    o: CallOptions,
  ): Promise<ForwardRequest>;
  /**
   * Sends what the owner signed inside a fee bump the sponsor pays, charged
   * to `budget`. Refuses anything but the exact transfer prepared, from the
   * forwarding account to the mandate, signed by the owner.
   */
  submitForward(
    signedXdr: string,
    expected: ForwardRequest,
    o: CallOptions,
    budget: FeeBudget,
    hooks?: SendHooks,
  ): Promise<{ readonly txHash: string }>;
  transaction(
    txHash: string,
    o: CallOptions,
  ): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }>;
}

/**
 * Keeps contract entries from archiving. Extending only ever raises an
 * entry's time to live, so sending one twice costs a fee and nothing else.
 */
export interface EntryKeeper {
  /** The most ledgers ahead the network lets an entry be extended. */
  readonly maxExtendLedgers: number;
  /**
   * With fewer ledgers left than this, a sponsored prepare renews an entry
   * every mandate shares (a contract instance, or the code it runs) itself,
   * as a send of its own on the caller's path. A background renewal has to
   * come above this line to keep that work off a user's transaction.
   */
  readonly sharedRenewBelowLedgers: number;
  entries(
    target: KeepAliveTarget,
    o: CallOptions,
  ): Promise<{ readonly latestLedger: number; readonly entries: readonly KeptEntry[] }>;
  /** Extends live entries to `ledgers` ahead of now, paid by `payer`. */
  extend(
    ids: readonly string[],
    ledgers: number,
    payer: TxSigner,
    o: CallOptions,
  ): Promise<{ readonly txHash: string }>;
  /**
   * Brings archived entries back, paid by `payer`; they come back at the
   * network minimum. `txHash` is null when none of them was archived any
   * more once it was the payer's turn, as when another sender from the same
   * account restored them first, so nothing was sent.
   */
  restore(
    ids: readonly string[],
    payer: TxSigner,
    o: CallOptions,
  ): Promise<{ readonly txHash: string | null }>;
}
