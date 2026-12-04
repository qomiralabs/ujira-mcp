// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sponsored reserves end to end, minus the database: the /v1 routes, the
// service, the real Stellar adapter on a network in memory that keeps
// accounts, sequence numbers and balances the way Stellar does, a store that
// keeps the database's rules, and the fee sponsor's ledger.

import { randomUUID } from 'node:crypto';

import {
  Account,
  FeeBumpTransaction,
  Keypair,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { createAuthenticate } from '../src/api/authenticate.js';
import { memoryIdempotencyStore } from '../src/api/idempotency.js';
import { accountSponsorshipRoutes } from '../src/api/routes/account-sponsorship.js';
import { newSessionToken, sessionTokenHash, SESSION_COOKIE } from '../src/auth/session-token.js';
import { SignIn } from '../src/auth/sign-in.js';
import type { TokenAuthenticator } from '../src/auth/token-auth.js';
import { ChainError } from '../src/chain/adapter.js';
import { OPENING_RESERVE_STROOPS } from '../src/chain/stellar/account-opening.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { TESTNET_PASSPHRASE } from '../src/chain/stellar/gateway.js';
import {
  TxRejectedError,
  type AccountFacts,
  type StellarNetworkPort,
  type Submitted,
} from '../src/chain/stellar/network.js';
import type {
  AccountSponsorship,
  NewAccountOpening,
  PreparedOpening,
  ProjectContext,
} from '../src/db/index.js';
import {
  AccountSponsorshipService,
  DEFAULT_ACCOUNT_SPONSOR_DAILY_CAP,
  loadAccountSponsorSettings,
  SETTLE_GRACE_MS,
  type AccountSponsorshipStore,
  type ReservedOpening,
} from '../src/payouts/account-sponsorship.js';
import {
  DEFAULT_FEE_SPONSOR_SETTINGS,
  type FeeLedger,
  type FeeReservation,
} from '../src/payouts/fee-sponsorship.js';
import { FakeMandateRpc, testSigner } from './fake-rpc.js';
import { ProjectSignInStore } from './mandate-helpers.js';
import { ORIGIN, verifier, type Clock } from './sign-in-helpers.js';

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = 'USDC:' + ISSUER;
const ASSET = {
  code: 'USDC',
  issuer: ISSUER,
  contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
};
// 2026-12-04T22:00:00Z, two hours before the UTC day turns.
const START = Date.UTC(2026, 11, 4, 22, 0, 0);
const sponsor = testSigner('fee-sponsor');

interface Ledger {
  xlm: bigint;
  trustlines: Set<string>;
  sponsor: string | null;
}

/**
 * Stellar's accounts as far as an opening touches them: sequence numbers,
 * XLM balances, trustlines and who sponsors an account. A transaction is
 * applied whole or refused whole.
 */
class AccountsNetwork implements StellarNetworkPort {
  readonly accounts = new Map<string, Ledger & { seq: bigint }>([
    [
      sponsor.publicKey,
      { seq: 500n, xlm: 10_000n * 10_000_000n, trustlines: new Set(), sponsor: null },
    ],
  ]);
  /** Reserves the sponsor has locked for others, in stroops. */
  sponsoring = 0n;
  readonly sent: Transaction[] = [];
  refusal: Error | undefined;
  failOnChain = false;

  account() {
    return Promise.resolve({ exists: true, xlm: '100', usdc: null });
  }
  accountFacts(address: string): Promise<AccountFacts> {
    const found = this.accounts.get(address);
    return Promise.resolve({
      exists: found !== undefined,
      trustlines: found === undefined ? [] : [...found.trustlines],
      memoRequired: false,
    });
  }
  loadAccount(address: string): Promise<Account> {
    const found = this.accounts.get(address);
    if (found === undefined) {
      return Promise.reject(
        new ChainError('INVALID_ADDRESS', 'no account', { reason: 'account_not_found' }),
      );
    }
    return Promise.resolve(new Account(address, found.seq.toString()));
  }
  prepare(tx: Transaction): Promise<Transaction> {
    return Promise.resolve(tx);
  }
  submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    if (tx instanceof FeeBumpTransaction) throw new Error('an opening is never fee bumped');
    if (this.refusal !== undefined) return Promise.reject(this.refusal);
    const source = this.accounts.get(tx.source);
    if (source === undefined || BigInt(tx.sequence) !== source.seq + 1n) {
      return Promise.reject(new TxRejectedError('txBadSeq'));
    }
    source.seq += 1n;
    const fee = 100n * BigInt(tx.operations.length);
    source.xlm -= fee;
    this.sent.push(tx);
    const hash = Buffer.from(tx.hash()).toString('hex');
    if (this.failOnChain) return Promise.resolve({ hash, status: 'FAILED', feeCharged: fee });
    let sponsoring: string | null = null;
    for (const op of tx.operations) {
      switch (op.type) {
        case 'beginSponsoringFutureReserves':
          sponsoring = op.source ?? tx.source;
          break;
        case 'createAccount':
          this.accounts.set(op.destination, {
            seq: 1n,
            xlm: BigInt(Math.round(Number(op.startingBalance) * 10_000_000)),
            trustlines: new Set(),
            sponsor: sponsoring,
          });
          this.sponsoring += 10_000_000n;
          break;
        case 'changeTrust': {
          const owner = this.accounts.get(op.source ?? tx.source);
          owner?.trustlines.add(op.line.toString());
          this.sponsoring += 5_000_000n;
          break;
        }
        case 'endSponsoringFutureReserves':
          sponsoring = null;
          break;
        default:
          throw new Error(`the network was sent a ${op.type}`);
      }
    }
    return Promise.resolve({ hash, status: 'SUCCESS', feeCharged: fee });
  }
  friendbot(): Promise<void> {
    return Promise.resolve();
  }
  latestLedger(): Promise<number> {
    return Promise.resolve(1);
  }
}

