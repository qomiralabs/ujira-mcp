// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Forwarding accounts for a signed in member: ask for the project's deposit
// address, see what arrived in it, and move a deposit into the mandate.
//
// UJIRA never holds the funds. The account's only signer is the wallet that
// owns the mandate, and a forward is a transfer the owner signs, from the
// account into that mandate and nowhere else; the chain adapter refuses any
// other shape before the fee sponsor pays for it. What UJIRA keeps here is
// bookkeeping: which payments arrived, and which one each forward moved, so a
// deposit is forwarded at most once.

import {
  callOptions,
  ChainError,
  PREPARE_TIMEOUT_MS,
  type FeeBudget,
  type ForwardingChain,
  type ForwardRequest,
  type NetworkId,
} from '../chain/adapter.js';
import type { ForwardingAccount, ForwardingDeposit, ProjectContext } from '../db/index.js';
import { logLine } from '../log.js';
import { maskAddress, SUBMIT_TIMEOUT_MS } from './mandates.js';

/** A member in one project; an API key has no wallet and only reads. */
export interface ForwardingCaller extends ProjectContext {
  readonly wallet: string | null;
}

/** The mandate a forwarding account forwards into, as this project holds it. */
export interface ForwardingMandate {
  readonly id: string;
  readonly network: string;
  readonly contractAddress: string;
  readonly principalWallet: string;
}

/** Each call is one short transaction under the caller's tenant. */
export interface ForwardingStore {
  mandate(caller: ProjectContext, id: string): Promise<ForwardingMandate | undefined>;
  request(
    caller: ProjectContext,
    input: { readonly network: string; readonly mandateId: string; readonly ownerWallet: string },
  ): Promise<ForwardingAccount>;
  account(caller: ProjectContext, network: string): Promise<ForwardingAccount | undefined>;
  accountById(caller: ProjectContext, id: string): Promise<ForwardingAccount | undefined>;
  deposits(
    caller: ProjectContext,
    page: { readonly limit: number; readonly after?: string },
  ): Promise<readonly ForwardingDeposit[]>;
  deposit(caller: ProjectContext, id: string): Promise<ForwardingDeposit | undefined>;
  prepare(
    caller: ProjectContext,
    id: string,
    forward: { readonly envelope: string; readonly expiresAt: Date },
  ): Promise<ForwardingDeposit | undefined>;
  submit(
    caller: ProjectContext,
    id: string,
    txHash: string,
  ): Promise<ForwardingDeposit | undefined>;
  settle(
    caller: ProjectContext,
    id: string,
    txHash: string,
    outcome: 'forwarded' | 'failed' | 'ready',
  ): Promise<ForwardingDeposit | undefined>;
}

/** Charges a sponsored forward to the caller's daily allowances. */
export type ForwardingBudgets = (caller: ForwardingCaller) => FeeBudget;

export type ForwardingErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_REQUEST'
  | 'FORWARDING_NOT_ACTIVE'
  | 'DEPOSIT_NOT_READY'
  | 'SIGNING_REQUEST_USED'
  | 'SIGNING_REQUEST_EXPIRED';

/** A refusal with a fixed message; `details` name where, never what was sent. */
export class ForwardingServiceError extends Error {
  readonly code: ForwardingErrorCode;
  readonly details: readonly { readonly path: string; readonly issue: string }[];

  constructor(
    code: ForwardingErrorCode,
    message: string,
    details: readonly { readonly path: string; readonly issue: string }[] = [],
  ) {
    super(message);
    this.name = 'ForwardingServiceError';
    this.code = code;
    this.details = details;
  }
}

/** The token mandates hold, and the smallest deposit worth a sponsored forward. */
export interface ForwardingUnit {
  readonly code: string;
  readonly scale: number;
  /** Minor units. A smaller deposit is held, so a stream of dust cannot drain the sponsor. */
  readonly minimum: bigint;
}

export interface TokenView {
  readonly amount: string;
  readonly asset: string;
  readonly network: string;
  readonly scale: number;
}

export interface ForwardingAccountView {
  readonly id: string;
  readonly network: string;
  readonly mandateId: string;
  readonly status: 'opening' | 'active' | 'failed';
  /** The address to withdraw to; null until the account is open and checked. */
  readonly address: string | null;
  /** The wallet that alone can sign for the account. */
  readonly owner: string;
  readonly minimum: TokenView;
  readonly createdAt: string;
}

export interface DepositView {
  readonly id: string;
  readonly status: ForwardingDeposit['status'];
  readonly holdReason: ForwardingDeposit['holdReason'];
  readonly amount: TokenView;
  /** The sender's address, shortened. */
  readonly from: string;
  readonly memo: ForwardingDeposit['memo'];
  readonly txHash: string;
  readonly forwardTxHash: string | null;
  readonly receivedAt: string;
  readonly forwardedAt: string | null;
}

