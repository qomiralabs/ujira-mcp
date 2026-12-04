// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Forwarding in memory: tables that keep the same rules as the forwarding
// tables, each row under its tenant, and a chain that records what it was
// asked to open, read and send. Shared by the service and route tests.

import {
  ChainError,
  type CallOptions,
  type FeeBudget,
  type ForwardingAccountState,
  type ForwardingChain,
  type ForwardRequest,
  type IncomingPage,
  type IncomingPayment,
  type OpenHooks,
  type SendHooks,
} from '../src/chain/adapter.js';
import type {
  ForwardingAccount,
  ForwardingDeposit,
  ForwardingTarget,
  NewForwardingDeposit,
  ProjectContext,
} from '../src/db/index.js';
import {
  ForwardingService,
  type ForwardingCaller,
  type ForwardingMandate,
  type ForwardingStore,
} from '../src/payouts/forwarding.js';
import { ForwardingSweep, type ForwardingSweepPorts } from '../src/worker/forwarding-sweep.js';

export const NETWORK = 'stellar:testnet';
export const USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const MANDATE = 'CDEEDQ64YS6XHBTWC3QLS5JWOLI3LSO46VDDZE66FW6CZGHZNRDV4GZW';
export const OTHER_MANDATE = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
export const OWNER = 'GAOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const FORWARDER = 'GAFORWARDERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const EXCHANGE = 'GAEXCHANGEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const UNIT = 10_000_000n;
export const MINIMUM = UNIT;
export const START = Date.UTC(2026, 11, 4, 12, 0, 0);

export const A: ProjectContext = {
  principalId: '11111111-1111-4111-8111-111111111111',
  projectId: '22222222-2222-4222-8222-222222222222',
};
export const B: ProjectContext = {
  principalId: '33333333-3333-4333-8333-333333333333',
  projectId: '44444444-4444-4444-8444-444444444444',
};

