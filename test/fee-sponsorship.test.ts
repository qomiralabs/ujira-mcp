// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The fee sponsor end to end, minus the database: the real Stellar adapter on
// the fake RPC and a network that charges fees the way Stellar does, the
// sponsored submitter, a ledger in memory that keeps the same rules as the
// fee sponsorship tables, and the /v1 answer past the cap.

import {
  Account,
  Address,
  FeeBumpTransaction,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr as stellarXdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createV1App } from '../src/api/app.js';
import { errorEnvelopeSchema } from '../src/api/errors.js';
import { defineRoute } from '../src/api/route.js';
import {
  ChainError,
  callOptions,
  type MandateAction,
  type SigningRequest,
} from '../src/chain/adapter.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { TESTNET_PASSPHRASE } from '../src/chain/stellar/gateway.js';
import {
  RestoreNeededError,
  type AccountFacts,
  type AccountView,
  type LedgerEntriesRead,
  type StellarNetworkPort,
  type Submitted,
} from '../src/chain/stellar/network.js';
import { balanceKey, instanceKey } from '../src/chain/stellar/ttl.js';
import { EngineError } from '../src/errors.js';
import { FeeSponsorCapError } from '../src/payouts/errors.js';
import {
  DEFAULT_FEE_SPONSOR_DAILY_CAP,
  DEFAULT_FEE_SPONSOR_GLOBAL_DAILY_CAP,
  DEFAULT_FEE_SPONSOR_MEMBER_DAILY_CAP,
  SponsoredSubmitter,
  loadFeeSponsorSettings,
  secondsToNextUtcDay,
  type FeeLedger,
  type FeeReservation,
} from '../src/payouts/fee-sponsorship.js';
import { FakeMandateRpc, MANDATE, principal, testSigner } from './fake-rpc.js';

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
// 2026-11-27T22:00:00Z, two hours before the UTC day turns.
const NOW_MS = Date.UTC(2026, 10, 27, 22, 0, 0);
const STROOPS_PER_XLM = 10_000_000n;
// One base reserve pair: what an account with no trustlines or entries must keep.
const RESERVE = 1n * STROOPS_PER_XLM;

const sponsor = testSigner('fee-sponsor');

/**
 * A network that keeps XLM balances in stroops and charges fees as Stellar
 * does: the fee source pays, a plain transaction's source is its fee source,
 * and an account cannot spend into its reserve.
 */
class FeeChargingNetwork implements StellarNetworkPort {
  balances = new Map<string, bigint>([
    [principal.publicKey, RESERVE],
    [sponsor.publicKey, 10_000n * STROOPS_PER_XLM],
  ]);
  submitted: (Transaction | FeeBumpTransaction)[] = [];
  /** What the network charges for inclusion, per operation. */
  inclusion = 100n;

  account(address: string): Promise<AccountView> {
    const stroops = this.balances.get(address);
    if (stroops === undefined) return Promise.resolve({ exists: false, xlm: null, usdc: null });
    const whole = stroops / STROOPS_PER_XLM;
    const frac = (stroops % STROOPS_PER_XLM).toString().padStart(7, '0');
    return Promise.resolve({ exists: true, xlm: `${whole}.${frac}`, usdc: null });
  }
  accountFacts(): Promise<AccountFacts> {
    return Promise.resolve({ exists: true, trustlines: [], memoRequired: false });
  }
  loadAccount(address: string): Promise<Account> {
    return Promise.resolve(new Account(address, '100'));
  }
  prepare(tx: Transaction): Promise<Transaction> {
    return Promise.resolve(tx);
  }
  submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    const payer = tx instanceof FeeBumpTransaction ? tx.feeSource : tx.source;
    const ops = BigInt(
      tx instanceof FeeBumpTransaction
        ? tx.innerTransaction.operations.length + 1
        : tx.operations.length,
    );
    const charged = this.inclusion * ops;
    const balance = this.balances.get(payer) ?? 0n;
    if (balance - charged < RESERVE) {
      // txINSUFFICIENT_BALANCE: refused before it is applied, so nothing is charged.
      return Promise.reject(
        new ChainError('TX_FAILED', 'The network did not accept the transaction', {
          reason: 'tx_rejected',
        }),
      );
    }
    this.balances.set(payer, balance - charged);
    this.submitted.push(tx);
    return Promise.resolve({
      hash: Buffer.from(tx.hash()).toString('hex'),
      status: 'SUCCESS',
      feeCharged: charged,
    });
  }
  friendbot(): Promise<void> {
    return Promise.resolve();
  }
  latestLedger(): Promise<number> {
    return Promise.resolve(1);
  }
}

/**
 * The fee sponsorship tables' rules, in memory: one total per principal and
 * day, one per member and day, and one for the service per day.
 */
class MemoryLedger implements FeeLedger {
  days = new Map<string, bigint>();
  rows = new Map<
    string,
    {
      principal: string;
      member: string;
      day: string;
      status: string;
      maxFee: bigint;
      charged: bigint | null;
    }
  >();

  private dayKey = (principal: string, day: string) => `${principal}/${day}`;
  private memberKey = (member: string, day: string) => `member/${member}/${day}`;
  private globalKey = (day: string) => `global/${day}`;
  private rowKey = (t: { principalId: string; projectId: string }, hash: string) =>
    `${t.principalId}/${t.projectId}/${hash}`;

  private add(key: string, delta: bigint): void {
    this.days.set(key, (this.days.get(key) ?? 0n) + delta);
  }