const key = (t: ProjectContext) => `${t.principalId}|${t.projectId}`;
const HOLDING = new Set(['reserved', 'created']);

/** The database's rules in memory: one per project, per principal and per wallet, and a daily total. */
class MemoryStore implements AccountSponsorshipStore {
  readonly rows = new Map<string, { tenant: ProjectContext; row: AccountSponsorship }>();
  failSettle = false;

  visible(tenant: ProjectContext): Promise<AccountSponsorship | undefined> {
    return Promise.resolve(this.rows.get(key(tenant))?.row);
  }
  prepare(tenant: ProjectContext, input: NewAccountOpening): Promise<PreparedOpening> {
    const found = this.rows.get(key(tenant));
    if (found !== undefined && HOLDING.has(found.row.status)) {
      return Promise.resolve({ kind: 'held', sponsorship: found.row });
    }
    const row: AccountSponsorship = {
      id: found?.row.id ?? randomUUID(),
      projectId: tenant.projectId,
      ...input,
      status: 'prepared',
    };
    this.rows.set(key(tenant), { tenant, row });
    return Promise.resolve({ kind: 'prepared', sponsorship: row });
  }
  reserve(
    tenant: ProjectContext,
    input: { id: string; day: string; globalDailyCap: bigint; now: Date },
  ): Promise<ReservedOpening> {
    const found = this.rows.get(key(tenant));
    if (
      found?.row.id !== input.id ||
      found.row.status !== 'prepared' ||
      found.row.expiresAt <= input.now
    ) {
      return Promise.resolve({ kind: 'stale' });
    }
    const holding = [...this.rows.values()].filter((r) => HOLDING.has(r.row.status));
    if (
      holding.some(
        (r) => r.tenant.principalId === tenant.principalId || r.row.account === found.row.account,
      )
    ) {
      return Promise.resolve({ kind: 'taken' });
    }
    const used = holding
      .filter((r) => r.row.day === input.day)
      .reduce((sum, r) => sum + r.row.reserve, 0n);
    if (used + found.row.reserve > input.globalDailyCap) {
      return Promise.resolve({ kind: 'capped', used });
    }
    found.row = { ...found.row, status: 'reserved', day: input.day };
    return Promise.resolve({ kind: 'reserved' });
  }
  private move(tenant: ProjectContext, id: string, to: 'created' | 'released'): boolean {
    const found = this.rows.get(key(tenant));
    if (found?.row.id !== id || found.row.status !== 'reserved') return false;
    found.row = { ...found.row, status: to };
    return true;
  }
  settle(tenant: ProjectContext, id: string): Promise<boolean> {
    if (this.failSettle) return Promise.reject(new Error('db down'));
    return Promise.resolve(this.move(tenant, id, 'created'));
  }
  release(tenant: ProjectContext, id: string): Promise<boolean> {
    return Promise.resolve(this.move(tenant, id, 'released'));
  }
}

