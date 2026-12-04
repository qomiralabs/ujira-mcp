// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Opening a principal's account with sponsored reserves, on a network in
// memory that keeps sequence numbers the way Stellar does.

import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
  type Transaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { testSigner } from '../../../test/fake-rpc.js';
import {
  ChainError,
  callOptions,
  type AccountOpeningRequest,
  type FeeBudget,
  type SponsoredFee,
} from '../adapter.js';
import { accountTurns, type AccountTurns } from '../turns.js';
import {
  OPENING_MAX_FEE_STROOPS,
  OPENING_RESERVE_STROOPS,
  openingProblem,
} from './account-opening.js';
import { StellarChainAdapter } from './adapter.js';
import { TESTNET_PASSPHRASE, type SorobanGateway } from './gateway.js';
import {
  TxRejectedError,
  type AccountFacts,
  type StellarNetworkPort,
  type Submitted,
} from './network.js';

const NOW_MS = 1_800_000_000_000;
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const ASSET = {
  code: 'USDC',
  issuer: ISSUER,
  contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
};
const sponsor = testSigner('fee-sponsor');
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const OWNER = owner.publicKey();

const never = <T>() => new Promise<T>(() => undefined);

/** Accounts with sequence numbers; a send on a used sequence is refused before it applies. */
class SequencedNetwork implements StellarNetworkPort {
  sequences = new Map<string, bigint>([[sponsor.publicKey, 100n]]);
  facts = new Map<string, AccountFacts>();
  submitted: Transaction[] = [];
  answer: Partial<Submitted> = {};
  refusal: ChainError | undefined;
  loads = 0;

  account() {
    return Promise.resolve({ exists: true, xlm: '100', usdc: null });
  }
  accountFacts(address: string): Promise<AccountFacts> {
    return Promise.resolve(
      this.facts.get(address) ?? { exists: false, trustlines: [], memoRequired: false },
    );
  }
  loadAccount(address: string): Promise<Account> {
    this.loads += 1;
    const seq = this.sequences.get(address);
    if (seq === undefined) return Promise.reject(new ChainError('INVALID_ADDRESS', 'no account'));
    return Promise.resolve(new Account(address, seq.toString()));
  }
  prepare(tx: Transaction): Promise<Transaction> {
    return Promise.resolve(tx);
  }
  submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    if (tx instanceof FeeBumpTransaction) throw new Error('an opening is never fee bumped');
    if (this.refusal !== undefined) return Promise.reject(this.refusal);
    const seq = this.sequences.get(tx.source) ?? 0n;
    if (BigInt(tx.sequence) !== seq + 1n) return Promise.reject(new TxRejectedError('txBadSeq'));
    this.sequences.set(tx.source, seq + 1n);
    this.submitted.push(tx);
    return Promise.resolve({
      hash: Buffer.from(tx.hash()).toString('hex'),
      status: 'SUCCESS',
      feeCharged: 400n,
      ...this.answer,
    });
  }
  friendbot(): Promise<void> {
    return Promise.resolve();
  }
  latestLedger(): Promise<number> {
    return Promise.resolve(1);
  }
}

const gateway: SorobanGateway = {
  read: () => never<never>(),
  simulate: () => never<never>(),
  invoke: () => never<never>(),
  transaction: () => never<never>(),
};

class RecordingBudget implements FeeBudget {
  events: string[] = [];
  fees: SponsoredFee[] = [];
  refuseWith: Error | undefined;
  reserve(fee: SponsoredFee): Promise<void> {
    this.events.push('reserve');
    this.fees.push(fee);
    return this.refuseWith === undefined ? Promise.resolve() : Promise.reject(this.refuseWith);
  }
  settle(_fee: SponsoredFee, charged: bigint): Promise<void> {
    this.events.push(`settle ${charged.toString()}`);
    return Promise.resolve();
  }
  release(): Promise<void> {
    this.events.push('release');
    return Promise.resolve();
  }
}

/** Turns that remember which account each send ran on. */
function recordingTurns(): AccountTurns & { accounts: string[] } {
  const inner = accountTurns();
  const accounts: string[] = [];
  return {
    accounts,
    run: (account, work, signal) => {
      accounts.push(account);
      return inner.run(account, work, signal);
    },
  };
}