  reserve(
    tenant: { principalId: string; projectId: string },
    entry: Parameters<FeeLedger['reserve']>[1],
  ): Promise<FeeReservation> {
    const dk = this.dayKey(tenant.principalId, entry.day);
    const mk = this.memberKey(entry.memberWallet, entry.day);
    const gk = this.globalKey(entry.day);
    const used = this.days.get(dk) ?? 0n;
    const row = this.rows.get(this.rowKey(tenant, entry.innerTxHash));
    if (row !== undefined && row.status !== 'released') {
      return Promise.resolve({ kind: 'replay', used });
    }
    if (used + entry.maxFee > entry.dailyCap) {
      return Promise.resolve({ kind: 'capped', cap: 'principal', used });
    }
    const member = this.days.get(mk) ?? 0n;
    if (member + entry.maxFee > entry.memberDailyCap) {
      return Promise.resolve({ kind: 'capped', cap: 'member', used: member });
    }
    const global = this.days.get(gk) ?? 0n;
    if (global + entry.maxFee > entry.globalDailyCap) {
      return Promise.resolve({ kind: 'capped', cap: 'global', used: global });
    }
    this.rows.set(this.rowKey(tenant, entry.innerTxHash), {
      principal: tenant.principalId,
      member: entry.memberWallet,
      day: entry.day,
      status: 'reserved',
      maxFee: entry.maxFee,
      charged: null,
    });
    for (const key of [dk, mk, gk]) this.add(key, entry.maxFee);
    return Promise.resolve({ kind: 'reserved', used: used + entry.maxFee });
  }
  private close(
    tenant: { principalId: string; projectId: string },
    hash: string,
    status: string,
    charged: bigint,
  ): Promise<boolean> {
    const row = this.rows.get(this.rowKey(tenant, hash));
    if (row?.status !== 'reserved') return Promise.resolve(false);
    const kept = charged < row.maxFee ? charged : row.maxFee;
    for (const key of [
      this.dayKey(row.principal, row.day),
      this.memberKey(row.member, row.day),
      this.globalKey(row.day),
    ]) {
      this.add(key, kept - row.maxFee);
    }
    row.status = status;
    row.charged = kept;
    return Promise.resolve(true);
  }
  settle(
    tenant: { principalId: string; projectId: string },
    entry: { innerTxHash: string; charged: bigint },
  ): Promise<boolean> {
    return this.close(tenant, entry.innerTxHash, 'settled', entry.charged);
  }
  release(
    tenant: { principalId: string; projectId: string },
    entry: { innerTxHash: string },
  ): Promise<boolean> {
    return this.close(tenant, entry.innerTxHash, 'released', 0n);
  }
  usedBy(principalId: string, day = '2026-11-27'): bigint {
    return this.days.get(this.dayKey(principalId, day)) ?? 0n;
  }
  usedByMember(wallet: string, day = '2026-11-27'): bigint {
    return this.days.get(this.memberKey(wallet, day)) ?? 0n;
  }
  usedByAll(day = '2026-11-27'): bigint {
    return this.days.get(this.globalKey(day)) ?? 0n;
  }
}

// The signed in wallets sending, which the member cap counts. Only the
// principal's own key signs the envelopes in this file.
const ANNE = testSigner('anne').publicKey;
const BEN = testSigner('ben').publicKey;
const CARA = testSigner('cara').publicKey;

const ALPHA = {
  principalId: '00000000-0000-4000-8000-00000000000a',
  projectId: '00000000-0000-4000-8000-0000000000a1',
  wallet: ANNE,
};
const ALPHA_TWO = {
  principalId: ALPHA.principalId,
  projectId: '00000000-0000-4000-8000-0000000000a2',
  wallet: ANNE,
};
const BRAVO = {
  principalId: '00000000-0000-4000-8000-00000000000b',
  projectId: '00000000-0000-4000-8000-0000000000b1',
  wallet: BEN,
};
// A third principal, made by the same wallet as ALPHA.
const CHARLIE_BY_ANNE = {
  principalId: '00000000-0000-4000-8000-00000000000c',
  projectId: '00000000-0000-4000-8000-0000000000c1',
  wallet: ANNE,
};
const DELTA = {
  principalId: '00000000-0000-4000-8000-00000000000d',
  projectId: '00000000-0000-4000-8000-0000000000d1',
  wallet: CARA,
};

function world(
  options: {
    dailyCap?: bigint;
    memberDailyCap?: bigint;
    globalDailyCap?: bigint;
    withSponsor?: boolean;
    chain?: FeeChargingNetwork;
  } = {},
) {
  const chain = options.chain ?? new FeeChargingNetwork();
  const logs: string[] = [];
  const adapter = new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain,
    factory: FACTORY,
    asset: { code: 'USDC', issuer: ISSUER, contract: USDC_CONTRACT },
    ...(options.withSponsor === false ? {} : { feeSponsor: sponsor }),
    now: () => NOW_MS,
    log: (line) => logs.push(line),
  });
  const ledger = new MemoryLedger();
  let clock = NOW_MS;
  const submitter = new SponsoredSubmitter({
    adapter,
    ledger,
    settings: {
      dailyCap: options.dailyCap ?? DEFAULT_FEE_SPONSOR_DAILY_CAP,
      memberDailyCap: options.memberDailyCap ?? DEFAULT_FEE_SPONSOR_MEMBER_DAILY_CAP,
      globalDailyCap: options.globalDailyCap ?? DEFAULT_FEE_SPONSOR_GLOBAL_DAILY_CAP,
    },
    log: (line) => logs.push(line),
    now: () => clock,
  });
  const tick = (ms: number) => {
    clock += ms;
  };
  return { chain, adapter, ledger, logs, submitter, tick };
}