/** The fee sponsor's ledger, per principal only, which is all these tests need of it. */
class MemoryFees implements FeeLedger {
  readonly open = new Map<string, bigint>();
  used = new Map<string, bigint>();
  failWith: Error | undefined;
  reserve(
    tenant: ProjectContext,
    entry: { innerTxHash: string; maxFee: bigint; dailyCap: bigint },
  ): Promise<FeeReservation> {
    if (this.failWith !== undefined) return Promise.reject(this.failWith);
    const used = this.used.get(tenant.principalId) ?? 0n;
    if (used + entry.maxFee > entry.dailyCap) {
      return Promise.resolve({ kind: 'capped', cap: 'principal', used });
    }
    this.used.set(tenant.principalId, used + entry.maxFee);
    this.open.set(entry.innerTxHash, entry.maxFee);
    return Promise.resolve({ kind: 'reserved', used: used + entry.maxFee });
  }
  settle(tenant: ProjectContext, entry: { innerTxHash: string; charged: bigint }) {
    const max = this.open.get(entry.innerTxHash) ?? 0n;
    this.open.delete(entry.innerTxHash);
    const used = this.used.get(tenant.principalId) ?? 0n;
    this.used.set(tenant.principalId, used - max + entry.charged);
    return Promise.resolve(true);
  }
  release(tenant: ProjectContext, entry: { innerTxHash: string }) {
    const max = this.open.get(entry.innerTxHash) ?? 0n;
    this.open.delete(entry.innerTxHash);
    this.used.set(tenant.principalId, (this.used.get(tenant.principalId) ?? 0n) - max);
    return Promise.resolve(true);
  }
}

/** The answers these routes give, loosely, as a client reads them. */
interface Body {
  readonly error?: { readonly code?: string; readonly reason?: string };
  readonly signingRequest?: Readonly<Record<string, string>>;
  readonly txHash?: string;
  readonly [field: string]: unknown;
}

interface Member {
  readonly cookie: string;
  readonly wallet: Keypair;
}

