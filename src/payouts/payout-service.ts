// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Quoting and creating payouts. Every payout is asked about on the chain
// before it is stored: the mandate's own simulation says whether it would
// take the request, and the mandate's threshold says whether a person must
// approve it. A payout the mandate refuses is still written, as blocked with
// the spec error, so the caller has a record and later a receipt of why.
//
// The chain is asked outside any database transaction, so a slow RPC never
// holds a connection. When it does not answer at all the payout is written
// queued anyway and the worker asks again before it requests anything: an
// outage delays payouts, it does not refuse them.
//
// Retries are safe at two levels. The HTTP layer replays an answer for the
// same Idempotency-Key, and the payout row is unique on the key and on the
// task, so a retry that slips past the first finds the payout it made.
//
// The take rate is worked out here, from the project's fee terms and the
// mandate's fee cap, and the chain is asked about the payout with that fee on
// it, so the quote, the stored payout and what the worker sends all carry
// the same fee, and a fee can only make the mandate refuse, never overspend.

import { createHash, randomUUID } from 'node:crypto';

import { callOptions, ChainError, type ChainAdapter, type PayoutIntent } from '../chain/adapter.js';
import {
  isTrustedMethod,
  type CreatedPayout,
  type Mandate,
  type NewPayout,
  type PayoutMethod,
  type ProjectContext,
  type Recipient,
  type StorableCheck,
} from '../db/index.js';
import { payoutIdFor, taskRefFor } from '../ids.js';
import { logLine, type Log } from '../log.js';
import { MoneyError, SETTLEMENT_TOKENS, tokenAmount, type TokenAmount } from '../money/index.js';
import { allocateFee, chargeBlock, computeFee, type FeeQuote, type FeeTerms } from './fees.js';
import { allocateLegs } from './legs.js';

export type QuoteDecision = 'allowed' | 'approval_required' | 'blocked';

/**
 * Refusals UJIRA finds before the chain is asked. The mandate's own refusals
 * keep the names the mandate spec gives them, such as INSUFFICIENT_FUNDS.
 */
export const LOCAL_BLOCKS = {
  recipientSuspended: 'RECIPIENT_SUSPENDED',
  noMethod: 'RECIPIENT_HAS_NO_METHOD',
  // One code whatever the reason, the one the console shows. The recipient
  // itself says which: no account, no trustline, or a memo it would need.
  notReceivable: 'DESTINATION_NOT_RECEIVABLE',
} as const;

// What a check that the chain never answered returns.
const NO_ANSWER = Symbol('no answer');

// The chain already holds a request under this payout id. That is not a
// refusal of this payout: the worker reads the chain first and resumes it.
const ALREADY_ON_CHAIN = 'PAYOUT_ID_EXISTS';

export type PayoutServiceErrorCode =
  | 'MANDATE_NOT_FOUND'
  | 'RECIPIENT_NOT_FOUND'
  | 'AMOUNT_MISMATCH'
  | 'RECIPIENT_HAS_NO_METHOD'
  | 'MANDATE_NOT_SERVED'
  | 'CHAIN_UNAVAILABLE';

export type AmountField = 'amount' | 'asset' | 'network' | 'scale';

export class PayoutServiceError extends Error {
  override readonly name = 'PayoutServiceError';
  // Set with AMOUNT_MISMATCH: which part of the amount is wrong for the mandate.
  readonly field: AmountField | undefined;

  constructor(
    readonly code: PayoutServiceErrorCode,
    message: string,
    options: { field?: AmountField } = {},
  ) {
    super(message);
    this.field = options.field;
  }
}

/** An amount as the wire carries it: minor units as a decimal string, with its unit. */
export interface WireAmount {
  readonly amount: string;
  readonly asset: string;
  readonly network: string;
  readonly scale: number;
}

export interface QuoteInput {
  readonly mandateId: string;
  readonly recipientId: string;
  readonly amount: WireAmount;
  // With a task the quote also says whether the chain already holds it.
  readonly taskId?: string | undefined;
}

export interface CreatePayoutInput {
  readonly mandateId: string;
  readonly recipientId: string;
  readonly amount: WireAmount;
  readonly taskId: string;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly idempotencyKey: string;
}