export interface ForwardSigningRequest {
  /** The deposit's id; submitting names it. */
  readonly id: string;
  readonly network: NetworkId;
  readonly xdr: string;
  readonly signer: string;
  readonly action: 'forward';
  readonly summary: string;
  readonly expiresAt: string;
}

export interface ForwardingServiceOptions {
  readonly chain: ForwardingChain;
  readonly store: ForwardingStore;
  readonly budgets: ForwardingBudgets;
  readonly unit: ForwardingUnit;
  readonly log: (line: string) => void;
  readonly now?: () => Date;
}

/** CODE for the asset mandates hold or another issued asset, XLM for the native one. */
function assetCode(asset: string): string {
  if (asset === 'native') return 'XLM';
  const colon = asset.indexOf(':');
  return colon === -1 ? asset : asset.slice(0, colon);
}

export class ForwardingService {
  private readonly o: ForwardingServiceOptions;
  private readonly now: () => Date;

  constructor(options: ForwardingServiceOptions) {
    this.o = options;
    this.now = options.now ?? (() => new Date());
  }

  get network(): NetworkId {
    return this.o.chain.network;
  }

  private writer(caller: ForwardingCaller): string {
    if (caller.wallet === null) {
      throw new ForwardingServiceError(
        'FORBIDDEN',
        'This takes a dashboard session, signed in with a wallet',
      );
    }
    return caller.wallet;
  }

  private token(amount: bigint, asset = this.o.unit.code, scale = this.o.unit.scale): TokenView {
    return { amount: amount.toString(), asset, network: this.network, scale };
  }

  private accountView(account: ForwardingAccount): ForwardingAccountView {
    return {
      id: account.id,
      network: account.network,
      mandateId: account.mandateId,
      // Pending is the database's word for not yet sent; to a person it is opening.
      status: account.status === 'pending' ? 'opening' : account.status,
      // An address is shown only once the chain shows it is the owner's alone.
      address: account.status === 'active' ? account.address : null,
      owner: account.ownerWallet,
      minimum: this.token(this.o.unit.minimum),
      createdAt: account.createdAt.toISOString(),
    };
  }

  private depositView(d: ForwardingDeposit): DepositView {
    return {
      id: d.id,
      status: d.status,
      holdReason: d.holdReason,
      amount: this.token(d.amount, assetCode(d.asset), d.scale),
      from: maskAddress(d.sender),
      memo: d.memo,
      txHash: d.txHash,
      forwardTxHash: d.forwardTxHash,
      receivedAt: d.receivedAt.toISOString(),
      forwardedAt: d.forwardedAt === null ? null : d.forwardedAt.toISOString(),
    };
  }

  /** The project's forwarding account on this network, or null when it has none. */
  async account(caller: ForwardingCaller): Promise<ForwardingAccountView | null> {
    const found = await this.o.store.account(caller, this.network);
    return found === undefined ? null : this.accountView(found);
  }

  /**
   * Asks for the project's forwarding account, into `mandateId`, whose owner
   * becomes the account's only signer. Asking again returns the one it has.
   * The worker opens it on chain.
   */
  async open(caller: ForwardingCaller, mandateId: string): Promise<ForwardingAccountView> {
    this.writer(caller);
    const mandate = await this.o.store.mandate(caller, mandateId);
    if (mandate === undefined) throw new ForwardingServiceError('NOT_FOUND', 'No such mandate');
    if (mandate.network !== this.network) {
      throw new ForwardingServiceError('INVALID_REQUEST', 'That mandate is on another network', [
        { path: 'mandateId', issue: 'other_network' },
      ]);
    }
    const account = await this.o.store.request(caller, {
      network: this.network,
      mandateId: mandate.id,
      // The owner the chain named when the mandate was made or imported, never
      // whoever is asking: only that wallet can take funds out of the mandate.
      ownerWallet: mandate.principalWallet,
    });
    return this.accountView(account);
  }