function harness(o: { withSponsor?: boolean; globalDailyCap?: bigint; feeCap?: bigint } = {}) {
  const clock: Clock = { now: START };
  const chain = new AccountsNetwork();
  const adapter = new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain,
    factory: FACTORY,
    asset: ASSET,
    now: () => clock.now,
    ...(o.withSponsor === false ? {} : { feeSponsor: sponsor }),
  });
  const store = new MemoryStore();
  const fees = new MemoryFees();
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
  };
  const now = () => new Date(clock.now);
  const signIns = new ProjectSignInStore(clock);
  const signIn = new SignIn({ store: signIns, verifier, origin: ORIGIN, log, now });
  const tokens: TokenAuthenticator = {
    authenticate: (credentials) =>
      Promise.resolve(
        credentials.authorization === 'Bearer ujk_test_key'
          ? {
              ok: true,
              tenant: {
                principalId: randomUUID(),
                projectId: randomUUID(),
                tokenId: randomUUID(),
                prefix: 'ujk_test_fake',
                scopes: ['mandates:read', 'mandates:write'],
              },
            }
          : { ok: false, code: 'TOKEN_INVALID' },
      ),
    forget: () => undefined,
  };
  const service = new AccountSponsorshipService({
    sponsor: adapter,
    store,
    fees,
    feeSettings: {
      ...DEFAULT_FEE_SPONSOR_SETTINGS,
      dailyCap: o.feeCap ?? DEFAULT_FEE_SPONSOR_SETTINGS.dailyCap,
    },
    settings: { globalDailyCap: o.globalDailyCap ?? DEFAULT_ACCOUNT_SPONSOR_DAILY_CAP },
    reserveStroops: OPENING_RESERVE_STROOPS,
    log,
    now: () => clock.now,
  });
  const v1 = createV1App({
    routes: accountSponsorshipRoutes({
      authenticate: createAuthenticate({ tokens, session: { signIn, origin: ORIGIN } }),
      service,
      idempotency: memoryIdempotencyStore(now),
      log,
    }),
    log,
  });

  async function join(context: ProjectContext, wallet = Keypair.random()): Promise<Member> {
    signIns.access.set(`${wallet.publicKey()}|${context.projectId}`, { ...context, role: 'owner' });
    const token = newSessionToken();
    const hash = sessionTokenHash(token);
    if (hash === undefined) throw new Error('a new token did not hash');
    await signIns.createSession({
      tokenSha256: hash,
      walletAddress: wallet.publicKey(),
      idleSeconds: 3_600,
      absoluteSeconds: 86_400,
    });
    return { cookie: token, wallet };
  }

  async function call(
    method: string,
    path: string,
    c: { member?: Member; project?: string; body?: unknown; key?: string; bearer?: string } = {},
  ) {
    const headers: Record<string, string> = { origin: ORIGIN };
    if (c.body !== undefined) headers['content-type'] = 'application/json';
    if (c.member !== undefined) headers['cookie'] = `${SESSION_COOKIE}=${c.member.cookie}`;
    if (c.project !== undefined) headers['ujira-project'] = c.project;
    if (c.bearer !== undefined) headers['authorization'] = `Bearer ${c.bearer}`;
    if (method === 'POST' && path.endsWith('/submit'))
      headers['idempotency-key'] = c.key ?? randomUUID();
    const res = await v1.app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(c.body === undefined ? {} : { body: JSON.stringify(c.body) }),
      }),
      { requestId: randomUUID(), client: '203.0.113.9' },
    );
    const text = await res.text();
    return {
      status: res.status,
      json: (text === '' ? {} : JSON.parse(text)) as Body,
      headers: res.headers,
    };
  }

  async function tenant() {
    const context = { principalId: randomUUID(), projectId: randomUUID() };
    return { context, member: await join(context) };
  }

  const status = (m: Member, ctx: ProjectContext) =>
    call('GET', '/v1/account-sponsorship', { member: m, project: ctx.projectId });
  const prepare = (m: Member, ctx: ProjectContext) =>
    call('POST', '/v1/account-sponsorship/prepare', {
      member: m,
      project: ctx.projectId,
      body: {},
    });
  async function submit(
    m: Member,
    ctx: ProjectContext,
    request: Readonly<Record<string, string>> | undefined,
    key?: string,
  ) {
    if (request === undefined) throw new Error('no signing request to sign');
    const tx = TransactionBuilder.fromXdr(request['xdr'] ?? '', TESTNET_PASSPHRASE) as Transaction;
    tx.sign(m.wallet);
    return call('POST', '/v1/account-sponsorship/submit', {
      member: m,
      project: ctx.projectId,
      body: { signingRequestId: request['id'], xdr: tx.toXdr() },
      ...(key === undefined ? {} : { key }),
    });
  }
  async function open(m: Member, ctx: ProjectContext) {
    const prepared = await prepare(m, ctx);
    expect(prepared.status).toBe(201);
    return submit(m, ctx, prepared.json.signingRequest);
  }

  return { clock, chain, store, fees, lines, join, call, tenant, status, prepare, submit, open };
}

const reasonOf = (a: { json: Body }) => a.json.error?.reason;
const codeOf = (a: { json: Body }) => a.json.error?.code;