const o = () => callOptions('test');

function signed(req: SigningRequest): string {
  const tx = TransactionBuilder.fromXdr(req.xdr, TESTNET_PASSPHRASE) as Transaction;
  principal.sign(tx);
  return tx.toXdr();
}

async function pause(adapter: StellarChainAdapter): Promise<{ req: SigningRequest; xdr: string }> {
  const req = await adapter.prepareMandateAction(MANDATE, { kind: 'pause' }, o());
  return { req, xdr: signed(req) };
}

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('a principal with no XLM above its reserve', () => {
  it('cannot pay its own fee, so without the sponsor the network refuses it', async () => {
    const { adapter, chain } = world({ withSponsor: false });
    const { req, xdr } = await pause(adapter);
    const error = await refusal(() => adapter.submitSigned(xdr, req, o()));
    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).reason).toBe('tx_rejected');
    expect(chain.submitted).toHaveLength(0);
  });

  it('submits a mandate action, with the fee paid by the sponsor and its reserve untouched', async () => {
    const { submitter, chain, adapter, ledger } = world();
    const { req, xdr } = await pause(adapter);
    const before = chain.balances.get(sponsor.publicKey) ?? 0n;
    const { txHash } = await submitter.submit(ALPHA, xdr, req, o());

    const sent = chain.submitted[0];
    if (!(sent instanceof FeeBumpTransaction)) throw new Error('expected a fee bump');
    expect(txHash).toBe(Buffer.from(sent.hash()).toString('hex'));
    expect(sent.innerTransaction.toXdr()).toBe(xdr);
    expect(chain.balances.get(principal.publicKey)).toBe(RESERVE);
    expect(chain.balances.get(sponsor.publicKey)).toBe(before - 200n);
    // Settled at what the network charged, not at the bump's maximum.
    expect(ledger.usedBy(ALPHA.principalId)).toBe(200n);
  });
});

describe('the daily cap', () => {
  // Each pause or resume bids 10000 stroops for its operation and the bump, so
  // it reserves 20000, and the network then charges 200, which is what stays
  // counted.
  it('past the cap answers RATE_LIMITED with Retry-After, and sends nothing', async () => {
    const { submitter, chain, adapter, logs } = world({ dailyCap: 20_100n });
    const first = await pause(adapter);
    await submitter.submit(ALPHA, first.xdr, first.req, o());
    expect(chain.submitted).toHaveLength(1);

    const second = await adapter.prepareMandateAction(MANDATE, { kind: 'resume' }, o());
    const route = defineRoute({
      method: 'post',
      path: '/v1/test/submit',
      operationId: 'testSubmit',
      summary: 'Relays a signed envelope through the fee sponsor',
      body: z.object({ xdr: z.string() }).strict(),
      response: z.object({ txHash: z.string() }).strict(),
      errors: ['RATE_LIMITED'],
      handler: ({ body }) => submitter.submit(ALPHA, body.xdr, second, o()),
    });
    const { app } = createV1App({ routes: [route] });
    const response = await app.request('/v1/test/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ xdr: signed(second) }),
    });

    expect(response.status).toBe(429);
    // Two hours to the next UTC midnight.
    expect(response.headers.get('retry-after')).toBe('7200');
    const body = errorEnvelopeSchema.parse(await response.json());
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(chain.submitted).toHaveLength(1);
    expect(logs.some((line) => line.startsWith('event=fee_sponsor_cap_reached '))).toBe(true);
  });

  it('is per principal across its projects, and another principal has its own', async () => {
    const { submitter, chain, adapter, ledger } = world({ dailyCap: 20_300n });
    const actions = ['pause', 'resume'] as const;
    const [a, b] = await Promise.all(
      actions.map(async (kind) => {
        const req = await adapter.prepareMandateAction(MANDATE, { kind }, o());
        return { req, xdr: signed(req) };
      }),
    );
    if (a === undefined || b === undefined) throw new Error('two actions');
    await submitter.submit(ALPHA, a.xdr, a.req, o());
    await submitter.submit(ALPHA_TWO, b.xdr, b.req, o());
    expect(ledger.usedBy(ALPHA.principalId)).toBe(400n);

    const c = await pause(adapter);
    const capped = await refusal(() => submitter.submit(ALPHA_TWO, c.xdr, c.req, o()));
    expect(capped).toBeInstanceOf(FeeSponsorCapError);
    await submitter.submit(BRAVO, c.xdr, c.req, o());
    expect(ledger.usedBy(BRAVO.principalId)).toBe(200n);
    expect(chain.submitted).toHaveLength(3);
  });

  it('refuses before sending when even one transaction is over the cap', async () => {
    const { submitter, chain, adapter, ledger } = world({ dailyCap: 19_999n });
    const { req, xdr } = await pause(adapter);
    expect(await refusal(() => submitter.submit(ALPHA, xdr, req, o()))).toBeInstanceOf(
      FeeSponsorCapError,
    );
    expect(chain.submitted).toHaveLength(0);
    expect(ledger.rows.size).toBe(0);
  });
});