function world(withSponsor = true) {
  const chain = new SequencedNetwork();
  const turns = recordingTurns();
  const adapter = new StellarChainAdapter({
    gateway,
    chain,
    factory: 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7',
    asset: ASSET,
    ...(withSponsor ? { feeSponsor: sponsor, sponsorTurns: turns } : {}),
    now: () => NOW_MS,
  });
  return { chain, turns, adapter, budget: new RecordingBudget() };
}

const o = () => callOptions('test');

async function prepared(w: ReturnType<typeof world>): Promise<AccountOpeningRequest> {
  const got = await w.adapter.prepareAccountOpening(OWNER, o());
  if (got.kind !== 'request') throw new Error('expected a request');
  return got.request;
}

function signedByOwner(xdr: string): string {
  const tx = TransactionBuilder.fromXdr(xdr, TESTNET_PASSPHRASE) as Transaction;
  tx.sign(owner);
  return tx.toXdr();
}

async function refusal(work: () => Promise<unknown>): Promise<ChainError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof ChainError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('preparing an opening', () => {
  it('has the sponsor create the account empty and the owner add only its trustline', async () => {
    const w = world();
    const req = await prepared(w);
    const tx = TransactionBuilder.fromXdr(req.xdr, TESTNET_PASSPHRASE) as Transaction;
    expect(tx.source).toBe(sponsor.publicKey);
    expect(tx.sequence).toBe('101');
    expect(tx.operations.map((op) => [op.type, op.source])).toEqual([
      ['beginSponsoringFutureReserves', sponsor.publicKey],
      ['createAccount', sponsor.publicKey],
      ['changeTrust', OWNER],
      ['endSponsoringFutureReserves', OWNER],
    ]);
    expect(openingProblem(tx, OWNER, sponsor.publicKey, ASSET)).toBeNull();
    expect(req).toMatchObject({
      network: 'stellar:testnet',
      signer: OWNER,
      sponsor: sponsor.publicKey,
      reserve: 15_000_000n,
      maxFee: OPENING_MAX_FEE_STROOPS,
      txHash: Buffer.from(tx.hash()).toString('hex'),
      expiresAt: new Date(NOW_MS + 300_000).toISOString(),
    });
    expect(Number(tx.timeBounds?.maxTime)).toBe(NOW_MS / 1000 + 300);
    expect(req.summary).toContain('1.5 XLM');
    expect(OPENING_RESERVE_STROOPS).toBe(15_000_000n);
    // The sponsor's account was read on its own turn.
    expect(w.turns.accounts).toEqual([sponsor.publicKey]);
  });

  it('answers exists, and builds nothing, for a wallet that already has an account', async () => {
    const w = world();
    w.chain.facts.set(OWNER, { exists: true, trustlines: [], memoRequired: false });
    expect(await w.adapter.prepareAccountOpening(OWNER, o())).toEqual({ kind: 'exists' });
    expect(w.chain.loads).toBe(0);
    expect(await w.adapter.accountExists(OWNER, o())).toBe(true);
  });

  it('is unavailable without a sponsor, and refuses the sponsor itself', async () => {
    const off = world(false);
    expect(off.adapter.sponsorsAccounts).toBe(false);
    expect((await refusal(() => off.adapter.prepareAccountOpening(OWNER, o()))).reason).toBe(
      'no_sponsor',
    );
    const on = world();
    expect(on.adapter.sponsorsAccounts).toBe(true);
    expect(
      (await refusal(() => on.adapter.prepareAccountOpening(sponsor.publicKey, o()))).code,
    ).toBe('INVALID_ADDRESS');
    expect((await refusal(() => on.adapter.prepareAccountOpening('nope', o()))).code).toBe(
      'INVALID_ADDRESS',
    );
  });
});