describe('a principal whose wallet has no Stellar account', () => {
  it('gets an account opened by the sponsor, with the reserves paid by the sponsor', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    const before = await h.status(member, context);
    expect(before.status).toBe(200);
    expect(before.json).toEqual({
      account: member.wallet.publicKey(),
      exists: false,
      sponsorAvailable: true,
      reserveStroops: '15000000',
      sponsorship: null,
    });

    const prepared = await h.prepare(member, context);
    expect(prepared.status).toBe(201);
    const request = prepared.json.signingRequest;
    expect(request).toMatchObject({
      action: 'open_account',
      signer: member.wallet.publicKey(),
      network: 'stellar:testnet',
    });
    expect(request?.['summary']).toContain('1.5 XLM');

    const sponsorXlm = h.chain.accounts.get(sponsor.publicKey)?.xlm ?? 0n;
    const sent = await h.submit(member, context, request);
    expect(sent.status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
    expect(sent.json.txHash).toBe(Buffer.from(h.chain.sent[0]?.hash() ?? []).toString('hex'));

    // The account exists, holds the USDC trustline and no XLM, and the
    // sponsor carries its reserves.
    const opened = h.chain.accounts.get(member.wallet.publicKey());
    expect(opened).toMatchObject({ xlm: 0n, sponsor: sponsor.publicKey });
    expect([...(opened?.trustlines ?? [])]).toEqual([USDC]);
    expect(h.chain.sponsoring).toBe(OPENING_RESERVE_STROOPS);
    // The sponsor paid the fee and nothing else left its balance.
    expect(sponsorXlm - (h.chain.accounts.get(sponsor.publicKey)?.xlm ?? 0n)).toBe(400n);

    const after = await h.status(member, context);
    expect(after.json).toMatchObject({ exists: true, sponsorship: { status: 'created' } });
    expect(h.lines.some((l) => l.includes('account_sponsored'))).toBe(true);
    // The log names ids and numbers, never the wallet.
    expect(h.lines.join('\n')).not.toContain(member.wallet.publicKey());
  });

  it('signs a transaction in which nothing can move what the principal holds', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    await h.open(member, context);
    const tx = h.chain.sent[0];
    if (tx === undefined) throw new Error('nothing was sent');
    const owner = member.wallet.publicKey();
    // Only two operations act for the new account: a trustline and the end
    // of the sponsorship. Neither can send anything anywhere.
    expect(
      tx.operations.filter((op) => (op.source ?? tx.source) === owner).map((op) => op.type),
    ).toEqual(['changeTrust', 'endSponsoringFutureReserves']);
    expect(tx.source).toBe(sponsor.publicKey);
    const create = tx.operations.find((op) => op.type === 'createAccount');
    expect(create).toMatchObject({ startingBalance: '0.0000000', source: sponsor.publicKey });
    // The sponsor signs the transaction, and is never added as a signer on the account.
    expect(tx.operations.some((op) => op.type === 'setOptions')).toBe(false);
  });
});

describe('a second request', () => {
  it('is refused once the wallet has its account, and builds nothing', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    await h.open(member, context);
    const again = await h.prepare(member, context);
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe('ACCOUNT_SPONSORSHIP_REFUSED');
    expect(reasonOf(again)).toBe('ALREADY_SPONSORED');
    expect(h.chain.sent).toHaveLength(1);
  });

  it('is refused for another wallet of the same principal: one account per principal', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    await h.open(member, context);
    const other = await h.join(context);
    const answer = await h.prepare(other, context);
    expect(reasonOf(answer)).toBe('ALREADY_SPONSORED');
  });

  it('is refused from another project of the same principal at submit', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    const second = { principalId: context.principalId, projectId: randomUUID() };
    const colleague = await h.join(second);
    const theirs = await h.prepare(colleague, second);
    await h.open(member, context);
    const sent = await h.submit(colleague, second, theirs.json.signingRequest);
    expect(sent.status).toBe(409);
    expect(reasonOf(sent)).toBe('ALREADY_SPONSORED');
    expect(h.chain.sent).toHaveLength(1);
  });

  it('is refused for the same signed request sent twice under a new key', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    const prepared = await h.prepare(member, context);
    const request = prepared.json.signingRequest;
    expect((await h.submit(member, context, request)).status).toBe(200);
    const twice = await h.submit(member, context, request);
    expect(codeOf(twice)).toBe('SIGNING_REQUEST_USED');
    expect(h.chain.sent).toHaveLength(1);
  });
});