describe('the caps past one principal', () => {
  // One pause or resume reserves 20000 and settles at 200, as above.
  async function action(adapter: StellarChainAdapter, kind: 'pause' | 'resume' = 'pause') {
    const req = await adapter.prepareMandateAction(MANDATE, { kind }, o());
    return { req, xdr: signed(req) };
  }

  async function answerOf(submit: () => Promise<unknown>) {
    const route = defineRoute({
      method: 'post',
      path: '/v1/test/submit',
      operationId: 'testSubmit',
      summary: 'Relays a signed envelope through the fee sponsor',
      response: z.object({}).strict(),
      errors: ['RATE_LIMITED'],
      handler: async () => {
        await submit();
        return {};
      },
    });
    const { app } = createV1App({ routes: [route] });
    const response = await app.request('/v1/test/submit', { method: 'POST' });
    return {
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
      body: errorEnvelopeSchema.parse(await response.json()),
    };
  }

  it('holds one wallet to its member cap across every principal it signs for', async () => {
    // Room for two settled actions and one open reservation per wallet, far
    // more than that per principal.
    const { submitter, chain, adapter, ledger, logs } = world({
      dailyCap: 1_000_000n,
      memberDailyCap: 20_300n,
    });
    const a = await action(adapter, 'pause');
    const b = await action(adapter, 'resume');
    await submitter.submit(ALPHA, a.xdr, a.req, o());
    await submitter.submit(CHARLIE_BY_ANNE, b.xdr, b.req, o());
    expect(ledger.usedByMember(ANNE)).toBe(400n);

    const c = await action(adapter);
    const answer = await answerOf(() => submitter.submit(ALPHA_TWO, c.xdr, c.req, o()));
    expect(answer.status).toBe(429);
    expect(answer.retryAfter).toBe('7200');
    expect(answer.body.error.code).toBe('RATE_LIMITED');
    expect(answer.body.error.reason).toBe('FEE_SPONSOR_MEMBER_CAP');
    expect(answer.body.error.message).toContain('your wallet');
    expect(chain.submitted).toHaveLength(2);
    // Each principal has plenty left, and another wallet is not held back.
    expect(ledger.usedBy(ALPHA.principalId)).toBe(200n);
    await submitter.submit(BRAVO, c.xdr, c.req, o());
    expect(chain.submitted).toHaveLength(3);
    const capped = logs.filter((l) => l.startsWith('event=fee_sponsor_cap_reached '));
    expect(capped).toHaveLength(1);
    expect(capped[0]).toContain('cap=member');
    expect(capped[0]).toContain('capStroops=20300');
    expect(capped[0]).not.toContain(ANNE);
  });

  it('holds everyone together to the global cap, whatever wallet or principal sends', async () => {
    const { submitter, chain, adapter, ledger } = world({ globalDailyCap: 20_300n });
    const a = await action(adapter, 'pause');
    const b = await action(adapter, 'resume');
    await submitter.submit(ALPHA, a.xdr, a.req, o());
    await submitter.submit(BRAVO, b.xdr, b.req, o());
    expect(ledger.usedByAll()).toBe(400n);

    const c = await action(adapter);
    const refused = await refusal(() => submitter.submit(DELTA, c.xdr, c.req, o()));
    expect(refused).toBeInstanceOf(FeeSponsorCapError);
    expect((refused as FeeSponsorCapError).scope).toBe('global');
    expect((refused as FeeSponsorCapError).message).toContain('UJIRA has paid all');
    expect(chain.submitted).toHaveLength(2);
    expect(ledger.usedBy(DELTA.principalId)).toBe(0n);
    expect(ledger.usedByMember(CARA)).toBe(0n);
  });

  it('names the principal cap when that is the one that refused', async () => {
    const { submitter, adapter } = world({ dailyCap: 19_999n });
    const { req, xdr } = await action(adapter);
    const answer = await answerOf(() => submitter.submit(ALPHA, xdr, req, o()));
    expect(answer.body.error.reason).toBe('FEE_SPONSOR_PRINCIPAL_CAP');
  });

  it('gives the member and the service their room back when the network refuses', async () => {
    const { submitter, adapter, ledger, chain } = world();
    chain.balances.set(sponsor.publicKey, RESERVE);
    const { req, xdr } = await action(adapter);
    await refusal(() => submitter.submit(ALPHA, xdr, req, o()));
    expect(ledger.usedByMember(ANNE)).toBe(0n);
    expect(ledger.usedByAll()).toBe(0n);
  });

  it('sends nothing for a caller with no signed in wallet', async () => {
    const { submitter, adapter, chain, ledger } = world();
    const { req, xdr } = await action(adapter);
    const error = await refusal(() => submitter.submit({ ...ALPHA, wallet: null }, xdr, req, o()));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FeeSponsorCapError);
    expect(chain.submitted).toHaveLength(0);
    expect(ledger.rows.size).toBe(0);
  });
});

describe('a ledger that fails after the send', () => {
  // The transaction has already gone out, so its own outcome is the answer;
  // a reservation left open only overcounts the day, never undercounts it.
  it('still answers with the transaction when settling fails, and logs why', async () => {
    const { submitter, adapter, ledger, logs, chain } = world();
    ledger.settle = () => Promise.reject(new Error('database down'));
    const { req, xdr } = await pause(adapter);
    const { txHash } = await submitter.submit(ALPHA, xdr, req, o());
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.submitted).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith('event=fee_sponsor_settle_failed '))).toHaveLength(1);
    expect(ledger.usedBy(ALPHA.principalId)).toBe(20_000n);
  });

  it('still answers with the network refusal when releasing fails, and logs why', async () => {
    const { submitter, adapter, ledger, logs, chain } = world();
    ledger.release = () => Promise.reject(new Error('database down'));
    // The sponsor itself is down to its reserve, so the network refuses the bump.
    chain.balances.set(sponsor.publicKey, RESERVE);
    const { req, xdr } = await pause(adapter);
    const error = await refusal(() => submitter.submit(ALPHA, xdr, req, o()));
    expect((error as ChainError).reason).toBe('tx_rejected');
    expect(logs.filter((l) => l.startsWith('event=fee_sponsor_release_failed '))).toHaveLength(1);
  });

  it('frees the day when the network refused the bump and the ledger is up', async () => {
    const { submitter, adapter, ledger, chain } = world();
    chain.balances.set(sponsor.publicKey, RESERVE);
    const { req, xdr } = await pause(adapter);
    await refusal(() => submitter.submit(ALPHA, xdr, req, o()));
    expect(ledger.usedBy(ALPHA.principalId)).toBe(0n);
  });
});

