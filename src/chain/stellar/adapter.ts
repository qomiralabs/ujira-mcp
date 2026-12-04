// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The ChainAdapter for Stellar and Soroban. It is built on two ports, the
// SorobanGateway for contract calls and the StellarNetworkPort for whole
// transactions and accounts, so tests run it against memory.
//
// Checks that need no network (addresses, the shape of an envelope, its
// signature) run before the call's deadline starts and throw at once.
// Everything that waits on the network runs inside withDeadline.

import {
  BASE_FEE,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';

import { WALLET_MESSAGE_VERSION, formatWalletMessage } from '../../auth/wallet-message.js';
import { ContractRefusedError, EngineError, mandateErrorName } from '../../errors.js';
import { logLine, type Log } from '../../log.js';
import { formatUnits } from '../../money.js';
import {
  CHAIN_ADAPTER_VERSION,
  ChainError,
  withDeadline,
  type CallOptions,
  type ChainAdapter,
  type ChainPayoutState,
  type CheckResult,
  type DigestPublisher,
  type DigestRecord,
  type FeeBudget,
  type ForwardingAccountState,
  type ForwardingChain,
  type ForwardRequest,
  type Hex32,
  type IncomingPage,
  type LapsedCancel,
  type MandateAction,
  type NetworkId,
  type OpenHooks,
  type PayoutIntent,
  type RequestedState,
  type SendHooks,
  type SigningRequest,
  type SponsoredFee,
  type SubmitResult,
  type TransactionTransfers,
} from '../adapter.js';
import type { ChannelPool } from '../channels.js';
import { accountTurns, type AccountTurns } from '../turns.js';
import {
  PAYOUT_STATUS,
  type MandateConfigView,
  type MandateStateView,
  type PayoutRequest,
  type TxSigner,
} from '../types.js';
import { isAccountAddress, isContractAddress } from './addresses.js';
import { address, bytes32, encodeAllowEntries, i128, nativeOf } from './codec.js';
import {
  buildOpenTransaction,
  checkForwardTransaction,
  forwardingFaults,
  incomingFrom,
} from './forwarding.js';
import type { SorobanGateway } from './gateway.js';
import { MandateClient } from './mandate-client.js';
import {
  isBadSequence,
  RestoreNeededError,
  type StellarNetworkPort,
  type Submitted,
} from './network.js';
import { sendOwn } from './source-send.js';
import {
  MAX_ALLOW_ENTRIES,
  SIGN_WINDOW_SECONDS,
  factoryConfig,
  invokeTx,
  newSalt,
} from './txbuild.js';
import { receiptRef, verifyWalletProof } from './wallet-proof.js';

const PASSPHRASES: Record<NetworkId, string> = {
  'stellar:testnet': Networks.TESTNET,
  'stellar:pubnet': Networks.PUBLIC,
};

const HEX32 = /^[0-9a-f]{64}$/;
const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

// The most a digest's one operation may cost, in stroops: ten times the base
// fee, so it still lands when the network is busy.
const DIGEST_FEE = String(Number(BASE_FEE) * 10);

/** An open payout at or past its expiry, which anyone may now cancel. */
interface Lapsed {
  readonly kind: 'lapsed';
  readonly expiresAt: bigint;
}

/** What request_payout returns, by the contract's status number. */
const REQUESTED_STATES: ReadonlyMap<number, RequestedState> = new Map([
  [PAYOUT_STATUS.pending, 'pending'],
  [PAYOUT_STATUS.approved, 'approved'],
]);

export interface StellarAdapterOptions {
  readonly network?: NetworkId;
  readonly gateway: SorobanGateway;
  readonly chain: StellarNetworkPort;
  /** The mandate factory every new mandate is created through. */
  readonly factory: string;
  /** The one asset mandates hold, as its classic code and issuer and its contract. */
  readonly asset: { readonly code: string; readonly issuer: string; readonly contract: string };
  /**
   * Pays the fee of every envelope principals sign, so a principal never needs
   * XLM. Without it a principal pays its own fee. The sponsor signs only
   * inside submitSigned, once the envelope matched its signing request and
   * the fee was reserved against the budget.
   */
  readonly feeSponsor?: TxSigner;
  /**
   * Turns on the sponsor's account for the transactions it sends as their
   * source. Share one with everything else in the process that sends from
   * the sponsor, and give it a lock across processes when several share the
   * account. Without it the adapter keeps turns of its own.
   */
  readonly sponsorTurns?: AccountTurns;
  /**
   * Channel accounts the executor's sends go out from, so payouts executing
   * together do not queue on the executor's sequence number. The executor
   * still signs as the operation's source; a channel pays only the network
   * fee. Without a pool, or while it has no channels, the executor is the
   * source as well.
   */
  readonly channels?: ChannelPool;
  /** Milliseconds since the epoch; the server clock unless a test sets one. */
  readonly now?: () => number;
  /** Where the adapter says what the sponsor paid outside any principal's allowance. */
  readonly log?: Log;
}

/** The mandate spec's name for a contract error code, such as DAILY_CAP_EXCEEDED. */
export function specErrorOf(contractCode: number): string {
  return mandateErrorName(contractCode).toUpperCase();
}

/** Any failure below the adapter as the one error it throws. */
export function toChainError(error: unknown, what: string): ChainError {
  if (error instanceof ChainError) return error;
  if (error instanceof ContractRefusedError) {
    return new ChainError('CONTRACT_REFUSED', error.message, {
      specError: specErrorOf(error.contractCode),
      reason: error.reason,
      ...(error.txHash === undefined ? {} : { txHash: error.txHash }),
      cause: error,
    });
  }
  if (error instanceof EngineError) {
    switch (error.code) {
      // A send whose answer was lost is as unknown as one that timed out:
      // the caller must look the transaction up before trying again.
      case 'rpc_timeout':
      case 'submission_unknown':
        return new ChainError('TIMEOUT', error.message, { reason: error.code, cause: error });
      case 'tx_failed':
        return new ChainError('TX_FAILED', error.message, { reason: error.code, cause: error });
      default:
        return new ChainError('UNAVAILABLE', error.message, { reason: error.code, cause: error });
    }
  }
  return new ChainError('UNAVAILABLE', `${what} failed`, { cause: error });
}

const mismatch = (why: string, reason?: string) =>
  new ChainError(
    'SIGNING_REQUEST_MISMATCH',
    `The signed transaction was refused: ${why}`,
    reason === undefined ? {} : { reason },
  );

/** One plain transaction envelope for this network; anything else is refused. */
function envelope(text: string, passphrase: string): Transaction {
  let tx: Transaction | FeeBumpTransaction;
  try {
    tx = TransactionBuilder.fromXdr(text, passphrase);
  } catch {
    throw mismatch('it cannot be read as a transaction envelope', 'invalid_xdr');
  }
  if (tx instanceof FeeBumpTransaction) throw mismatch('a fee bump envelope is not accepted');
  return tx;
}

/** The resource fee a Soroban transaction carries; a fee bump passes it on as it is. */
function resourceFeeOf(tx: Transaction): bigint {
  const env = tx.toEnvelope();
  if (env.type !== 'envelopeTypeTx') return 0n;
  const ext = env.value.tx.ext;
  return ext.type === 'sorobanData' ? ext.sorobanData.resourceFee : 0n;
}

const LEDGERS_PER_DAY = 17_280;

// The factory and the mandate extend their instance, and with it the Wasm the
// instance runs, from inside whatever transaction finds it with fewer than 30
// days left. That Wasm is one entry every mandate shares, so the first
// principal after a quiet spell would pay rent on tens of kilobytes for
// everyone: on testnet on 2026-12-03 four days of it was 7.09 XLM of a
// create_mandate's 7.29, past the 5 XLM a principal may use in a day. The
// sponsor renews such entries itself a day before the contracts would, so the
// transaction a principal signs never reaches them.
export const SHARED_RENEW_BELOW_LEDGERS = 31 * LEDGERS_PER_DAY;
// A week past that, so the sponsor pays for it about once a week rather than
// on the first transaction of every day.
export const SHARED_RENEW_TO_LEDGERS = 38 * LEDGERS_PER_DAY;

/** Contract instances and the Wasm they run, the entries the contracts extend on their own. */
function isSharedKey(key: xdr.LedgerKey): boolean {
  return (
    key.type === 'contractCode' ||
    (key.type === 'contractData' && key.contractData.key.type === 'scvLedgerKeyContractInstance')
  );
}

/** Each key once, in the order first seen. */
function distinct(keys: readonly xdr.LedgerKey[]): xdr.LedgerKey[] {
  const seen = new Set<string>();
  return keys.filter((key) => {
    const id = key.toXdr('base64');
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * The shared entries a prepared transaction touches: those it only reads,
 * and those it would restore itself. A simulation that restores an archived
 * entry moves it to the read-write footprint and lists its index there.
 */
function sharedKeysOf(tx: Transaction): { keys: xdr.LedgerKey[]; restoresShared: boolean } {
  const env = tx.toEnvelope();
  if (env.type !== 'envelopeTypeTx') return { keys: [], restoresShared: false };
  const ext = env.value.tx.ext;
  if (ext.type !== 'sorobanData') return { keys: [], restoresShared: false };
  const data = ext.sorobanData;
  const readWrite = data.resources.footprint.readWrite;
  const archived =
    data.ext.type === 'resourceExt'
      ? data.ext.resourceExt.archivedSorobanEntries.flatMap((at) => {
          const key = readWrite[at];
          return key !== undefined && isSharedKey(key) ? [key] : [];
        })
      : [];
  return {
    keys: distinct([...data.resources.footprint.readOnly.filter(isSharedKey), ...archived]),
    restoresShared: archived.length > 0,
  };
}

interface SharedState {
  readonly archived: xdr.LedgerKey[];
  readonly lapsing: xdr.LedgerKey[];
}

/**
 * The network refused it before applying it, so no fee was taken. Anything
 * else, a timeout above all, may have landed and been paid for.
 */
function neverApplied(error: unknown): boolean {
  return (
    error instanceof ChainError && error.code === 'TX_FAILED' && error.reason === 'tx_rejected'
  );
}

function hex32Of(value: string, field: string): Hex32 {
  if (!HEX32.test(value)) throw new RangeError(`${field} must be 64 lower case hex digits`);
  return value;
}

/** The largest i128, the contract's amount type. */
const I128_MAX = (1n << 127n) - 1n;

function positive(amount: bigint, field: string): bigint {
  if (amount <= 0n || amount > I128_MAX) {
    throw new RangeError(`${field} must be a positive number of minor units within i128`);
  }
  return amount;
}

/** How an action becomes one contract call, before the principal is known. */
interface Plan {
  readonly target: string;
  readonly method: string;
  /** The account that signs; absent for the principal, whom only the chain can name. */
  readonly signer?: string;
  readonly args: (signer: string) => xdr.ScVal[];
  readonly summary: (signer: string) => string;
}

export class StellarChainAdapter implements ChainAdapter, DigestPublisher, ForwardingChain {
  readonly version = CHAIN_ADAPTER_VERSION;
  readonly network: NetworkId;
  readonly passphrase: string;
  private readonly o: StellarAdapterOptions;
  private readonly now: () => number;
  private readonly turns: AccountTurns;
  /** Counts the sponsor's own sends, so a prepare can tell one landed while it simulated. */
  private sharedSends = 0;

  constructor(options: StellarAdapterOptions) {
    this.o = options;
    this.network = options.network ?? 'stellar:testnet';
    this.passphrase = PASSPHRASES[this.network];
    this.now = options.now ?? Date.now;
    this.turns = options.sponsorTurns ?? accountTurns();
  }

  /**
   * One mandate as the single mandate engine and the console use it. Each
   * gateway call there is bounded by the gateway's own timeout.
   */
  mandate(contract: string): MandateClient {
    return new MandateClient(this.o.gateway, contract);
  }

  parseAccount(raw: string): string {
    const value = raw.trim();
    if (!isAccountAddress(value)) {
      throw new ChainError(
        'INVALID_ADDRESS',
        'The address is not a Stellar account address (G...)',
      );
    }
    return value;
  }

  private parseContract(raw: string): string {
    const value = raw.trim();
    if (!isContractAddress(value)) {
      throw new ChainError(
        'INVALID_ADDRESS',
        'The address is not a Stellar contract address (C...)',
      );
    }
    return value;
  }

  async health(o: CallOptions): Promise<{ ok: boolean; latestLedger: number }> {
    return withDeadline(
      o,
      'the health check',
      async () => {
        try {
          return { ok: true, latestLedger: await this.o.chain.latestLedger() };
        } catch {
          // An RPC that answers with an error is an unhealthy chain, not a failed check.
          return { ok: false, latestLedger: 0 };
        }
      },
      (e) => toChainError(e, 'the health check'),
    );
  }

  async readMandate(
    contract: string,
    o: CallOptions,
  ): Promise<{ config: MandateConfigView; state: MandateStateView }> {
    const m = this.mandate(this.parseContract(contract));
    return withDeadline(
      o,
      'read the mandate',
      async () => {
        const [config, state] = await Promise.all([m.config(), m.state()]);
        return { config, state };
      },
      (e) => toChainError(e, 'read the mandate'),
    );
  }

  private usdc(amount: bigint): string {
    return `${formatUnits(amount)} ${this.o.asset.code}`;
  }

  private plan(contract: string | null, action: MandateAction): Plan {
    if (action.kind === 'create') {
      if (contract !== null) {
        throw new ChainError('INVALID_ADDRESS', 'A new mandate has no address yet; pass null');
      }
      if (action.recipients.length > 0) {
        throw new RangeError(
          'recipients are allowed after the mandate exists, with allow_recipients',
        );
      }
      const n = action.approvalsRequired;
      if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) {
        throw new RangeError('approvalsRequired must be a whole number');
      }
      const principal = this.parseAccount(action.principal);
      const agent = this.parseAccount(action.agent);
      const executor = this.parseAccount(action.executor);
      const approvers = action.approvers.map((a) => this.parseAccount(a));
      const l = action.limits;
      const config = factoryConfig({
        principal,
        asset: this.o.asset.contract,
        agents: [agent],
        approvers,
        approvalsRequired: n,
        executors: [executor],
        limits: l,
        // The take rate is zero for now; the fee leg arrives with the fee terms.
        maxFeeBps: 0,
      });
      const salt = bytes32(newSalt());
      const expires = new Date(Number(l.expiresAt) * 1000).toISOString().slice(0, 10);
      return {
        target: this.o.factory,
        method: 'create',
        signer: principal,
        args: () => [config, salt],
        summary: () =>
          `Create a mandate you own: total budget ${this.usdc(l.totalBudget)}, at most ` +
          `${this.usdc(l.perPaymentCap)} per payment and ${this.usdc(l.perRecipientDailyCap)} per ` +
          `recipient per day, payments from ${this.usdc(l.approvalThreshold)} wait for approval, ` +
          `valid until ${expires}. The agent key ${agent} may request payouts only within these rules.`,
      };
    }
    if (contract === null) {
      throw new ChainError('INVALID_ADDRESS', `${action.kind} needs the mandate's address`);
    }
    const mandate = this.parseContract(contract);
    switch (action.kind) {
      case 'fund': {
        const from = this.parseAccount(action.from);
        const amount = positive(action.amount, 'amount');
        return {
          target: this.o.asset.contract,
          method: 'transfer',
          signer: from,
          args: () => [address(from), address(mandate), i128(amount)],
          summary: () => `Send ${this.usdc(amount)} from your wallet to mandate ${mandate}`,
        };
      }
      case 'allow_recipients': {
        if (action.entries.length === 0 || action.entries.length > MAX_ALLOW_ENTRIES) {
          throw new RangeError(`allow 1 to ${String(MAX_ALLOW_ENTRIES)} recipients at a time`);
        }
        const entries = action.entries.map((e) => ({
          recipientRef: hex32Of(e.recipientRef, 'recipientRef'),
          destination: this.parseAccount(e.destination),
        }));
        return {
          target: mandate,
          method: 'allow_recipients',
          args: () => [encodeAllowEntries(entries)],
          summary: () =>
            `Allow ${entries.map((e) => e.destination).join(', ')} to be paid from mandate ${mandate}`,
        };
      }
      case 'pause':
        return {
          target: mandate,
          method: 'pause',
          args: (signer) => [address(signer)],
          summary: () =>
            `Pause mandate ${mandate}: no payout can be requested or paid until you resume it`,
        };
      case 'resume':
        return {
          target: mandate,
          method: 'resume',
          args: () => [],
          summary: () => `Resume mandate ${mandate} so payouts within its rules can go out again`,
        };
      case 'revoke':
        return {
          target: mandate,
          method: 'revoke',
          args: () => [],
          summary: () =>
            `Revoke mandate ${mandate} for good. Its balance can then be swept back to you`,
        };
      case 'approve':
      case 'reject': {
        const approver = this.parseAccount(action.approver);
        const id = hex32Of(action.payoutId, 'payoutId');
        const verb = action.kind === 'approve' ? 'Approve' : 'Reject';
        return {
          target: mandate,
          method: action.kind,
          signer: approver,
          args: () => [address(approver), bytes32(id)],
          summary: () => `${verb} payout ${id} on mandate ${mandate}`,
        };
      }
      case 'withdraw': {
        const amount = positive(action.amount, 'amount');
        return {
          target: mandate,
          method: 'withdraw',
          args: () => [i128(amount)],
          summary: () => `Withdraw ${this.usdc(amount)} from mandate ${mandate} to your wallet`,
        };
      }
    }
  }

  async prepareMandateAction(
    contract: string | null,
    action: MandateAction,
    o: CallOptions,
  ): Promise<SigningRequest> {
    const plan = this.plan(contract, action);
    const what = `prepare ${action.kind}`;
    return withDeadline(
      o,
      what,
      async () => {
        // The principal is whoever the chain says it is, never what a caller claims.
        const signer = plan.signer ?? (await this.mandate(plan.target).config()).principal;
        const tx = invokeTx(
          await this.o.chain.loadAccount(signer),
          plan.target,
          plan.method,
          plan.args(signer),
          this.passphrase,
        );
        const prepared = await this.prepareSponsored(tx, o.signal);
        return {
          network: this.network,
          xdr: prepared.toXdr(),
          signer,
          action: action.kind,
          summary: plan.summary(signer),
          expiresAt: new Date(this.now() + SIGN_WINDOW_SECONDS * 1000).toISOString(),
        };
      },
      (e) => toChainError(e, what),
    );
  }

  /**
   * Simulates the call so that what the principal signs, and what is
   * reserved against its caps, covers its own work only. Without a sponsor
   * the principal pays its own fee, rent and restores included, as any
   * Soroban caller does, so the first simulation is the answer.
   */
  private async prepareSponsored(tx: Transaction, signal: AbortSignal): Promise<Transaction> {
    const chain = this.o.chain;
    const sponsor = this.o.feeSponsor;
    if (sponsor === undefined || chain.ledgerEntries === undefined) {
      return chain.prepare(tx);
    }
    let seen = this.sharedSends;
    let prepared: Transaction;
    try {
      prepared = await chain.prepare(tx);
    } catch (error) {
      const shared = error instanceof RestoreNeededError ? error.keys.filter(isSharedKey) : [];
      if (shared.length === 0) throw error;
      // Re-simulated even when another prepare got there first; if the
      // principal's own entries still need a restore, that answer stands.
      await this.keepShared(shared, sponsor, signal);
      seen = this.sharedSends;
      prepared = await chain.prepare(tx);
    }
    const { keys, restoresShared } = sharedKeysOf(prepared);
    const kept = await this.keepShared(keys, sponsor, signal);
    // The simulation priced the rent or the restore into the resource fee.
    // Once the sponsor has paid it, here or in a prepare running alongside
    // this one, the call is simulated again without it.
    return kept || restoresShared || this.sharedSends !== seen ? chain.prepare(tx) : prepared;
  }

  /** Archived and soon to lapse, of the shared entries named, as the network has them now. */
  private async sharedState(keys: readonly xdr.LedgerKey[]): Promise<SharedState> {
    const read = await this.o.chain.ledgerEntries?.(keys);
    if (read === undefined) return { archived: [], lapsing: [] };
    const archived: xdr.LedgerKey[] = [];
    const lapsing: xdr.LedgerKey[] = [];
    for (const e of read.entries) {
      if (e.liveUntilLedgerSeq < read.latestLedger) archived.push(e.key);
      else if (e.liveUntilLedgerSeq - read.latestLedger < SHARED_RENEW_BELOW_LEDGERS) {
        lapsing.push(e.key);
      }
    }
    return { archived, lapsing };
  }

  /**
   * Has the sponsor restore the shared entries named that are archived and
   * extend those close to where the contracts would extend them inside the
   * principal's transaction. Answers whether any needed it.
   *
   * None of it is counted against a principal: it is rent for what every
   * principal shares, and once paid it is not due again for a week, so no
   * caller can make the sponsor pay it twice. Prepares running together, in
   * this process or another sharing the sponsor, take turns and each reads
   * again on its turn, so the one that comes second finds the work done and
   * sends nothing.
   */
  private async keepShared(
    keys: readonly xdr.LedgerKey[],
    sponsor: TxSigner,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (keys.length === 0) return false;
    const first = await this.sharedState(keys);
    if (first.archived.length === 0 && first.lapsing.length === 0) return false;
    // Each send builds on the sponsor's sequence number, so two at once would
    // have one refused. A fee bump takes no turn: the network never reads or
    // moves its fee source's sequence number.
    await this.turns.run(
      sponsor.publicKey,
      async () => {
        let state = await this.sharedState(keys);
        if (state.archived.length > 0) {
          const sent = await this.sponsorSend(
            sponsor,
            Operation.restoreFootprint({}),
            new SorobanDataBuilder().setReadWrite(state.archived).build(),
            'Restoring archived shared contract entries',
            'shared_restore_failed',
          );
          this.o.log?.(
            logLine('shared_entries_restored', {
              count: state.archived.length,
              feeStroops: sent.feeCharged,
              txHash: sent.hash,
            }),
          );
          // A restored entry comes back with the network's minimum time to
          // live, which may still be under the line.
          state = await this.sharedState(keys);
        }
        if (state.lapsing.length > 0) {
          const sent = await this.sponsorSend(
            sponsor,
            Operation.extendFootprintTtl({ extendTo: SHARED_RENEW_TO_LEDGERS }),
            new SorobanDataBuilder().setReadOnly(state.lapsing).build(),
            'Renewing shared contract entries',
            'shared_renewal_failed',
          );
          this.o.log?.(
            logLine('shared_entries_renewed', {
              count: state.lapsing.length,
              ledgers: SHARED_RENEW_TO_LEDGERS,
              feeStroops: sent.feeCharged,
              txHash: sent.hash,
            }),
          );
        }
      },
      signal,
    );
    return true;
  }

  /** A transaction of the sponsor's own, paid by it as the source, sent on its turn. */
  private async sponsorSend(
    sponsor: TxSigner,
    op: xdr.Operation,
    data: xdr.SorobanTransactionData,
    what: string,
    reason: string,
  ): Promise<Submitted> {
    const sent = await sendOwn(this.o.chain, sponsor, {
      op,
      data,
      passphrase: this.passphrase,
      timeoutSeconds: SIGN_WINDOW_SECONDS,
      onStaleSequence: () => {
        this.o.log?.(logLine('fee_sponsor_sequence_retry', { reason }));
      },
    });
    if (sent.status !== 'SUCCESS') {
      throw new ChainError(
        'TX_FAILED',
        `${what} failed on chain (${sent.hash}); try again shortly`,
        {
          reason,
          txHash: sent.hash,
        },
      );
    }
    this.sharedSends += 1;
    return sent;
  }

  async submitSigned(
    signedXdr: string,
    expected: SigningRequest,
    o: CallOptions,
    budget?: FeeBudget,
  ): Promise<SubmitResult> {
    if (expected.network !== this.network)
      throw mismatch(`it was prepared for ${expected.network}`);
    const expires = Date.parse(expected.expiresAt);
    if (Number.isNaN(expires) || expires <= this.now()) {
      throw mismatch('its signing request has expired; prepare it again');
    }
    const want = envelope(expected.xdr, this.passphrase);
    const signed = envelope(signedXdr, this.passphrase);
    if (want.source !== expected.signer || signed.source !== expected.signer) {
      throw mismatch('its source is not the account the request names');
    }
    // The hash covers the source, sequence, fee, time bounds, memo and every
    // operation with its contract and arguments. An equal hash means the
    // wallet signed exactly what was prepared.
    const hash = signed.hash();
    if (!Buffer.from(hash).equals(Buffer.from(want.hash()))) {
      throw mismatch('its operations, source, contract or arguments differ from the request');
    }
    const key = Keypair.fromPublicKey(expected.signer);
    if (!signed.signatures.some((s) => key.verify(hash, s.signature))) {
      throw new ChainError(
        'SIGNATURE_INVALID',
        `The transaction is not signed by ${expected.signer}`,
      );
    }

    const sponsor = this.o.feeSponsor;
    let sent: Submitted;
    if (sponsor === undefined) {
      sent = await withDeadline(
        o,
        'submit the transaction',
        () => this.o.chain.submit(signed),
        (e) => toChainError(e, 'submit the transaction'),
      );
    } else {
      // An unmetered sponsor could be drained by one principal, so a sponsored
      // send always names what it is charged to.
      if (budget === undefined) {
        throw new ChainError('UNAVAILABLE', 'A sponsored transaction needs a fee budget');
      }
      sent = await this.sendBumped(signed, sponsor, budget, o);
    }
    if (sent.status === 'SUCCESS') {
      // The factory answers with the address it deployed. The hash check above
      // already tied this envelope to the factory call we built.
      const contract =
        expected.action === 'create' ? this.deployedAddress(sent.returnValue) : undefined;
      return contract === undefined ? { txHash: sent.hash } : { txHash: sent.hash, contract };
    }
    if (sent.reason !== undefined) {
      throw new ChainError('CONTRACT_REFUSED', `The mandate refused it: ${sent.reason}`, {
        specError: sent.reason.toUpperCase(),
        reason: sent.reason,
        txHash: sent.hash,
      });
    }
    throw new ChainError('TX_FAILED', `The transaction failed on chain (${sent.hash})`, {
      txHash: sent.hash,
    });
  }

  /**
   * Sends a signed transaction inside a fee bump the sponsor pays, charged to
   * `budget`, and waits until it is final. A fee bump takes no turn on the
   * sponsor's account: the network never reads or moves its fee source's
   * sequence number.
   */
  private async sendBumped(
    signed: Transaction,
    sponsor: TxSigner,
    budget: FeeBudget,
    o: CallOptions,
    hooks?: SendHooks,
  ): Promise<Submitted> {
    let bump: FeeBumpTransaction;
    try {
      bump = this.bump(signed, sponsor);
    } catch (error) {
      throw toChainError(error, 'sponsor the fee');
    }
    const fee: SponsoredFee = {
      innerTxHash: Buffer.from(signed.hash()).toString('hex'),
      maxFee: BigInt(bump.fee),
    };
    if (o.signal.aborted) {
      throw new ChainError('TIMEOUT', 'submit the transaction did not finish before its deadline');
    }
    // Before anything leaves, so a refused fee sends nothing. The budget's
    // own error is the answer, not a chain error.
    await budget.reserve(fee);
    if (hooks?.beforeSend !== undefined) {
      try {
        await hooks.beforeSend(Buffer.from(bump.hash()).toString('hex'));
      } catch (error) {
        await budget.release(fee).catch(() => undefined);
        throw new ChainError('UNAVAILABLE', 'The send could not be recorded, so nothing was sent', {
          reason: 'before_send_failed',
          cause: error,
        });
      }
    }
    let sent: Submitted;
    try {
      sent = await withDeadline(
        o,
        'submit the transaction',
        () => this.o.chain.submit(bump),
        (e) => toChainError(e, 'submit the transaction'),
      );
    } catch (error) {
      if (neverApplied(error)) {
        // The transaction's own outcome is the answer; the budget reports its
        // failures itself.
        await budget.release(fee).catch(() => undefined);
      }
      throw error;
    }
    await budget.settle(fee, sent.feeCharged ?? fee.maxFee).catch(() => undefined);
    return sent;
  }

  // ---------------------------------------------------------------------
  // Forwarding accounts

  async openForwardingAccount(
    owner: string,
    o: CallOptions,
    hooks: OpenHooks,
  ): Promise<{ readonly address: string; readonly txHash: string }> {
    const sponsor = this.o.feeSponsor;
    if (sponsor === undefined) {
      throw new ChainError('UNAVAILABLE', 'Opening a forwarding account needs the fee sponsor', {
        reason: 'no_fee_sponsor',
      });
    }
    const wallet = this.parseAccount(owner);
    if (wallet === sponsor.publicKey) {
      throw new ChainError('INVALID_ADDRESS', 'The owner must be a wallet of its own');
    }
    const what = 'open the forwarding account';
    return withDeadline(
      o,
      what,
      () =>
        // Its source is the sponsor, so it takes the sponsor's turn like any
        // other send from that account.
        this.turns.run(
          sponsor.publicKey,
          async () => {
            try {
              return await this.openOnce(wallet, sponsor, hooks);
            } catch (error) {
              // Another sender took the sponsor's sequence number first. The
              // network refused it before applying it, so one more try on a
              // fresh load, with a fresh key, is safe.
              if (!isBadSequence(error)) throw error;
              this.o.log?.(logLine('fee_sponsor_sequence_retry', { reason: 'forwarding_open' }));
              return this.openOnce(wallet, sponsor, hooks);
            }
          },
          o.signal,
        ),
      (e) => toChainError(e, what),
    );
  }

  private async openOnce(
    owner: string,
    sponsor: TxSigner,
    hooks: OpenHooks,
  ): Promise<{ readonly address: string; readonly txHash: string }> {
    // Made here and dropped when this returns. It signs only this
    // transaction, which takes all of its weight away, so it is never stored
    // or logged and is worth nothing once the account exists.
    const key = Keypair.random();
    const forwarder = key.publicKey();
    const tx = buildOpenTransaction({
      sponsor: await this.o.chain.loadAccount(sponsor.publicKey),
      forwarder,
      owner,
      asset: this.o.asset,
      passphrase: this.passphrase,
    });
    tx.sign(key);
    sponsor.sign(tx);
    const txHash = Buffer.from(tx.hash()).toString('hex');
    try {
      await hooks.beforeSend({ address: forwarder, txHash });
    } catch (error) {
      throw new ChainError(
        'UNAVAILABLE',
        'The opening could not be recorded, so nothing was sent',
        {
          reason: 'before_send_failed',
          cause: error,
        },
      );
    }
    const sent = await this.o.chain.submit(tx);
    if (sent.status !== 'SUCCESS') {
      throw new ChainError(
        'TX_FAILED',
        `Opening the forwarding account failed on chain (${sent.hash})`,
        {
          reason: 'forwarding_open_failed',
          txHash: sent.hash,
        },
      );
    }
    this.o.log?.(
      logLine('forwarding_account_opened', {
        feeStroops: sent.feeCharged,
        txHash: sent.hash,
      }),
    );
    return { address: forwarder, txHash: sent.hash };
  }

  async forwardingAccount(
    account: string,
    owner: string,
    o: CallOptions,
  ): Promise<ForwardingAccountState> {
    const forwarder = this.parseAccount(account);
    const wallet = this.parseAccount(owner);
    const read = this.o.chain.accountAuthority?.bind(this.o.chain);
    if (read === undefined) {
      throw new ChainError('UNAVAILABLE', 'This network port cannot read account signers');
    }
    return withDeadline(
      o,
      'read the forwarding account',
      async (): Promise<ForwardingAccountState> => {
        const view = await read(forwarder);
        if (view === null) return { kind: 'missing' };
        return { kind: 'present', faults: forwardingFaults(forwarder, view, wallet, this.o.asset) };
      },
      (e) => toChainError(e, 'read the forwarding account'),
    );
  }

  async incomingPayments(
    account: string,
    cursor: string | null,
    limit: number,
    o: CallOptions,
  ): Promise<IncomingPage> {
    const forwarder = this.parseAccount(account);
    const read = this.o.chain.payments?.bind(this.o.chain);
    if (read === undefined) {
      throw new ChainError('UNAVAILABLE', 'This network port cannot read payments');
    }
    return withDeadline(
      o,
      'read the payments',
      async () =>
        incomingFrom(await read(forwarder, cursor, limit), forwarder, this.o.asset, cursor),
      (e) => toChainError(e, 'read the payments'),
    );
  }

  async prepareForward(
    p: {
      readonly forwarder: string;
      readonly signer: string;
      readonly mandate: string;
      readonly amount: bigint;
    },
    o: CallOptions,
  ): Promise<ForwardRequest> {
    const forwarder = this.parseAccount(p.forwarder);
    const signer = this.parseAccount(p.signer);
    const mandate = this.parseContract(p.mandate);
    const amount = positive(p.amount, 'amount');
    const want = { asset: this.o.asset.contract, forwarder, mandate, amount };
    return withDeadline(
      o,
      'prepare forward',
      async (): Promise<ForwardRequest> => {
        const tx = invokeTx(
          await this.o.chain.loadAccount(forwarder),
          this.o.asset.contract,
          'transfer',
          [address(forwarder), address(mandate), i128(amount)],
          this.passphrase,
        );
        const prepared = await this.prepareSponsored(tx, o.signal);
        checkForwardTransaction(prepared, want);
        return {
          network: this.network,
          xdr: prepared.toXdr(),
          forwarder,
          signer,
          mandate,
          amount,
          summary: `Move ${this.usdc(amount)} from your exchange deposit address ${forwarder} into mandate ${mandate}`,
          // Read after the transaction was built with its own bound of the
          // same length, so it is never earlier than the point after which
          // the transaction cannot land.
          expiresAt: new Date(this.now() + SIGN_WINDOW_SECONDS * 1000).toISOString(),
        };
      },
      (e) => toChainError(e, 'prepare forward'),
    );
  }

  async submitForward(
    signedXdr: string,
    expected: ForwardRequest,
    o: CallOptions,
    budget: FeeBudget,
    hooks?: SendHooks,
  ): Promise<{ readonly txHash: string }> {
    if (expected.network !== this.network) {
      throw mismatch(`it was prepared for ${expected.network}`);
    }
    const expires = Date.parse(expected.expiresAt);
    if (Number.isNaN(expires) || expires <= this.now()) {
      throw mismatch('its signing request has expired; prepare it again');
    }
    const sponsor = this.o.feeSponsor;
    if (sponsor === undefined) {
      // The forwarding account holds no XLM, so nothing else could pay.
      throw new ChainError('UNAVAILABLE', 'Forwarding needs the fee sponsor', {
        reason: 'no_fee_sponsor',
      });
    }
    const want = envelope(expected.xdr, this.passphrase);
    const signed = envelope(signedXdr, this.passphrase);
    const shape = {
      asset: this.o.asset.contract,
      forwarder: this.parseAccount(expected.forwarder),
      mandate: this.parseContract(expected.mandate),
      amount: positive(expected.amount, 'amount'),
    };
    // Both, so neither a stored request nor what came back can widen it.
    checkForwardTransaction(want, shape);
    checkForwardTransaction(signed, shape);
    const hash = signed.hash();
    if (!Buffer.from(hash).equals(Buffer.from(want.hash()))) {
      throw mismatch('its operations, source, contract or arguments differ from the request');
    }
    // The owner signs for the forwarding account as its only signer; the
    // network checks the weight, this checks it is the owner's key at all.
    const key = Keypair.fromPublicKey(this.parseAccount(expected.signer));
    if (!signed.signatures.some((s) => key.verify(hash, s.signature))) {
      throw new ChainError(
        'SIGNATURE_INVALID',
        `The transaction is not signed by ${expected.signer}`,
      );
    }
    const sent = await this.sendBumped(signed, sponsor, budget, o, hooks);
    if (sent.status === 'SUCCESS') return { txHash: sent.hash };
    throw new ChainError('TX_FAILED', `The forward failed on chain (${sent.hash})`, {
      txHash: sent.hash,
      ...(sent.reason === undefined ? {} : { reason: sent.reason }),
    });
  }

  private deployedAddress(value: xdr.ScVal | undefined): string | undefined {
    if (value === undefined) return undefined;
    let native: unknown;
    try {
      native = nativeOf(value);
    } catch {
      return undefined;
    }
    return typeof native === 'string' && isContractAddress(native) ? native : undefined;
  }

  /**
   * The inner transaction inside a fee bump the sponsor signs. The bump bids
   * the inner transaction's own inclusion fee per operation, and never less
   * than the network minimum, and passes the resource fee on as it is. The
   * bid is a ceiling: the network charges what inclusion costs.
   */
  private bump(inner: Transaction, sponsor: TxSigner): FeeBumpTransaction {
    const ops = BigInt(inner.operations.length);
    if (ops === 0n) throw mismatch('it has no operations');
    const inclusion = BigInt(inner.fee) - resourceFeeOf(inner);
    const perOp = (inclusion + ops - 1n) / ops;
    const base = perOp > BigInt(BASE_FEE) ? perOp : BigInt(BASE_FEE);
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      sponsor.publicKey,
      base.toString(),
      inner,
      this.passphrase,
    );
    sponsor.sign(bump);
    return bump;
  }

  private requestOf(intent: PayoutIntent): PayoutRequest {
    const legs = intent.legs.map((l) => ({
      destination: this.parseAccount(l.destination),
      amount: l.amount,
    }));
    // The contract checks the legs against the total; the total is their sum.
    const total = legs.reduce((sum, l) => sum + l.amount, 0n);
    return {
      payoutId: hex32Of(intent.payoutId, 'payoutId'),
      recipientRef: hex32Of(intent.recipientRef, 'recipientRef'),
      taskRef: hex32Of(intent.taskRef, 'taskRef'),
      total,
      fee: intent.fee,
      legs,
      deadline: intent.deadline,
    };
  }

  async checkPayout(intent: PayoutIntent, agent: string, o: CallOptions): Promise<CheckResult> {
    const m = this.mandate(this.parseContract(intent.mandate));
    const caller = this.parseAccount(agent);
    const req = this.requestOf(intent);
    return withDeadline(
      o,
      'check the payout',
      async (): Promise<CheckResult> => {
        const sim = await m.simulateRequest(caller, req);
        return sim.ok
          ? { ok: true }
          : { ok: false, specError: specErrorOf(sim.error.contractCode) };
      },
      (e) => toChainError(e, 'check the payout'),
    );
  }

  async requestPayout(
    intent: PayoutIntent,
    agent: TxSigner,
    o: CallOptions,
  ): Promise<{ txHash: string; state?: RequestedState }> {
    const m = this.mandate(this.parseContract(intent.mandate));
    const req = this.requestOf(intent);
    return withDeadline(
      o,
      'request the payout',
      async () => {
        const sent = await m.requestPayout(agent, req);
        const state = REQUESTED_STATES.get(sent.status);
        return state === undefined ? { txHash: sent.txHash } : { txHash: sent.txHash, state };
      },
      (e) => toChainError(e, 'request the payout'),
    );
  }

  async executePayout(
    contract: string,
    payoutId: Hex32,
    executor: TxSigner,
    o: CallOptions,
    hooks: SendHooks = {},
  ): Promise<{ txHash: string }> {
    const m = this.mandate(this.parseContract(contract));
    const id = hex32Of(payoutId, 'payoutId');
    const record = hooks.beforeSend;
    // A failed record is the caller's own failure and means nothing was sent,
    // so it is told apart from anything the network did.
    let recordFailed: unknown;
    const beforeSend =
      record === undefined
        ? undefined
        : async (txHash: string) => {
            try {
              await record(txHash);
            } catch (error) {
              recordFailed = error;
              throw error;
            }
          };
    return withDeadline(
      o,
      'execute the payout',
      async () => {
        const sent = await this.onChannel(
          (source) =>
            m.execute(executor, id, {
              ...(beforeSend === undefined ? {} : { beforeSend }),
              ...(source === undefined ? {} : { source }),
            }),
          o.signal,
        );
        return { txHash: sent.txHash };
      },
      (e) =>
        e !== undefined && e === recordFailed
          ? new ChainError(
              'UNAVAILABLE',
              'The payout was not executed: recording the send failed',
              {
                reason: 'before_send_failed',
                cause: e,
              },
            )
          : toChainError(e, 'execute the payout'),
    );
  }

  /** Runs a send of the executor's on a free channel, or from the executor itself without one. */
  private onChannel<T>(
    send: (source: TxSigner | undefined) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const pool = this.o.channels;
    return pool === undefined ? send(undefined) : pool.run(send, signal);
  }

  async payoutState(contract: string, payoutId: Hex32, o: CallOptions): Promise<ChainPayoutState> {
    const m = this.mandate(this.parseContract(contract));
    const id = hex32Of(payoutId, 'payoutId');
    return withDeadline(
      o,
      'read the payout',
      async (): Promise<ChainPayoutState> => {
        const entry = await m.payout(id);
        if (entry === null) return { kind: 'absent' };
        const lapses = entry.kind === 'record' ? { expiresAt: entry.expiresAt } : {};
        switch (entry.status) {
          case PAYOUT_STATUS.pending:
            return {
              kind: 'pending',
              approvals: entry.kind === 'record' ? entry.approvals.length : 0,
              ...lapses,
            };
          case PAYOUT_STATUS.approved:
            return { kind: 'approved', ...lapses };
          case PAYOUT_STATUS.executed:
            return { kind: 'executed' };
          case PAYOUT_STATUS.rejected:
            return { kind: 'rejected' };
          case PAYOUT_STATUS.cancelled:
            return { kind: 'cancelled' };
          default:
            throw new ChainError(
              'UNAVAILABLE',
              `The mandate answered an unknown payout status (${String(entry.status)})`,
            );
        }
      },
      (e) => toChainError(e, 'read the payout'),
    );
  }

  /** Where a payout stands for a cancel: finished, absent, open, or open and lapsed. */
  private async lapseOf(m: MandateClient, id: Hex32): Promise<LapsedCancel | Lapsed> {
    const entry = await m.payout(id);
    if (entry === null) return { kind: 'absent' };
    switch (entry.status) {
      case PAYOUT_STATUS.executed:
        return { kind: 'closed', status: 'executed' };
      case PAYOUT_STATUS.rejected:
        return { kind: 'closed', status: 'rejected' };
      case PAYOUT_STATUS.cancelled:
        return { kind: 'cancelled' };
      case PAYOUT_STATUS.pending:
      case PAYOUT_STATUS.approved:
        break;
      default:
        throw new ChainError(
          'UNAVAILABLE',
          `The mandate answered an unknown payout status (${String(entry.status)})`,
        );
    }
    // An open payout is always a record; a tombstone carries a finished status.
    if (entry.kind !== 'record') {
      throw new ChainError('UNAVAILABLE', 'The mandate answered an open payout with no record');
    }
    const nowSeconds = BigInt(Math.floor(this.now() / 1000));
    return nowSeconds < entry.expiresAt
      ? { kind: 'not_lapsed', expiresAt: entry.expiresAt }
      : { kind: 'lapsed', expiresAt: entry.expiresAt };
  }

  async cancelLapsedPayout(
    contract: string,
    payoutId: Hex32,
    caller: TxSigner,
    o: CallOptions,
  ): Promise<LapsedCancel> {
    const m = this.mandate(this.parseContract(contract));
    const id = hex32Of(payoutId, 'payoutId');
    return withDeadline(
      o,
      'cancel the lapsed payout',
      async (): Promise<LapsedCancel> => {
        // Read first, so a payout that is not ours to cancel costs no fee.
        const before = await this.lapseOf(m, id);
        if (before.kind !== 'lapsed') return before;
        try {
          const sent = await this.onChannel(
            (source) => m.cancel(caller, id, source === undefined ? {} : { source }),
            o.signal,
          );
          return { kind: 'cancelled', txHash: sent.txHash };
        } catch (error) {
          if (!(error instanceof ContractRefusedError)) throw error;
          // Refused because it finished meanwhile is an answer, not a failure.
          // Still open, the refusal stands: the ledger's clock may be behind
          // ours, or the mandate takes no cancel at all, as after a revoke.
          const after = await this.lapseOf(m, id);
          if (after.kind === 'lapsed' || after.kind === 'not_lapsed') throw error;
          return after;
        }
      },
      (e) => toChainError(e, 'cancel the lapsed payout'),
    );
  }

  async transaction(
    txHash: string,
    o: CallOptions,
  ): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }> {
    const hash = txHash.toLowerCase();
    if (!HEX32.test(hash)) throw new RangeError('txHash must be 64 hex digits');
    return withDeadline(
      o,
      'look up the transaction',
      async () => {
        const got = await this.o.gateway.transaction(hash);
        return got.status === 'NOT_FOUND'
          ? { status: got.status }
          : { status: got.status, ledger: got.ledger };
      },
      (e) => toChainError(e, 'look up the transaction'),
    );
  }

  async checkDestination(
    account: string,
    asset: string,
    o: CallOptions,
  ): Promise<
    | { receivable: true }
    | { receivable: false; reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO' }
  > {
    const who = this.parseAccount(account);
    const wanted = this.parseAsset(asset);
    return withDeadline(
      o,
      'check the destination',
      async () => {
        const facts = await this.o.chain.accountFacts(who);
        if (!facts.exists) return { receivable: false, reason: 'NO_ACCOUNT' } as const;
        if (wanted !== 'native' && !facts.trustlines.includes(wanted)) {
          return { receivable: false, reason: 'NO_TRUSTLINE' } as const;
        }
        // A wallet rail payout carries no memo, so an account that needs one cannot take it.
        if (facts.memoRequired) return { receivable: false, reason: 'NEEDS_MEMO' } as const;
        return { receivable: true } as const;
      },
      (e) => toChainError(e, 'check the destination'),
    );
  }

  /** 'native' or CODE:ISSUER, the forms checkDestination takes. */
  private parseAsset(asset: string): string {
    if (asset === 'native') return asset;
    const [code, issuer, extra] = asset.split(':');
    if (
      code === undefined ||
      issuer === undefined ||
      extra !== undefined ||
      !ASSET_CODE.test(code) ||
      !isAccountAddress(issuer)
    ) {
      throw new RangeError('asset must be native or CODE:ISSUER');
    }
    return asset;
  }

  /**
   * The text is the one src/auth formats and parses, so a message built here
   * verifies there. Only the address is checked as a Stellar account first;
   * every other field is the auth format's to refuse (MESSAGE_MALFORMED).
   */
  walletProofMessage(p: Parameters<ChainAdapter['walletProofMessage']>[0]): string {
    return formatWalletMessage({
      version: WALLET_MESSAGE_VERSION,
      ...p,
      address: this.parseAccount(p.address),
    });
  }

  verifyWalletProof(address: string, message: string, signatureBase64: string): boolean {
    return verifyWalletProof(address, message, signatureBase64);
  }

  receiptRef(txHash: string, eventIndex: number): string {
    return receiptRef(this.network, txHash, eventIndex);
  }

  async transfers(txHash: string, o: CallOptions): Promise<TransactionTransfers> {
    const hash = txHash.toLowerCase();
    if (!HEX32.test(hash)) throw new RangeError('txHash must be 64 hex digits');
    const chain = this.o.chain;
    if (chain.transactionRecord === undefined) {
      throw new ChainError('UNAVAILABLE', 'This server has no transaction history to read from');
    }
    // Only the asset mandates hold: anything else a transaction moved, such
    // as a fee in XLM, says nothing about a payout.
    const asset = `${this.o.asset.code}:${this.o.asset.issuer}`;
    return withDeadline(
      o,
      'read the transaction',
      async (): Promise<TransactionTransfers> => {
        const record = await chain.transactionRecord?.(hash);
        if (record === undefined || record === null) return { status: 'NOT_FOUND' };
        if (!record.successful) return { status: 'FAILED', ledger: record.ledger };
        return {
          status: 'SUCCESS',
          ledger: record.ledger,
          calls: record.calls.map((c) => ({ contract: c.contract, fn: c.fn })),
          transfers: record.transfers
            .filter((t) => t.asset === asset)
            .map((t) => ({ from: t.from, to: t.to, amount: t.amount })),
        };
      },
      (e) => toChainError(e, 'read the transaction'),
    );
  }

  /**
   * Publishes the digest as the hash memo of one transaction from the
   * signer's own account, which pays the fee. A transaction must carry an
   * operation, so it bumps the account's sequence to 0, which changes
   * nothing. A send whose answer was lost is TIMEOUT with the hash: the
   * digest may be on chain, and sending it again only costs a fee.
   */
  async publishDigest(
    digest: string,
    signer: TxSigner,
    o: CallOptions,
  ): Promise<{ txHash: string }> {
    if (!HEX32.test(digest)) throw new RangeError('digest must be 64 lower case hex digits');
    const chain = this.o.chain;
    return withDeadline(
      o,
      'publish the digest',
      async () => {
        const tx = new TransactionBuilder(await chain.loadAccount(signer.publicKey), {
          fee: DIGEST_FEE,
          networkPassphrase: this.passphrase,
        })
          .addOperation(Operation.bumpSequence({ bumpTo: '0' }))
          .addMemo(Memo.hash(digest))
          .setTimeout(SIGN_WINDOW_SECONDS)
          .build();
        signer.sign(tx);
        const sent = await chain.submit(tx);
        if (sent.status !== 'SUCCESS') {
          throw new ChainError(
            'TX_FAILED',
            `Publishing the digest failed on chain (${sent.hash})`,
            {
              reason: 'digest_failed',
              txHash: sent.hash,
            },
          );
        }
        return { txHash: sent.hash };
      },
      (e) => toChainError(e, 'publish the digest'),
    );
  }

  /** The digest a transaction carries as its hash memo, with who sent it and when. */
  async digestRecord(txHash: string, o: CallOptions): Promise<DigestRecord> {
    const hash = txHash.toLowerCase();
    if (!HEX32.test(hash)) throw new RangeError('txHash must be 64 hex digits');
    const chain = this.o.chain;
    if (chain.transactionRecord === undefined) {
      throw new ChainError('UNAVAILABLE', 'This server has no transaction history to read from');
    }
    return withDeadline(
      o,
      'read the transaction',
      async (): Promise<DigestRecord> => {
        const record = await chain.transactionRecord?.(hash);
        if (record === undefined || record === null) return { status: 'NOT_FOUND' };
        if (!record.successful) return { status: 'FAILED', ledger: record.ledger };
        if (record.source === undefined || record.closedAt === undefined) {
          throw new ChainError(
            'UNAVAILABLE',
            'Horizon did not say who sent the transaction, or when',
            {
              reason: 'horizon_unavailable',
            },
          );
        }
        return {
          status: 'SUCCESS',
          ledger: record.ledger,
          source: record.source,
          digest: record.memoHash ?? null,
          at: record.closedAt,
        };
      },
      (e) => toChainError(e, 'read the transaction'),
    );
  }
}