export interface PayoutQuote {
  readonly decision: QuoteDecision;
  // The spec error name when blocked, null otherwise.
  readonly blockedBy: string | null;
  readonly amount: TokenAmount;
  // The take rate on top of the amount, and how it was worked out.
  readonly fee: FeeQuote;
  // What leaves the mandate: the amount and the fee.
  readonly charged: TokenAmount;
  readonly network: string;
}

/** What a payout's wire shape needs beside the payout itself. */
export interface PayoutRecord extends CreatedPayout {
  readonly principalId: string;
  readonly mandate: Mandate;
  readonly recipient: Recipient;
}

export interface PayoutTarget {
  readonly mandate: Mandate | undefined;
  // Undefined also when the recipient is on another mandate.
  readonly recipient: Recipient | undefined;
  // The oldest wallet the recipient proved or the owner added, the one a
  // payout goes to. Null when there is none, even if an unproven one is saved.
  readonly method: PayoutMethod | null;
  // The project's terms in force for the mandate's token; none means no fee.
  readonly feeTerms?: FeeTerms | null;
}

/** The database side, one short tenant transaction per call. */
export interface PayoutStore {
  target(context: ProjectContext, mandateId: string, recipientId: string): Promise<PayoutTarget>;
  hasTask(context: ProjectContext, mandateId: string, taskId: string): Promise<boolean>;
  recordCheck(context: ProjectContext, methodId: string, check: StorableCheck): Promise<void>;
  // Writes the payout, its legs and its first job together, or finds the retry.
  create(context: ProjectContext, input: NewPayout): Promise<CreatedPayout>;
}

export interface PayoutService {
  quote(context: ProjectContext, input: QuoteInput, correlationId: string): Promise<PayoutQuote>;
  create(
    context: ProjectContext,
    input: CreatePayoutInput,
    correlationId: string,
  ): Promise<PayoutRecord>;
}

/** What asking the chain about a payout needs. */
export interface PayoutCheckOptions {
  // Where a fresh destination check is kept.
  readonly store: Pick<PayoutStore, 'recordCheck'>;
  readonly chain: ChainAdapter;
  // The asset a mandate pays, as the adapter's destination check takes it.
  readonly destinationAsset: (mandate: Mandate) => string;
  // Bounds each chain call; the adapter's default when absent.
  readonly chainTimeoutMs?: number;
  // How long the simulated request stays acceptable, as the engine sends it.
  readonly requestTtlSeconds?: number;
  readonly now?: () => Date;
}

export interface PayoutServiceOptions extends PayoutCheckOptions {
  readonly store: PayoutStore;
  readonly log?: Log;
}

const DEFAULT_REQUEST_TTL_SECONDS = 300;

/**
 * The mandate's verdict as a quote. A refusal names the spec error; an
 * accepted request at or above the approval threshold waits for a person,
 * as the contract decides it.
 */
export function decide(
  check: Awaited<ReturnType<ChainAdapter['checkPayout']>>,
  charge: bigint,
  approvalThreshold: bigint,
): { readonly decision: QuoteDecision; readonly blockedBy: string | null } {
  if (!check.ok) return { decision: 'blocked', blockedBy: check.specError };
  return {
    decision: charge >= approvalThreshold ? 'approval_required' : 'allowed',
    blockedBy: null,
  };
}

/**
 * The fingerprint a payout row keeps, so the same key sent with another
 * payout is told apart from a retry. Metadata keys are sorted, since their
 * order carries no meaning.
 */