describe('settings', () => {
  // 5 XLM per principal, 10 XLM per member and 100 XLM for everyone, a day.
  const DEFAULTS = {
    dailyCap: 50_000_000n,
    memberDailyCap: 100_000_000n,
    globalDailyCap: 1_000_000_000n,
  };

  it('reads each cap in stroops, with a default', () => {
    expect(loadFeeSponsorSettings({})).toEqual(DEFAULTS);
    expect(
      loadFeeSponsorSettings({
        UJIRA_FEE_SPONSOR_DAILY_CAP: '',
        UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP: '',
        UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP: '',
      }),
    ).toEqual(DEFAULTS);
    expect(loadFeeSponsorSettings({ UJIRA_FEE_SPONSOR_DAILY_CAP: '25000000' })).toEqual({
      ...DEFAULTS,
      dailyCap: 25_000_000n,
    });
    expect(
      loadFeeSponsorSettings({
        UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP: '70000000',
        UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP: '5000000000',
      }),
    ).toEqual({ ...DEFAULTS, memberDailyCap: 70_000_000n, globalDailyCap: 5_000_000_000n });
  });

  it('refuses anything but a whole number of stroops in range, naming the key', () => {
    for (const key of [
      'UJIRA_FEE_SPONSOR_DAILY_CAP',
      'UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP',
      'UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP',
    ]) {
      for (const bad of ['0', '-5', '1.5', '1e9', 'lots', '9223372036854775808']) {
        expect(() => loadFeeSponsorSettings({ [key]: bad })).toThrow(EngineError);
      }
      expect(() => loadFeeSponsorSettings({ [key]: 'x' })).toThrow(new RegExp(key));
    }
  });

  it('counts the seconds to the next UTC day', () => {
    expect(secondsToNextUtcDay(NOW_MS)).toBe(7_200);
    expect(secondsToNextUtcDay(Date.UTC(2026, 10, 28))).toBe(86_400);
    expect(secondsToNextUtcDay(Date.UTC(2026, 10, 28) - 1)).toBe(1);
  });
});

// Testnet numbers from 2026-12-03, when a nightly run's first create_mandate
// was refused. Simulated then, the create carried 72,923,492 stroops of
// resource fee. Extending the factory's instance, the factory's Wasm and the
// 66 KB Wasm every mandate runs back to 31 days, alone, simulated at
// 70,899,852: they had 27 days left, under the 30 at which the contracts
// extend them from inside whichever transaction comes next. What was left,
// 2,023,640, is the new mandate itself.
const LEDGERS_PER_DAY = 17_280;
const CREATE_OWN_FEE = 2_023_640n;
const SHARED_EXTENSION_FEE = 70_899_852n;
const CONTRACT_EXTENDS_BELOW = 30 * LEDGERS_PER_DAY;
const CONTRACT_EXTENDS_TO = 31 * LEDGERS_PER_DAY;
// Bringing back the archived shared entries, the 66 KB mandate Wasm above
// all. Not a measured figure: no shared entry has archived on testnet yet. It
// is set above the 5 XLM principal cap, which is what the issue is about.
const SHARED_RESTORE_FEE = 64_000_000n;
// A restored entry comes back with the network's minimum time to live.
const RESTORED_LEDGERS = 7 * LEDGERS_PER_DAY;

const code = (fill: number) =>
  stellarXdr.LedgerKey.contractCode(
    new stellarXdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, fill) }),
  );

function instanceOf(contract: string): stellarXdr.LedgerEntryData {
  return stellarXdr.LedgerEntryData.contractData(
    new stellarXdr.ContractDataEntry({
      ext: stellarXdr.ExtensionPoint.v0(),
      contract: Address.fromString(contract).toScAddress(),
      key: stellarXdr.ScVal.scvLedgerKeyContractInstance(),
      durability: stellarXdr.ContractDataDurability.persistent,
      val: stellarXdr.ScVal.scvContractInstance(
        new stellarXdr.ScContractInstance({
          executable: stellarXdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)),
          storage: null,
        }),
      ),
    }),
  );
}

function sorobanDataOf(tx: Transaction): stellarXdr.SorobanTransactionData | null {
  const env = stellarXdr.TransactionEnvelope.fromXdr(tx.toEnvelope().toXdr('base64'), 'base64');
  if (env.type !== 'envelopeTypeTx') return null;
  const ext = env.v1.tx.ext;
  return ext.type === 'sorobanData' ? ext.sorobanData : null;
}

const keyId = (key: stellarXdr.LedgerKey) => key.toXdr('base64');

/**
 * A network where a create reads the factory's instance and the shared Wasm,
 * and the contracts extend those from inside the create when they have fewer
 * than 30 days left, so its resource fee carries the rent, as on testnet.
 *
 * An archived entry is restored by the create itself, as the network does
 * since automatic restore: the simulation moves it to the read-write
 * footprint, marks it archived, and prices the restore into the resource fee.
 * With `restoreIn` set to 'preamble' the simulation instead refuses and names
 * what must be restored first, as it did before.
 */