let ids = 0;
const uuid = () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`;
export const hash = (n: number) => n.toString(16).padStart(64, '0');
const key = (c: ProjectContext) => `${c.principalId}/${c.projectId}`;

/** The forwarding tables' rules, in memory, with each row kept under its tenant. */
export class Tables {
  clock = START;
  mandates = new Map<string, ForwardingMandate & { tenant: string }>();
  accounts = new Map<string, ForwardingAccount & { tenant: string }>();
  deposits = new Map<string, ForwardingDeposit & { tenant: string }>();
  payments = new Set<string>();
  forwardHashes = new Set<string>();

  addMandate(c: ProjectContext, contractAddress: string): string {
    const id = uuid();
    this.mandates.set(id, {
      id,
      network: NETWORK,
      contractAddress,
      principalWallet: OWNER,
      tenant: key(c),
    });
    return id;
  }

  private mine<T extends { tenant: string }>(c: ProjectContext, row: T | undefined): T | undefined {
    return row?.tenant === key(c) ? row : undefined;
  }

  private moveDeposit(
    c: ProjectContext,
    id: string,
    from: ForwardingDeposit['status'],
    change: Partial<ForwardingDeposit>,
    txHash?: string,
  ): ForwardingDeposit | undefined {
    const row = this.mine(c, this.deposits.get(id));
    if (row?.status !== from) return undefined;
    if (txHash !== undefined && row.forwardTxHash !== txHash) return undefined;
    const next = { ...row, ...change, updatedAt: new Date(this.clock) };
    if (change.status === 'submitted') {
      if (change.forwardTxHash == null || this.forwardHashes.has(change.forwardTxHash)) {
        throw Object.assign(new Error('duplicate forward'), { code: '23505' });
      }
      this.forwardHashes.add(change.forwardTxHash);
      Object.assign(next, { submittedAt: new Date(this.clock), forward: null });
    }
    if (change.status === 'ready' && from === 'submitted') {
      Object.assign(next, { forwardTxHash: null, submittedAt: null });
    }
    if (change.status === 'forwarded') Object.assign(next, { forwardedAt: new Date(this.clock) });
    this.deposits.set(id, next);
    return next;
  }

  store(): ForwardingStore {
    return {
      mandate: (c, id) => Promise.resolve(this.mine(c, this.mandates.get(id))),
      request: (c, input) => {
        const found = [...this.accounts.values()].find(
          (a) => a.tenant === key(c) && a.network === input.network,
        );
        if (found !== undefined) return Promise.resolve(found);
        if (this.mine(c, this.mandates.get(input.mandateId)) === undefined) {
          return Promise.reject(Object.assign(new Error('fk'), { code: '23503' }));
        }
        const now = new Date(this.clock);
        const row = {
          id: uuid(),
          network: input.network,
          mandateId: input.mandateId,
          ownerWallet: input.ownerWallet,
          address: null,
          status: 'pending' as const,
          openTxHash: null,
          openAttempts: 0,
          faults: [],
          paymentsCursor: null,
          activatedAt: null,
          checkedAt: now,
          createdAt: now,
          updatedAt: now,
          tenant: key(c),
        };
        this.accounts.set(row.id, row);
        return Promise.resolve(row);
      },
      account: (c, network) =>
        Promise.resolve(
          [...this.accounts.values()].find((a) => a.tenant === key(c) && a.network === network),
        ),
      accountById: (c, id) => Promise.resolve(this.mine(c, this.accounts.get(id))),
      deposits: (c, page) =>
        Promise.resolve(
          [...this.deposits.values()]
            .filter((d) => d.tenant === key(c))
            .reverse()
            .slice(0, page.limit),
        ),
      deposit: (c, id) => Promise.resolve(this.mine(c, this.deposits.get(id))),
      prepare: (c, id, forward) => Promise.resolve(this.moveDeposit(c, id, 'ready', { forward })),
      submit: (c, id, txHash) =>
        Promise.resolve(
          this.moveDeposit(c, id, 'ready', { status: 'submitted', forwardTxHash: txHash }),
        ),
      settle: (c, id, txHash, outcome) =>
        Promise.resolve(this.moveDeposit(c, id, 'submitted', { status: outcome }, txHash)),
    };
  }

  private moveAccount(
    t: ForwardingTarget,
    from: readonly ForwardingAccount['status'][],
    change: Partial<ForwardingAccount>,
  ): boolean {
    const row = this.mine(t, this.accounts.get(t.accountId));
    if (row === undefined || !from.includes(row.status)) return false;
    this.accounts.set(t.accountId, { ...row, ...change, updatedAt: new Date(this.clock) });
    return true;
  }

  ports(): ForwardingSweepPorts {
    return {
      targets: () =>
        Promise.resolve(
          [...this.accounts.values()]
            .filter((a) => a.status !== 'failed')
            .map((a) => {
              const [principalId = '', projectId = ''] = a.tenant.split('/');
              return { principalId, projectId, accountId: a.id };
            }),
        ),
      account: (t) => Promise.resolve(this.mine(t, this.accounts.get(t.accountId))),
      recordOpening: (t, opened) => {
        const row = this.accounts.get(t.accountId);
        return Promise.resolve(
          this.moveAccount(t, ['pending', 'opening'], {
            status: 'opening',
            address: opened.address,
            openTxHash: opened.openTxHash,
            openAttempts: (row?.openAttempts ?? 0) + 1,
          }),
        );
      },
      reopen: (t, h) =>
        Promise.resolve(
          this.accounts.get(t.accountId)?.openTxHash === h &&
            this.moveAccount(t, ['opening'], {
              status: 'pending',
              address: null,
              openTxHash: null,
            }),
        ),
      activate: (t) =>
        Promise.resolve(
          this.moveAccount(t, ['opening'], { status: 'active', activatedAt: new Date(this.clock) }),
        ),
      fail: (t, faults) =>
        Promise.resolve(this.moveAccount(t, ['pending', 'opening'], { status: 'failed', faults })),
      record: (t, deposits: readonly NewForwardingDeposit[], cursor) => {
        let recorded = 0;
        for (const d of deposits) {
          const payment = `${d.network}/${d.paymentId}`;
          if (this.payments.has(payment)) continue;
          this.payments.add(payment);
          recorded += 1;
          const id = uuid();
          this.deposits.set(id, {
            id,
            accountId: d.accountId,
            network: d.network,
            paymentId: d.paymentId,
            txHash: d.txHash,
            sender: d.sender,
            asset: d.asset,
            amount: d.amount,
            scale: d.scale,
            memo: d.memo,
            status: d.status,
            holdReason: d.holdReason,
            forward: null,
            forwardTxHash: null,
            submittedAt: null,
            forwardedAt: null,
            receivedAt: d.receivedAt,
            createdAt: new Date(this.clock),
            updatedAt: new Date(this.clock),
            pageKey: id,
            tenant: key(t),
          });
        }
        this.moveAccount(t, ['active'], { paymentsCursor: cursor });
        return Promise.resolve(recorded);
      },
      submitted: (t) =>
        Promise.resolve(
          [...this.deposits.values()].filter(
            (d) => d.tenant === key(t) && d.accountId === t.accountId && d.status === 'submitted',
          ),
        ),
      settle: (t, id, h, outcome) =>
        Promise.resolve(this.moveDeposit(t, id, 'submitted', { status: outcome }, h) !== undefined),
      checked: () => Promise.resolve(),
    };
  }
}

export interface Sent {
  readonly forwarder: string;
  readonly mandate: string;
  readonly amount: bigint;
  readonly signer: string;
  readonly txHash: string;
}

/** A chain that records what it was asked to open, read and send. */
export class FakeForwardingChain implements ForwardingChain {
  readonly network = NETWORK;
  payments: IncomingPayment[] = [];
  opened: string[] = [];
  sent: Sent[] = [];
  results = new Map<string, 'SUCCESS' | 'FAILED'>();
  faults: ForwardingAccountState = { kind: 'present', faults: [] };
  failSend: ChainError | null = null;
  private sends = 0;

  openForwardingAccount(owner: string, _o: CallOptions, hooks: OpenHooks) {
    const txHash = hash(9_000 + this.opened.length);
    return hooks.beforeSend({ address: FORWARDER, txHash }).then(() => {
      this.opened.push(owner);
      this.results.set(txHash, 'SUCCESS');
      return { address: FORWARDER, txHash };
    });
  }
  forwardingAccount(): Promise<ForwardingAccountState> {
    return Promise.resolve(this.faults);
  }
  incomingPayments(_address: string, cursor: string | null): Promise<IncomingPage> {
    const after = cursor === null ? -1 : Number.parseInt(cursor, 10);
    const fresh = this.payments.filter((p) => Number.parseInt(p.id, 10) > after);
    const last = fresh[fresh.length - 1];
    return Promise.resolve({ payments: fresh, cursor: last?.id ?? cursor, skipped: 0 });
  }
  prepareForward(p: {
    forwarder: string;
    signer: string;
    mandate: string;
    amount: bigint;
  }): Promise<ForwardRequest> {
    return Promise.resolve({
      network: NETWORK,
      xdr: Buffer.from(`${p.forwarder}|${p.mandate}|${p.amount.toString()}`).toString('base64'),
      forwarder: p.forwarder,
      signer: p.signer,
      mandate: p.mandate,
      amount: p.amount,
      summary: `Move into ${p.mandate}`,
      expiresAt: new Date(START + 300_000).toISOString(),
    });
  }
  async submitForward(
    signedXdr: string,
    expected: ForwardRequest,
    _o: CallOptions,
    budget: FeeBudget,
    hooks?: SendHooks,
  ): Promise<{ txHash: string }> {
    // The real adapter refuses anything but this; the fake holds the service to it.
    if (signedXdr !== `signed:${expected.xdr}`)
      throw new ChainError('SIGNING_REQUEST_MISMATCH', 'no');
    const txHash = hash((this.sends += 1));
    await budget.reserve({ innerTxHash: txHash, maxFee: 100n });
    await hooks?.beforeSend?.(txHash);
    if (this.failSend !== null) throw this.failSend;
    this.sent.push({
      forwarder: expected.forwarder,
      mandate: expected.mandate,
      amount: expected.amount,
      signer: expected.signer,
      txHash,
    });
    this.results.set(txHash, 'SUCCESS');
    return { txHash };
  }
  transaction(txHash: string) {
    const status = this.results.get(txHash);
    return Promise.resolve(status === undefined ? { status: 'NOT_FOUND' as const } : { status });
  }
}

export const budgets = () => ({
  reserve: () => Promise.resolve(),
  settle: () => Promise.resolve(),
  release: () => Promise.resolve(),
});

export function world() {
  const tables = new Tables();
  const chain = new FakeForwardingChain();
  const logs: string[] = [];
  const service = new ForwardingService({
    chain,
    store: tables.store(),
    budgets,
    unit: { code: 'USDC', scale: 7, minimum: MINIMUM },
    log: (line) => logs.push(line),
    now: () => new Date(tables.clock),
  });
  const sweep = new ForwardingSweep({
    ports: tables.ports(),
    chain,
    unit: { scale: 7, minimum: MINIMUM },
    log: (line) => logs.push(line),
    now: () => tables.clock,
  });
  const run = () => sweep.run(new AbortController().signal);
  const a: ForwardingCaller = { ...A, wallet: OWNER };
  return { tables, chain, logs, service, run, a };
}