describe('submitting an opening', () => {
  it('is signed by the owner and then the sponsor, sent once, and charged to the budget', async () => {
    const w = world();
    const req = await prepared(w);
    const { txHash } = await w.adapter.submitAccountOpening(
      signedByOwner(req.xdr),
      req,
      o(),
      w.budget,
    );
    expect(txHash).toBe(req.txHash);
    expect(w.chain.submitted).toHaveLength(1);
    const sent = w.chain.submitted[0];
    const hash = sent?.hash() ?? Buffer.alloc(0);
    const signers = [owner.publicKey(), sponsor.publicKey].filter((k) =>
      sent?.signatures.some((s) => Keypair.fromPublicKey(k).verify(hash, s.signature)),
    );
    expect(signers).toEqual([owner.publicKey(), sponsor.publicKey]);
    expect(w.budget.events).toEqual(['reserve', 'settle 400']);
    expect(w.budget.fees).toEqual([{ innerTxHash: req.txHash, maxFee: req.maxFee }]);
    expect(w.turns.accounts).toEqual([sponsor.publicKey, sponsor.publicKey]);
  });

  it('never moves the owner funds: an envelope with any other operation gets no sponsor signature', async () => {
    const w = world();
    const req = await prepared(w);
    // The stored envelope itself is changed to also pay out of the new
    // account, and the owner signs that: it still never leaves.
    const tampered = new TransactionBuilder(new Account(sponsor.publicKey, '100'), {
      fee: '10000',
      networkPassphrase: TESTNET_PASSPHRASE,
      timebounds: { minTime: 0, maxTime: NOW_MS / 1000 + 300 },
    })
      .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: OWNER }))
      .addOperation(Operation.createAccount({ destination: OWNER, startingBalance: '0' }))
      .addOperation(Operation.changeTrust({ asset: new Asset('USDC', ISSUER), source: OWNER }))
      .addOperation(
        Operation.payment({
          destination: sponsor.publicKey,
          asset: new Asset('USDC', ISSUER),
          amount: '5',
          source: OWNER,
        }),
      )
      .addOperation(Operation.endSponsoringFutureReserves({ source: OWNER }))
      .build();
    const error = await refusal(() =>
      w.adapter.submitAccountOpening(
        signedByOwner(tampered.toXdr()),
        { ...req, xdr: tampered.toXdr() },
        o(),
        w.budget,
      ),
    );
    expect(error.code).toBe('SIGNING_REQUEST_MISMATCH');
    expect(error.reason).toBe('not_an_opening');
    expect(w.chain.submitted).toEqual([]);
    expect(w.budget.events).toEqual([]);
  });

  it('names what is wrong with an envelope that is not an opening', () => {
    const build = (ops: ReturnType<typeof Operation.createAccount>[], memo?: Memo) => {
      const b = new TransactionBuilder(new Account(sponsor.publicKey, '1'), {
        fee: '10000',
        networkPassphrase: TESTNET_PASSPHRASE,
        timebounds: { minTime: 0, maxTime: 0 },
      });
      for (const op of ops) b.addOperation(op);
      if (memo !== undefined) b.addMemo(memo);
      return b.build();
    };
    const begin = Operation.beginSponsoringFutureReserves({
      sponsoredId: OWNER,
      source: sponsor.publicKey,
    });
    const create = Operation.createAccount({
      destination: OWNER,
      startingBalance: '0',
      source: sponsor.publicKey,
    });
    const trust = Operation.changeTrust({ asset: new Asset('USDC', ISSUER), source: OWNER });
    const end = Operation.endSponsoringFutureReserves({ source: OWNER });
    const check = (tx: Transaction, who = sponsor.publicKey) =>
      openingProblem(tx, OWNER, who, ASSET);
    expect(check(build([begin, create, trust, end]))).toBeNull();
    expect(check(build([begin, create, trust, end]), OWNER)).toMatch(/source/);
    expect(check(build([begin, create, trust, end], Memo.text('x')))).toMatch(/memo/);
    expect(check(build([begin, create, trust]))).toMatch(/four/);
    expect(check(build([create, begin, trust, end]))).toMatch(/begin/);
    const funded = Operation.createAccount({
      destination: OWNER,
      startingBalance: '1',
      source: sponsor.publicKey,
    });
    expect(check(build([begin, funded, trust, end]))).toMatch(/empty/);
    const other = Operation.changeTrust({ asset: new Asset('EURC', ISSUER), source: OWNER });
    expect(check(build([begin, create, other, end]))).toMatch(/trustline/);
    const endBySponsor = Operation.endSponsoringFutureReserves({ source: sponsor.publicKey });
    expect(check(build([begin, create, trust, endBySponsor]))).toMatch(/end/);
    const rich = new TransactionBuilder(new Account(sponsor.publicKey, '1'), {
      fee: '1000000',
      networkPassphrase: TESTNET_PASSPHRASE,
      timebounds: { minTime: 0, maxTime: 0 },
    })
      .addOperation(begin)
      .addOperation(create)
      .addOperation(trust)
      .addOperation(end)
      .build();
    expect(check(rich)).toMatch(/fee/);
  });

  it('refuses an envelope the owner did not sign, or one that differs from the request', async () => {
    const w = world();
    const req = await prepared(w);
    expect(
      (await refusal(() => w.adapter.submitAccountOpening(req.xdr, req, o(), w.budget))).code,
    ).toBe('SIGNATURE_INVALID');
    const changed = TransactionBuilder.fromXdr(req.xdr, TESTNET_PASSPHRASE) as Transaction;
    const later = TransactionBuilder.cloneFrom(changed, {
      fee: '1000',
      timebounds: { minTime: 0, maxTime: NOW_MS / 1000 + 200 },
    }).build();
    expect(
      (
        await refusal(() =>
          w.adapter.submitAccountOpening(signedByOwner(later.toXdr()), req, o(), w.budget),
        )
      ).code,
    ).toBe('SIGNING_REQUEST_MISMATCH');
    expect(
      (await refusal(() => w.adapter.submitAccountOpening('not xdr', req, o(), w.budget))).reason,
    ).toBe('invalid_xdr');
    expect(w.chain.submitted).toEqual([]);
    expect(w.budget.events).toEqual([]);
  });

  it('refuses a request for another network, or past its time', async () => {
    const w = world();
    const req = await prepared(w);
    const signed = signedByOwner(req.xdr);
    for (const expected of [
      { ...req, network: 'stellar:pubnet' as const },
      { ...req, expiresAt: new Date(NOW_MS).toISOString() },
    ]) {
      expect(
        (await refusal(() => w.adapter.submitAccountOpening(signed, expected, o(), w.budget))).code,
      ).toBe('SIGNING_REQUEST_MISMATCH');
    }
    const late = { signal: AbortSignal.abort(), correlationId: 'late' };
    expect(
      (await refusal(() => w.adapter.submitAccountOpening(signed, req, late, w.budget))).code,
    ).toBe('TIMEOUT');
    expect(w.budget.events).toEqual([]);
  });

  it('sends nothing, and gives the budget back, when the sponsor sent something else since', async () => {
    const w = world();
    const req = await prepared(w);
    w.chain.sequences.set(sponsor.publicKey, 101n);
    const error = await refusal(() =>
      w.adapter.submitAccountOpening(signedByOwner(req.xdr), req, o(), w.budget),
    );
    expect(error.code).toBe('SIGNING_REQUEST_MISMATCH');
    expect(error.reason).toBe('sponsor_sequence_moved');
    expect(w.chain.submitted).toEqual([]);
    expect(w.budget.events).toEqual(['reserve', 'release']);
  });

  it('gives the budget back when the network refuses it before applying it', async () => {
    const w = world();
    const req = await prepared(w);
    w.chain.refusal = new TxRejectedError('txInsufficientBalance');
    expect(
      (
        await refusal(() =>
          w.adapter.submitAccountOpening(signedByOwner(req.xdr), req, o(), w.budget),
        )
      ).reason,
    ).toBe('tx_rejected');
    expect(w.budget.events).toEqual(['reserve', 'release']);
  });

  it('keeps the reservation when the answer is lost, since it may still land', async () => {
    const w = world();
    const req = await prepared(w);
    w.chain.refusal = new ChainError('TIMEOUT', 'lost', { reason: 'submission_unknown' });
    expect(
      (
        await refusal(() =>
          w.adapter.submitAccountOpening(signedByOwner(req.xdr), req, o(), w.budget),
        )
      ).code,
    ).toBe('TIMEOUT');
    expect(w.budget.events).toEqual(['reserve']);
  });

  it('settles what was charged and answers TX_FAILED when it fails on chain', async () => {
    const w = world();
    const req = await prepared(w);
    w.chain.answer = { status: 'FAILED', feeCharged: 300n };
    const error = await refusal(() =>
      w.adapter.submitAccountOpening(signedByOwner(req.xdr), req, o(), w.budget),
    );
    expect(error.code).toBe('TX_FAILED');
    expect(error.txHash).toBe(req.txHash);
    expect(w.budget.events).toEqual(['reserve', 'settle 300']);
  });

  it('sends nothing when the budget refuses', async () => {
    const w = world();
    const req = await prepared(w);
    w.budget.refuseWith = new Error('capped');
    await expect(
      w.adapter.submitAccountOpening(signedByOwner(req.xdr), req, o(), w.budget),
    ).rejects.toThrow('capped');
    expect(w.chain.submitted).toEqual([]);
  });
});