class SharedRentNetwork extends FeeChargingNetwork {
  latest = 6_050_611;
  shared = [instanceKey(FACTORY), code(1), code(2)];
  newMandate = instanceKey(USDC_CONTRACT);
  /** Entries the create reads that are its own, such as a balance; none unless a test adds one. */
  own: stellarXdr.LedgerKey[] = [];
  liveUntil = new Map<string, number>();
  extensions: Transaction[] = [];
  restores: Transaction[] = [];
  renewalStatus: Submitted['status'] = 'SUCCESS';
  restoreStatus: Submitted['status'] = 'SUCCESS';
  restoreIn: 'transaction' | 'preamble' = 'transaction';

  constructor(daysLeft: number) {
    super();
    for (const key of this.shared) {
      this.liveUntil.set(keyId(key), this.latest + daysLeft * LEDGERS_PER_DAY);
    }
  }

  ledgersLeft(key: stellarXdr.LedgerKey): number {
    return (this.liveUntil.get(keyId(key)) ?? 0) - this.latest;
  }

  archive(key: stellarXdr.LedgerKey): void {
    this.liveUntil.set(keyId(key), 0);
  }

  archived(key: stellarXdr.LedgerKey): boolean {
    return this.ledgersLeft(key) < 0;
  }

  ledgerEntries(keys: readonly stellarXdr.LedgerKey[]): Promise<LedgerEntriesRead> {
    const entries = keys.flatMap((key) => {
      const until = this.liveUntil.get(keyId(key));
      return until === undefined
        ? []
        : [{ key, val: instanceOf(FACTORY), liveUntilLedgerSeq: until }];
    });
    return Promise.resolve({ latestLedger: this.latest, entries });
  }

  override prepare(tx: Transaction): Promise<Transaction> {
    const op = tx.operations[0];
    let data: stellarXdr.SorobanTransactionData;
    if (op?.type === 'extendFootprintTtl') {
      const asked = sorobanDataOf(tx);
      if (asked === null) throw new Error('an extension names its entries');
      for (const key of new SorobanDataBuilder(asked).getReadOnly()) {
        if (this.archived(key)) throw new Error('an archived entry cannot be extended');
      }
      data = new SorobanDataBuilder(asked).setResourceFee(SHARED_EXTENSION_FEE).build();
    } else if (op?.type === 'restoreFootprint') {
      const asked = sorobanDataOf(tx);
      if (asked === null) throw new Error('a restore names its entries');
      data = new SorobanDataBuilder(asked).setResourceFee(SHARED_RESTORE_FEE).build();
    } else {
      const read = [...this.shared, ...this.own];
      const archived = read.filter((k) => this.archived(k));
      if (archived.length > 0 && this.restoreIn === 'preamble') {
        return Promise.reject(new RestoreNeededError(archived));
      }
      const live = read.filter((k) => !this.archived(k));
      const lapsing = this.shared.some(
        (k) => !this.archived(k) && this.ledgersLeft(k) < CONTRACT_EXTENDS_BELOW,
      );
      const built = new SorobanDataBuilder()
        .setReadOnly(live)
        .setReadWrite([this.newMandate, ...archived])
        .setResourceFee(
          CREATE_OWN_FEE +
            (lapsing ? SHARED_EXTENSION_FEE : 0n) +
            (archived.length > 0 ? SHARED_RESTORE_FEE : 0n),
        )
        .build();
      data =
        archived.length === 0
          ? built
          : new stellarXdr.SorobanTransactionData({
              ext: stellarXdr.SorobanTransactionDataExt.resourceExt(
                new stellarXdr.SorobanResourcesExtV0({
                  archivedSorobanEntries: archived.map((_, i) => i + 1),
                }),
              ),
              resources: built.resources,
              resourceFee: built.resourceFee,
            });
    }
    return Promise.resolve(
      TransactionBuilder.cloneFrom(tx, {
        fee: '10000',
        sorobanData: data,
        networkPassphrase: TESTNET_PASSPHRASE,
      }).build(),
    );
  }

  override async submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
    const data = sorobanDataOf(inner);
    const op = inner.operations[0];
    if (op?.type === 'extendFootprintTtl') {
      this.extensions.push(inner);
      if (this.renewalStatus === 'FAILED') {
        return { hash: Buffer.from(tx.hash()).toString('hex'), status: 'FAILED' };
      }
      for (const key of new SorobanDataBuilder(data ?? undefined).getReadOnly()) {
        this.liveUntil.set(key.toXdr('base64'), this.latest + op.extendTo);
      }
    } else if (op?.type === 'restoreFootprint') {
      this.restores.push(inner);
      if (this.restoreStatus === 'FAILED') {
        return { hash: Buffer.from(tx.hash()).toString('hex'), status: 'FAILED' };
      }
      for (const key of new SorobanDataBuilder(data ?? undefined).getReadWrite()) {
        if (this.archived(key)) this.liveUntil.set(keyId(key), this.latest + RESTORED_LEDGERS);
      }
    } else if (data !== null) {
      for (const key of [...this.shared, ...this.own]) {
        if (this.archived(key)) this.liveUntil.set(keyId(key), this.latest + RESTORED_LEDGERS);
      }
      // The contracts extend what they find under 30 days, inside the create.
      for (const key of this.shared) {
        if (this.ledgersLeft(key) < CONTRACT_EXTENDS_BELOW) {
          this.liveUntil.set(key.toXdr('base64'), this.latest + CONTRACT_EXTENDS_TO);
        }
      }
    }
    const sent = await super.submit(tx);
    const resource = data === null ? 0n : data.resourceFee;
    const payer = tx instanceof FeeBumpTransaction ? tx.feeSource : tx.source;
    this.balances.set(payer, (this.balances.get(payer) ?? 0n) - resource);
    return { ...sent, feeCharged: (sent.feeCharged ?? 0n) + resource };
  }
}