describe('a principal who already has an account', () => {
  it('is not sponsored, and nothing is built or reserved', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.chain.accounts.set(member.wallet.publicKey(), {
      seq: 1n,
      xlm: 20_000_000n,
      trustlines: new Set(),
      sponsor: null,
    });
    const before = await h.status(member, context);
    expect(before.json['exists']).toBe(true);
    const answer = await h.prepare(member, context);
    expect(answer.status).toBe(409);
    expect(reasonOf(answer)).toBe('ACCOUNT_EXISTS');
    expect(h.store.rows.size).toBe(0);
    expect(h.chain.sent).toEqual([]);
  });
});

describe('the caps', () => {
  it('holds everyone together to the daily total of reserves, and sends nothing past it', async () => {
    const h = harness({ globalDailyCap: OPENING_RESERVE_STROOPS });
    const first = await h.tenant();
    expect((await h.open(first.member, first.context)).status).toBe(200);
    const second = await h.tenant();
    const capped = await h.open(second.member, second.context);
    expect(capped.status).toBe(429);
    expect(codeOf(capped)).toBe('RATE_LIMITED');
    expect(reasonOf(capped)).toBe('ACCOUNT_SPONSOR_GLOBAL_CAP');
    expect(capped.headers.get('retry-after')).toBe('7200');
    expect(h.chain.sent).toHaveLength(1);
    expect(h.fees.open.size).toBe(0);
    expect(h.lines.some((l) => l.includes('account_sponsor_cap_reached'))).toBe(true);

    // The next UTC day starts from nothing.
    h.clock.now += 3 * 3_600_000;
    expect((await h.open(second.member, second.context)).status).toBe(200);
  });

  it('counts the fee against the principal fee cap and gives the reserve back when it refuses', async () => {
    const h = harness({ feeCap: 1_000n });
    const { context, member } = await h.tenant();
    const capped = await h.open(member, context);
    expect(capped.status).toBe(429);
    expect(reasonOf(capped)).toBe('FEE_SPONSOR_PRINCIPAL_CAP');
    expect(h.chain.sent).toEqual([]);
    expect([...h.store.rows.values()][0]?.row.status).toBe('released');
    // Prepared again, it is an opening like any other.
    const again = await h.prepare(member, context);
    expect(again.status).toBe(201);
  });

  it('gives the reserve back when the fee ledger fails', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.fees.failWith = new Error('ledger down');
    const answer = await h.open(member, context);
    expect(answer.status).toBe(500);
    expect([...h.store.rows.values()][0]?.row.status).toBe('released');
    expect(h.chain.sent).toEqual([]);
  });
});