  /** What arrived, newest first, with the key of the last row for the next page. */
  async deposits(
    caller: ForwardingCaller,
    page: { readonly limit: number; readonly after?: string },
  ): Promise<{ readonly items: readonly DepositView[]; readonly next: string | null }> {
    const rows = await this.o.store.deposits(caller, { ...page, limit: page.limit + 1 });
    const items = rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map((d) => this.depositView(d)),
      next: rows.length > page.limit && last !== undefined ? last.pageKey : null,
    };
  }

  private async forwardable(
    caller: ForwardingCaller,
    depositId: string,
  ): Promise<{
    readonly deposit: ForwardingDeposit;
    readonly forwarder: string;
    readonly owner: string;
    readonly mandate: string;
  }> {
    const deposit = await this.o.store.deposit(caller, depositId);
    if (deposit === undefined) throw new ForwardingServiceError('NOT_FOUND', 'No such deposit');
    if (deposit.status === 'submitted') {
      throw new ForwardingServiceError(
        'SIGNING_REQUEST_USED',
        'That deposit is already being forwarded',
      );
    }
    if (deposit.status !== 'ready') {
      throw new ForwardingServiceError('DEPOSIT_NOT_READY', 'That deposit cannot be forwarded', [
        { path: 'deposit', issue: deposit.holdReason ?? deposit.status },
      ]);
    }
    const account = await this.o.store.accountById(caller, deposit.accountId);
    if (account?.status !== 'active' || account.address === null) {
      throw new ForwardingServiceError(
        'FORWARDING_NOT_ACTIVE',
        'The forwarding account is not open yet',
      );
    }
    const mandate = await this.o.store.mandate(caller, account.mandateId);
    // The composite key holds the account to a mandate of its own project.
    if (mandate === undefined)
      throw new Error('a forwarding account names a mandate it cannot read');
    return {
      deposit,
      forwarder: account.address,
      owner: account.ownerWallet,
      mandate: mandate.contractAddress,
    };
  }

  /** The transfer of one deposit into the mandate, for the owner's wallet to sign. */
  async prepare(
    caller: ForwardingCaller,
    depositId: string,
    requestId: string,
  ): Promise<ForwardSigningRequest> {
    this.writer(caller);
    const { deposit, forwarder, owner, mandate } = await this.forwardable(caller, depositId);
    const request = await this.o.chain.prepareForward(
      { forwarder, signer: owner, mandate, amount: deposit.amount },
      callOptions(requestId, PREPARE_TIMEOUT_MS),
    );
    const kept = await this.o.store.prepare(caller, deposit.id, {
      envelope: request.xdr,
      expiresAt: new Date(request.expiresAt),
    });
    if (kept === undefined) {
      throw new ForwardingServiceError(
        'SIGNING_REQUEST_USED',
        'That deposit is already being forwarded',
      );
    }
    return {
      id: deposit.id,
      network: request.network,
      xdr: request.xdr,
      signer: request.signer,
      action: 'forward',
      summary: request.summary,
      expiresAt: request.expiresAt,
    };
  }

  /**
   * Sends what the owner signed, once. The deposit names the forward before
   * it is sent, so a second submit, racing or replayed, sends nothing. A
   * forward the network refused before applying it frees the deposit again;
   * one that failed on chain ends it; one whose answer was lost stays
   * submitted for the worker to settle from the chain.
   */
  async submit(
    caller: ForwardingCaller,
    depositId: string,
    signedXdr: string,
    requestId: string,
  ): Promise<{ readonly txHash: string; readonly depositId: string }> {
    this.writer(caller);
    const { deposit, forwarder, owner, mandate } = await this.forwardable(caller, depositId);
    const forward = deposit.forward;
    if (forward === null) {
      throw new ForwardingServiceError('NOT_FOUND', 'Prepare the forward first');
    }
    if (forward.expiresAt.getTime() <= this.now().getTime()) {
      throw new ForwardingServiceError(
        'SIGNING_REQUEST_EXPIRED',
        'That forward ran out of time; prepare it again',
      );
    }
    const expected: ForwardRequest = {
      network: this.network,
      xdr: forward.envelope,
      forwarder,
      signer: owner,
      mandate,
      amount: deposit.amount,
      summary: 'forward',
      expiresAt: forward.expiresAt.toISOString(),
    };
    let named: string | undefined;
    try {
      const sent = await this.o.chain.submitForward(
        signedXdr,
        expected,
        callOptions(requestId, SUBMIT_TIMEOUT_MS),
        this.o.budgets(caller),
        {
          beforeSend: async (txHash) => {
            if ((await this.o.store.submit(caller, deposit.id, txHash)) === undefined) {
              throw new ForwardingServiceError(
                'SIGNING_REQUEST_USED',
                'That deposit is already being forwarded',
              );
            }
            named = txHash;
          },
        },
      );
      await this.o.store.settle(caller, deposit.id, sent.txHash, 'forwarded');
      this.o.log(
        logLine('forwarding_forwarded', {
          principalId: caller.principalId,
          projectId: caller.projectId,
          depositId: deposit.id,
          txHash: sent.txHash,
        }),
      );
      return { txHash: sent.txHash, depositId: deposit.id };
    } catch (error) {
      if (named !== undefined && error instanceof ChainError) {
        if (error.code === 'TX_FAILED' && error.reason === 'tx_rejected') {
          await this.o.store.settle(caller, deposit.id, named, 'ready');
        } else if (error.code === 'TX_FAILED' || error.code === 'CONTRACT_REFUSED') {
          await this.o.store.settle(caller, deposit.id, named, 'failed');
        }
      }
      if (
        error instanceof ChainError &&
        error.reason === 'before_send_failed' &&
        error.cause instanceof ForwardingServiceError
      ) {
        throw error.cause;
      }
      throw error;
    }
  }
}