const createAction = (): MandateAction => ({
  kind: 'create',
  principal: principal.publicKey,
  agent: testSigner('agent').publicKey,
  executor: testSigner('executor').publicKey,
  approvers: [principal.publicKey],
  approvalsRequired: 1,
  limits: {
    totalBudget: 100_000_000n,
    perPaymentCap: 20_000_000n,
    perRecipientDailyCap: 50_000_000n,
    approvalThreshold: 15_000_000n,
    payoutTtlSeconds: 86_400n,
    expiresAt: BigInt(NOW_MS / 1000 + 2 * 86_400),
  },
  recipients: [],
});

async function create(adapter: StellarChainAdapter): Promise<{ req: SigningRequest; xdr: string }> {
  const req = await adapter.prepareMandateAction(null, createAction(), o());
  return { req, xdr: signed(req) };
}

describe("a fresh principal's first create_mandate", () => {
  it('is sponsored with the default caps when the shared Wasm is days into its last month', async () => {
    const chain = new SharedRentNetwork(27);
    const { submitter, adapter, ledger } = world({ chain });

    const { req, xdr } = await create(adapter);
    await submitter.submit(ALPHA, xdr, req, o());

    // The principal is charged for its own mandate, not for everyone's Wasm.
    expect(ledger.usedBy(ALPHA.principalId)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
    expect(ledger.usedBy(ALPHA.principalId)).toBeLessThan(DEFAULT_FEE_SPONSOR_DAILY_CAP);
  });

  it('has the sponsor renew the shared entries first, past where the contracts would', async () => {
    const chain = new SharedRentNetwork(27);
    const { adapter } = world({ chain });

    await create(adapter);

    expect(chain.extensions).toHaveLength(1);
    expect(chain.extensions[0]?.source).toBe(sponsor.publicKey);
    for (const key of chain.shared) {
      expect(chain.ledgersLeft(key)).toBeGreaterThan(31 * LEDGERS_PER_DAY);
    }
  });

  it('renews once: the next create finds them renewed and sends nothing more', async () => {
    const chain = new SharedRentNetwork(27);
    const { submitter, adapter, ledger } = world({ chain });

    const first = await create(adapter);
    await submitter.submit(ALPHA, first.xdr, first.req, o());
    const second = await create(adapter);
    await submitter.submit(BRAVO, second.xdr, second.req, o());

    expect(chain.extensions).toHaveLength(1);
    expect(chain.restores).toHaveLength(0);
    expect(ledger.usedBy(BRAVO.principalId)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
  });

  it('leaves entries with more than a month left alone', async () => {
    const chain = new SharedRentNetwork(40);
    const { adapter } = world({ chain });

    await create(adapter);

    expect(chain.extensions).toHaveLength(0);
    expect(chain.restores).toHaveLength(0);
  });

  it('renews nothing without a sponsor, since the principal then pays its own way', async () => {
    const chain = new SharedRentNetwork(27);
    const { adapter } = world({ chain, withSponsor: false });

    const { req } = await create(adapter);

    expect(chain.extensions).toHaveLength(0);
    const tx = TransactionBuilder.fromXdr(req.xdr, TESTNET_PASSPHRASE) as Transaction;
    expect(sorobanDataOf(tx)?.resourceFee).toBe(CREATE_OWN_FEE + SHARED_EXTENSION_FEE);
  });

  it('answers a typed error, and hands out nothing, when the renewal fails on chain', async () => {
    const chain = new SharedRentNetwork(27);
    chain.renewalStatus = 'FAILED';
    const { adapter } = world({ chain });

    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).code).toBe('TX_FAILED');
    expect((error as ChainError).reason).toBe('shared_renewal_failed');
  });

  it('still refuses a principal past its cap', async () => {
    const chain = new SharedRentNetwork(27);
    const { submitter, adapter } = world({ chain, dailyCap: CREATE_OWN_FEE - 1n });

    const { req, xdr } = await create(adapter);

    expect(await refusal(() => submitter.submit(ALPHA, xdr, req, o()))).toBeInstanceOf(
      FeeSponsorCapError,
    );
  });
});

function envelopeOf(req: SigningRequest): Transaction {
  return TransactionBuilder.fromXdr(req.xdr, TESTNET_PASSPHRASE) as Transaction;
}

/** Indices into the read-write footprint the transaction would restore itself. */
function restoredBy(tx: Transaction): number[] {
  const ext = sorobanDataOf(tx)?.ext;
  return ext?.type === 'resourceExt' ? ext.resourceExt.archivedSorobanEntries : [];
}