describe('when the network does not take it', () => {
  it('gives everything back when the sponsor moved on since it was prepared', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    const prepared = await h.prepare(member, context);
    const s = h.chain.accounts.get(sponsor.publicKey);
    if (s !== undefined) s.seq += 1n;
    const answer = await h.submit(member, context, prepared.json.signingRequest);
    expect(codeOf(answer)).toBe('SIGNING_REQUEST_MISMATCH');
    expect([...h.store.rows.values()][0]?.row.status).toBe('released');
    expect(h.fees.open.size).toBe(0);
    expect((await h.open(member, context)).status).toBe(200);
  });

  it('releases an opening that failed on chain, so it can be tried again', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.chain.failOnChain = true;
    const answer = await h.open(member, context);
    expect(codeOf(answer)).toBe('TX_FAILED');
    expect([...h.store.rows.values()][0]?.row.status).toBe('released');
    h.chain.failOnChain = false;
    expect((await h.open(member, context)).status).toBe(200);
  });

  it('keeps a lost answer counted until its envelope runs out, then reads the chain', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.chain.refusal = new ChainError('TIMEOUT', 'lost', { reason: 'submission_unknown' });
    const lost = await h.open(member, context);
    expect(codeOf(lost)).toBe('CHAIN_UNAVAILABLE');
    expect((await h.status(member, context)).json['sponsorship']).toMatchObject({
      status: 'reserved',
    });
    // Still reserved while it could land.
    expect(reasonOf(await h.prepare(member, context))).toBe('ALREADY_SPONSORED');
    h.chain.refusal = undefined;
    h.clock.now += 300_000 + SETTLE_GRACE_MS;
    expect((await h.status(member, context)).json['sponsorship']).toMatchObject({
      status: 'released',
    });
    expect(h.lines.some((l) => l.includes('account_sponsorship_reconciled'))).toBe(true);
    expect((await h.open(member, context)).status).toBe(200);
  });

  it('settles a lost answer that did land', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.chain.refusal = new ChainError('TIMEOUT', 'lost', { reason: 'submission_unknown' });
    await h.open(member, context);
    // It landed after all.
    h.chain.accounts.set(member.wallet.publicKey(), {
      seq: 1n,
      xlm: 0n,
      trustlines: new Set([USDC]),
      sponsor: sponsor.publicKey,
    });
    h.clock.now += 300_000 + SETTLE_GRACE_MS;
    expect((await h.status(member, context)).json['sponsorship']).toMatchObject({
      status: 'created',
    });
  });

  it('still answers with the transaction when recording it fails, and logs why', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    h.store.failSettle = true;
    expect((await h.open(member, context)).status).toBe(200);
    expect(h.lines.some((l) => l.includes('account_sponsorship_settle_failed'))).toBe(true);
  });
});

describe('who may ask', () => {
  it('takes a dashboard session, never an API key', async () => {
    const h = harness();
    const answer = await h.call('GET', '/v1/account-sponsorship', { bearer: 'ujk_test_key' });
    expect(answer.status).toBe(403);
  });

  it('lets only the wallet the account is for send its opening, and only its own request', async () => {
    const h = harness();
    const { context, member } = await h.tenant();
    const prepared = await h.prepare(member, context);
    const request = prepared.json.signingRequest;
    const other = await h.join(context);
    expect(codeOf(await h.submit(other, context, request))).toBe('FORBIDDEN');
    expect(codeOf(await h.submit(member, context, { ...request, id: randomUUID() }))).toBe(
      'NOT_FOUND',
    );
    h.clock.now += 300_001;
    expect(codeOf(await h.submit(member, context, request))).toBe('SIGNING_REQUEST_EXPIRED');
    expect(h.chain.sent).toEqual([]);
  });

  it('answers SPONSOR_OFF on a server with no sponsor', async () => {
    const h = harness({ withSponsor: false });
    const { context, member } = await h.tenant();
    expect((await h.status(member, context)).json['sponsorAvailable']).toBe(false);
    expect(reasonOf(await h.prepare(member, context))).toBe('SPONSOR_OFF');
    const submitted = await h.call('POST', '/v1/account-sponsorship/submit', {
      member,
      project: context.projectId,
      body: { signingRequestId: randomUUID(), xdr: 'AAAA' },
    });
    expect(reasonOf(submitted)).toBe('SPONSOR_OFF');
  });
});

describe('settings', () => {
  it('reads the daily total in stroops, with a default', () => {
    expect(loadAccountSponsorSettings({})).toEqual({ globalDailyCap: 300_000_000n });
    expect(loadAccountSponsorSettings({ UJIRA_ACCOUNT_SPONSOR_DAILY_CAP: '' })).toEqual({
      globalDailyCap: 300_000_000n,
    });
    expect(loadAccountSponsorSettings({ UJIRA_ACCOUNT_SPONSOR_DAILY_CAP: '15000000' })).toEqual({
      globalDailyCap: 15_000_000n,
    });
  });

  it('refuses anything but a whole number of stroops in range', () => {
    for (const bad of ['0', '-1', '1.5', 'many', '99999999999999999999']) {
      expect(() => loadAccountSponsorSettings({ UJIRA_ACCOUNT_SPONSOR_DAILY_CAP: bad })).toThrow(
        /UJIRA_ACCOUNT_SPONSOR_DAILY_CAP/,
      );
    }
  });
});