export function payoutRequestHash(input: Omit<CreatePayoutInput, 'idempotencyKey'>): string {
  // Keys of one object are distinct, so no two compare equal.
  const metadata = Object.entries(input.metadata ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  const canonical = JSON.stringify([
    'ujira/payout-request/v1',
    input.mandateId.toLowerCase(),
    input.recipientId.toLowerCase(),
    input.amount.amount,
    input.amount.asset,
    input.amount.network,
    input.amount.scale,
    input.taskId,
    metadata,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

// The amount in the mandate's own unit, or the field that differs.
function amountFor(mandate: Mandate, wire: WireAmount): TokenAmount {
  const mismatch = (field: AmountField) =>
    new PayoutServiceError('AMOUNT_MISMATCH', `the amount ${field} is not the mandate's`, {
      field,
    });
  if (wire.asset !== mandate.asset) throw mismatch('asset');
  if (wire.network !== mandate.network) throw mismatch('network');
  if (wire.scale !== mandate.scale) throw mismatch('scale');
  // The token table, not the mandate row, says what a unit is, so a row
  // written wrong cannot make the money module accept another unit.
  const [chain] = mandate.network.split(':');
  const token = SETTLEMENT_TOKENS.find((t) => t.asset === wire.asset && t.chain === chain);
  if (token === undefined) {
    throw mismatch(SETTLEMENT_TOKENS.some((t) => t.asset === wire.asset) ? 'network' : 'asset');
  }
  if (token.tokenScale !== wire.scale) throw mismatch('scale');
  try {
    return tokenAmount(wire.amount, token.asset, token.chain);
  } catch (error) {
    // Past what the chain's i128 holds.
    if (error instanceof MoneyError) throw mismatch('amount');
    throw error;
  }
}

/**
 * What the checks before a payout found, with the fee it is written with.
 * The fee is held to the mandate's cap only once the chain has answered;
 * before that the contract holds it there when the request is sent.
 */
export type Assessment = { readonly fee: FeeQuote } & (
  | { readonly kind: 'blocked'; readonly blockedBy: string }
  | {
      readonly kind: 'decided';
      readonly decision: QuoteDecision;
      readonly blockedBy: string | null;
    }
  // The chain did not answer in time.
  | { readonly kind: 'unknown' }
);

/** A payout's mandate, recipient, wallet and amount, read and checked. */
export interface ResolvedPayout {
  readonly mandate: Mandate;
  readonly recipient: Recipient;
  readonly method: PayoutMethod | null;
  readonly amount: TokenAmount;
  readonly feeTerms: FeeTerms | null;
}

/** The mandate's config and state as the chain reports them. */
export type MandateView = Awaited<ReturnType<ChainAdapter['readMandate']>>;

type DestinationAnswer = Awaited<ReturnType<ChainAdapter['checkDestination']>>;

function destinationBlock(answer: DestinationAnswer): string | null {
  return answer.receivable ? null : LOCAL_BLOCKS.notReceivable;
}

/** The chain did not answer, as opposed to answering no. */
export function isChainUnavailable(error: unknown): error is ChainError {
  return error instanceof ChainError && (error.code === 'TIMEOUT' || error.code === 'UNAVAILABLE');
}
/**
 * Checks what the store found for a payout, in a fixed order, so a payout
 * asked for alone and one in a batch are refused for the same reasons.
 * `served` is the network this server's adapter serves.
 */
export function resolveTarget(
  target: PayoutTarget,
  wire: WireAmount,
  served: string,
): ResolvedPayout {
  if (target.mandate === undefined) {
    throw new PayoutServiceError('MANDATE_NOT_FOUND', 'no such mandate in this project');
  }
  if (target.recipient?.mandateId !== target.mandate.id) {
    throw new PayoutServiceError('RECIPIENT_NOT_FOUND', 'no such recipient on this mandate');
  }
  const amount = amountFor(target.mandate, wire);
  if (target.mandate.network !== served) {
    throw new PayoutServiceError(
      'MANDATE_NOT_SERVED',
      'the mandate is on a network not served here',
    );
  }
  // Checked here as well as by the store, so no store can hand this an
  // unproven wallet the recipient saved and have it paid.
  const method = target.method !== null && isTrustedMethod(target.method) ? target.method : null;
  return {
    mandate: target.mandate,
    recipient: target.recipient,
    method,
    amount,
    feeTerms: target.feeTerms ?? null,
  };
}

export interface PayoutChecks {
  /**
   * Everything a payout is checked against before it is written: the
   * recipient, the wallet, and the mandate's own simulation. `readMandate`
   * lets a batch read the mandate once for all of its items.
   */
  assess(
    context: ProjectContext,
    r: ResolvedPayout,
    taskId: string,
    correlationId: string,
    readMandate?: () => Promise<MandateView>,
  ): Promise<Assessment>;
}

export function payoutChecks(o: PayoutCheckOptions): PayoutChecks {
  const now = o.now ?? (() => new Date());
  const ttl = BigInt(o.requestTtlSeconds ?? DEFAULT_REQUEST_TTL_SECONDS);
  const call = (correlationId: string) => callOptions(correlationId, o.chainTimeoutMs);

  // A destination that could not receive when it was last read is read
  // again, so a wallet fixed since then is paid without anyone re-entering it.
  async function destination(
    context: ProjectContext,
    r: ResolvedPayout,
    method: PayoutMethod,
    correlationId: string,
  ): Promise<string | null | typeof NO_ANSWER> {
    if (method.destinationStatus === 'receivable') return null;
    let check: DestinationAnswer;
    try {
      check = await o.chain.checkDestination(
        method.destination,
        o.destinationAsset(r.mandate),
        call(correlationId),
      );
    } catch (error) {
      if (isChainUnavailable(error)) return NO_ANSWER;
      throw error;
    }
    // A destination that wants a memo is never stored as payable or otherwise.
    const storable: StorableCheck | null = check.receivable
      ? { receivable: true }
      : check.reason === 'NEEDS_MEMO'
        ? null
        : { receivable: false, reason: check.reason };
    if (storable !== null) await o.store.recordCheck(context, method.id, storable);
    return destinationBlock(check);
  }

  return {
    async assess(context, r, taskId, correlationId, readMandate) {
      // Until the mandate is read its cap is unknown, so the terms alone.
      const termsFee = computeFee(r.amount, r.feeTerms, null);
      if (r.recipient.status === 'suspended') {
        return { kind: 'blocked', blockedBy: LOCAL_BLOCKS.recipientSuspended, fee: termsFee };
      }
      const method = r.method;
      if (method === null) {
        return { kind: 'blocked', blockedBy: LOCAL_BLOCKS.noMethod, fee: termsFee };
      }
      const destinationBlocked = await destination(context, r, method, correlationId);
      if (destinationBlocked === NO_ANSWER) return { kind: 'unknown', fee: termsFee };
      if (destinationBlocked !== null) {
        return { kind: 'blocked', blockedBy: destinationBlocked, fee: termsFee };
      }

      const legs = allocateLegs(r.amount, [1n]);
      const intentWith = (fee: bigint): PayoutIntent => ({
        mandate: r.mandate.contractAddress,
        payoutId: payoutIdFor(r.mandate.contractAddress, taskId),
        taskRef: taskRefFor(taskId),
        recipientRef: r.recipient.recipientRef,
        legs: legs.map((leg) => ({ destination: method.destination, amount: leg.amount.amount })),
        fee,
        deadline: BigInt(Math.floor(now().getTime() / 1000)) + ttl,
      });
      const simulate = (fee: bigint) =>
        o.chain.checkPayout(intentWith(fee), r.mandate.agentAddress, call(correlationId));
      const read =
        readMandate ?? (() => o.chain.readMandate(r.mandate.contractAddress, call(correlationId)));
      try {
        // The mandate and the simulation are read together, the simulation
        // with the terms' fee. Only a mandate whose cap is below the terms
        // costs a second simulation, with the fee lowered to that cap.
        const [mandate, first] = await Promise.all([read(), simulate(termsFee.amount.amount)]);
        const fee = computeFee(r.amount, r.feeTerms, mandate.config.maxFeeBps);
        const check =
          fee.amount.amount === termsFee.amount.amount ? first : await simulate(fee.amount.amount);
        // The chain judged the charge, fee included. The same limits are held
        // here as well, so no answer from a chain can let a fee carry a
        // payout past what its mandate allows.
        const over = check.ok
          ? chargeBlock(mandate.config, mandate.state, r.amount.amount, fee.amount.amount)
          : null;
        if (over !== null) return { kind: 'blocked', blockedBy: over, fee };
        return {
          kind: 'decided',
          ...decide(
            check,
            r.amount.amount + fee.amount.amount,
            mandate.config.limits.approvalThreshold,
          ),
          fee,
        };
      } catch (error) {
        if (isChainUnavailable(error)) return { kind: 'unknown', fee: termsFee };
        throw error;
      }
    },
  };
}

/**
 * The refusal a payout is written with, if any. An unanswered chain refuses
 * nothing, and a request the chain already holds under this id is not a
 * refusal either: the worker reads the chain first and resumes it.
 */
export function blockedByOf(outcome: Assessment): string | undefined {
  if (outcome.kind === 'unknown') return undefined;
  if (outcome.blockedBy === null || outcome.blockedBy === ALREADY_ON_CHAIN) return undefined;
  return outcome.blockedBy;
}

/**
 * A payout row as the store writes it, less the key, which the caller owns.
 * The fee is shared over the legs for the per leg view, and its terms go on
 * the fee leg; with no terms there is neither fee nor fee leg.
 */
export function payoutRow(
  input: Omit<CreatePayoutInput, 'idempotencyKey'>,
  r: ResolvedPayout,
  method: PayoutMethod,
  blockedBy: string | undefined,
  fee: FeeQuote,
): Omit<NewPayout, 'idempotencyKey'> {
  const legs = allocateLegs(r.amount, [1n]);
  const shares = allocateFee(
    fee.amount,
    legs.map((leg) => leg.amount),
  );
  return {
    requestHash: payoutRequestHash(input),
    mandateId: r.mandate.id,
    recipientId: r.recipient.id,
    taskId: input.taskId,
    onchainPayoutId: payoutIdFor(r.mandate.contractAddress, input.taskId),
    amount: r.amount,
    fee: fee.amount,
    ...(fee.terms === null || fee.bound === null
      ? {}
      : {
          feeLeg: {
            termsId: fee.terms.id,
            amount: fee.amount,
            bound: fee.bound,
            mandateMaxFeeBps: fee.mandateMaxFeeBps,
          },
        }),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    legs: legs.map((leg, index) => ({
      payoutMethodId: method.id,
      amount: leg.amount,
      fee: shares[index] ?? fee.amount,
    })),
    ...(blockedBy === undefined ? {} : { blockedBy }),
  };
}

/** The amount and the fee together, as the mandate counts them. */
export function chargedOf(amount: TokenAmount, fee: FeeQuote): TokenAmount {
  return tokenAmount(amount.amount + fee.amount.amount, amount.asset, amount.chain);
}

export function createPayoutService(o: PayoutServiceOptions): PayoutService {
  const log = o.log ?? (() => undefined);
  const checks = payoutChecks(o);

  async function resolve(
    context: ProjectContext,
    input: { mandateId: string; recipientId: string; amount: WireAmount },
  ): Promise<ResolvedPayout> {
    const target = await o.store.target(context, input.mandateId, input.recipientId);
    return resolveTarget(target, input.amount, o.chain.network);
  }

  function unavailableLog(correlationId: string): void {
    log(logLine('payout_quote_chain_unavailable', { requestId: correlationId }));
  }

  return {
    async quote(context, input, correlationId) {
      const r = await resolve(context, input);
      // Without a task the simulation uses one nobody has, so it judges the
      // payout itself and not an earlier one.
      const taskId = input.taskId ?? `quote:${randomUUID()}`;
      const outcome = await checks.assess(context, r, taskId, correlationId);
      if (outcome.kind === 'unknown') {
        unavailableLog(correlationId);
        throw new PayoutServiceError('CHAIN_UNAVAILABLE', 'the chain did not answer in time');
      }
      return {
        decision: outcome.kind === 'blocked' ? 'blocked' : outcome.decision,
        blockedBy: outcome.blockedBy,
        amount: r.amount,
        fee: outcome.fee,
        charged: chargedOf(r.amount, outcome.fee),
        network: r.mandate.network,
      };
    },

    async create(context, input, correlationId) {
      const r = await resolve(context, input);
      const method = r.method;
      // A payout row needs a leg, and a leg needs somewhere to pay.
      if (method === null) {
        throw new PayoutServiceError(
          'RECIPIENT_HAS_NO_METHOD',
          'the recipient has no wallet to pay yet',
        );
      }
      // A retry, or the same task under another key, is settled by the
      // unique keys alone; the chain has nothing to add.
      const retry = await o.store.hasTask(context, r.mandate.id, input.taskId);
      let blockedBy: string | undefined;
      // A retry finds the payout it made, with the fee it was written with;
      // this one only has to be a row the store accepts.
      let fee = computeFee(r.amount, r.feeTerms, null);
      if (!retry) {
        const outcome = await checks.assess(context, r, input.taskId, correlationId);
        if (outcome.kind === 'unknown') unavailableLog(correlationId);
        blockedBy = blockedByOf(outcome);
        fee = outcome.fee;
      }
      const created = await o.store.create(context, {
        idempotencyKey: input.idempotencyKey,
        ...payoutRow(input, r, method, blockedBy, fee),
      });
      log(
        logLine(created.created ? 'payout_created' : 'payout_create_retried', {
          requestId: correlationId,
          payoutId: created.payout.id,
          principalId: context.principalId,
          projectId: context.projectId,
          status: created.payout.status,
          blockedBy: created.payout.blockedBy,
        }),
      );
      return {
        ...created,
        principalId: context.principalId,
        mandate: r.mandate,
        recipient: r.recipient,
      };
    },
  };
}