describe('an archived shared entry', () => {
  // The keep alive restores shared entries on its own, so one is archived
  // only after weeks without it and without any prepare touching the entry.
  function archivedWasm(): SharedRentNetwork {
    const chain = new SharedRentNetwork(40);
    const [, , mandateWasm] = chain.shared;
    if (mandateWasm === undefined) throw new Error('the mandate Wasm');
    chain.archive(mandateWasm);
    return chain;
  }

  it("leaves a fresh principal's first create_mandate sponsored under the default caps", async () => {
    const chain = archivedWasm();
    const { submitter, adapter, ledger } = world({ chain });

    const { req, xdr } = await create(adapter);
    await submitter.submit(ALPHA, xdr, req, o());

    expect(ledger.usedBy(ALPHA.principalId)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
    expect(ledger.usedByMember(ANNE)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
  });

  it('is restored and then renewed by the sponsor, each in a transaction of its own', async () => {
    const chain = archivedWasm();
    const { adapter, logs } = world({ chain });
    const before = chain.balances.get(sponsor.publicKey) ?? 0n;

    const { req } = await create(adapter);

    expect(chain.restores).toHaveLength(1);
    const restore = chain.restores[0];
    expect(restore?.source).toBe(sponsor.publicKey);
    expect(
      new SorobanDataBuilder(sorobanDataOf(restore as Transaction) ?? undefined).getReadWrite(),
    ).toHaveLength(1);
    expect(chain.extensions).toHaveLength(1);
    expect(chain.extensions[0]?.source).toBe(sponsor.publicKey);
    for (const key of chain.shared) {
      expect(chain.ledgersLeft(key)).toBeGreaterThan(31 * LEDGERS_PER_DAY);
    }
    // The envelope the principal signs carries its own work and nothing to restore.
    const tx = envelopeOf(req);
    expect(sorobanDataOf(tx)?.resourceFee).toBe(CREATE_OWN_FEE);
    expect(restoredBy(tx)).toEqual([]);
    expect(chain.balances.get(sponsor.publicKey)).toBeLessThan(before - SHARED_RESTORE_FEE);

    const restored = logs.filter((l) => l.startsWith('event=shared_entries_restored '));
    expect(restored).toHaveLength(1);
    expect(restored[0]).toContain('count=1');
    expect(restored[0]).toContain(`feeStroops=${String(SHARED_RESTORE_FEE + 100n)}`);
    expect(restored[0]).toContain(
      `txHash=${Buffer.from((restore as Transaction).hash()).toString('hex')}`,
    );
  });

  it('is restored when the simulation names it in a restore preamble instead', async () => {
    const chain = archivedWasm();
    chain.restoreIn = 'preamble';
    const { adapter } = world({ chain });

    const { req } = await create(adapter);

    expect(chain.restores).toHaveLength(1);
    expect(chain.extensions).toHaveLength(1);
    expect(sorobanDataOf(envelopeOf(req))?.resourceFee).toBe(CREATE_OWN_FEE);
  });

  it('restores once when two prepares race for it', async () => {
    const chain = archivedWasm();
    const { submitter, adapter, ledger } = world({ chain });

    const [a, b] = await Promise.all([create(adapter), create(adapter)]);

    expect(chain.restores).toHaveLength(1);
    expect(chain.extensions).toHaveLength(1);
    for (const { req } of [a, b]) {
      expect(sorobanDataOf(envelopeOf(req))?.resourceFee).toBe(CREATE_OWN_FEE);
    }
    await submitter.submit(ALPHA, a.xdr, a.req, o());
    await submitter.submit(BRAVO, b.xdr, b.req, o());
    expect(ledger.usedBy(ALPHA.principalId)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
    expect(ledger.usedBy(BRAVO.principalId)).toBeLessThan(CREATE_OWN_FEE + 1_000n);
  });

  it('answers a typed error, and hands out nothing, when the restore fails on chain', async () => {
    const chain = archivedWasm();
    chain.restoreStatus = 'FAILED';
    const { adapter, logs } = world({ chain });

    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).code).toBe('TX_FAILED');
    expect((error as ChainError).reason).toBe('shared_restore_failed');
    expect((error as ChainError).txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.extensions).toHaveLength(0);
    expect(logs.filter((l) => l.startsWith('event=shared_entries_restored '))).toHaveLength(0);
  });

  it('tries again on the next prepare after a failed restore', async () => {
    const chain = archivedWasm();
    chain.restoreStatus = 'FAILED';
    const { adapter } = world({ chain });
    await refusal(() => create(adapter));

    chain.restoreStatus = 'SUCCESS';
    const { req } = await create(adapter);

    expect(chain.restores).toHaveLength(2);
    expect(sorobanDataOf(envelopeOf(req))?.resourceFee).toBe(CREATE_OWN_FEE);
  });

  it("leaves a principal's own archived entry to its transaction", async () => {
    const chain = new SharedRentNetwork(40);
    const own = balanceKey(USDC_CONTRACT, MANDATE);
    chain.own = [own];
    chain.archive(own);
    const { adapter } = world({ chain });

    const { req } = await create(adapter);

    expect(chain.restores).toHaveLength(0);
    expect(restoredBy(envelopeOf(req))).toHaveLength(1);
  });

  it('restores nothing without a sponsor, since the principal then pays its own way', async () => {
    const chain = archivedWasm();
    const { adapter } = world({ chain, withSponsor: false });

    const { req } = await create(adapter);

    expect(chain.restores).toHaveLength(0);
    expect(chain.extensions).toHaveLength(0);
    const tx = envelopeOf(req);
    expect(sorobanDataOf(tx)?.resourceFee).toBe(CREATE_OWN_FEE + SHARED_RESTORE_FEE);
    expect(restoredBy(tx)).toHaveLength(1);
  });

  it('answers restore_needed as before without a sponsor when the simulation asks for a restore', async () => {
    const chain = archivedWasm();
    chain.restoreIn = 'preamble';
    const { adapter } = world({ chain, withSponsor: false });

    const error = await refusal(() => create(adapter));

    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).reason).toBe('restore_needed');
    expect(chain.restores).toHaveLength(0);
  });
});
