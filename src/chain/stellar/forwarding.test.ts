// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Forwarding accounts on Stellar: the opening transaction leaves the owner's
// wallet as the only key with weight, the read back flags any other shape,
// payments are read into deposits without guessing, and the one transaction
// a forward may be is a transfer into the mandate contract, refused in every
// other shape before the sponsor pays for it.

import {
  Account,
  Asset,
  Contract,
  FeeBumpTransaction,
  Memo,
  Operation,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { FakeMandateRpc, MANDATE, testSigner } from '../../../test/fake-rpc.js';
import { ChainError, callOptions, type FeeBudget, type SponsoredFee } from '../adapter.js';
import { StellarChainAdapter } from './adapter.js';
import { address, i128 } from './codec.js';
import {
  authorityFromHorizon,
  buildOpenTransaction,
  checkForwardTransaction,
  checkOpenTransaction,
  forwardingFaults,
  incomingFrom,
  paymentsFromHorizon,
  type AccountAuthority,
  type HorizonPayment,
} from './forwarding.js';
import { TESTNET_PASSPHRASE } from './gateway.js';
import type { AccountFacts, StellarNetworkPort, Submitted } from './network.js';
import { invokeTx } from './txbuild.js';

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const ASSET = { code: 'USDC', issuer: ISSUER, contract: USDC_CONTRACT };
const USDC = `USDC:${ISSUER}`;
const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const HASH = 'ab'.repeat(32);

const sponsor = testSigner('fee-sponsor');
const owner = testSigner('owner');
const stranger = testSigner('stranger');
const forwarder = testSigner('forwarder').publicKey;
const exchange = testSigner('exchange').publicKey;

function opened(): Transaction {
  return buildOpenTransaction({
    sponsor: new Account(sponsor.publicKey, '41'),
    forwarder,
    owner: owner.publicKey,
    asset: ASSET,
    passphrase: TESTNET_PASSPHRASE,
  });
}

function goodAuthority(over: Partial<AccountAuthority> = {}): AccountAuthority {
  return {
    signers: [
      { key: forwarder, weight: 0 },
      { key: owner.publicKey, weight: 1 },
    ],
    thresholds: { low: 1, med: 1, high: 1 },
    trustlines: [USDC],
    ...over,
  };
}

describe('the opening transaction', () => {
  it('opens the account, trusts the asset, names the owner and then takes all weight from its own key', () => {
    const tx = opened();
    expect(tx.source).toBe(sponsor.publicKey);
    expect(tx.operations.map((op) => op.type)).toEqual([
      'beginSponsoringFutureReserves',
      'createAccount',
      'changeTrust',
      'setOptions',
      'endSponsoringFutureReserves',
      'setOptions',
    ]);
    const last = tx.operations[5];
    expect(last?.type === 'setOptions' ? last.masterWeight : undefined).toBe(0);
    // A time bound, so a lost send cannot land much later.
    expect(Number(tx.timeBounds?.maxTime)).toBeGreaterThan(0);
  });

  it('refuses an owner who is the sponsor or the new account itself', () => {
    for (const who of [sponsor.publicKey, forwarder]) {
      expect(() =>
        buildOpenTransaction({
          sponsor: new Account(sponsor.publicKey, '41'),
          forwarder,
          owner: who,
          asset: ASSET,
          passphrase: TESTNET_PASSPHRASE,
        }),
      ).toThrow(ChainError);
    }
  });

  it('refuses the same operations with a second signer added, or the key left with weight', () => {
    const base = opened();
    const extra = TransactionBuilder.cloneFrom(base)
      .addOperation(
        Operation.setOptions({
          source: forwarder,
          signer: { ed25519PublicKey: sponsor.publicKey, weight: 1 },
        }),
      )
      .build();
    const want = { sponsor: sponsor.publicKey, forwarder, owner: owner.publicKey, asset: ASSET };
    expect(() => {
      checkOpenTransaction(extra, want);
    }).toThrow(/not the transaction that opens/);
    const kept = new TransactionBuilder(new Account(sponsor.publicKey, '41'), {
      fee: '1000',
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        Operation.beginSponsoringFutureReserves({
          source: sponsor.publicKey,
          sponsoredId: forwarder,
        }),
      )
      .addOperation(
        Operation.createAccount({
          source: sponsor.publicKey,
          destination: forwarder,
          startingBalance: '0',
        }),
      )
      .addOperation(Operation.changeTrust({ source: forwarder, asset: new Asset('USDC', ISSUER) }))
      .addOperation(
        Operation.setOptions({
          source: forwarder,
          signer: { ed25519PublicKey: owner.publicKey, weight: 1 },
          lowThreshold: 1,
          medThreshold: 1,
          highThreshold: 1,
        }),
      )
      .addOperation(Operation.endSponsoringFutureReserves({ source: forwarder }))
      .addOperation(Operation.setOptions({ source: forwarder, masterWeight: 1 }))
      .setTimeout(60)
      .build();
    expect(() => {
      checkOpenTransaction(kept, want);
    }).toThrow(/not the transaction that opens/);
  });
});

describe('judging an account as the chain holds it', () => {
  it('finds nothing wrong with the owner alone at full weight and a trustline', () => {
    expect(forwardingFaults(forwarder, goodAuthority(), owner.publicKey, ASSET)).toEqual([]);
  });

  it('flags the account key with weight, any other signer, a weak owner and no trustline', () => {
    expect(
      forwardingFaults(
        forwarder,
        goodAuthority({
          signers: [
            { key: forwarder, weight: 1 },
            { key: owner.publicKey, weight: 1 },
            { key: sponsor.publicKey, weight: 1 },
          ],
        }),
        owner.publicKey,
        ASSET,
      ),
    ).toEqual(['master_key_active', 'extra_signer']);
    expect(
      forwardingFaults(
        forwarder,
        goodAuthority({ thresholds: { low: 1, med: 1, high: 2 } }),
        owner.publicKey,
        ASSET,
      ),
    ).toEqual(['owner_not_signer']);
    expect(
      forwardingFaults(forwarder, goodAuthority({ trustlines: [] }), owner.publicKey, ASSET),
    ).toEqual(['no_trustline']);
    // Judged against someone else, the same account is not theirs to use.
    expect(forwardingFaults(forwarder, goodAuthority(), stranger.publicKey, ASSET)).toEqual([
      'owner_not_signer',
      'extra_signer',
    ]);
  });

  it('reads Horizon account records and refuses one in another shape', () => {
    const view = authorityFromHorizon({
      account_id: forwarder,
      signers: [
        { key: owner.publicKey, weight: 1, type: 'ed25519_public_key' },
        { key: forwarder, weight: 0, type: 'ed25519_public_key' },
      ],
      thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
      balances: [
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance: '0' },
        { asset_type: 'native', balance: '0.0000000' },
      ],
    });
    expect(view.trustlines).toEqual([USDC]);
    expect(forwardingFaults(forwarder, view, owner.publicKey, ASSET)).toEqual([]);
    expect(() => authorityFromHorizon({ account_id: forwarder })).toThrow(ChainError);
  });
});

function record(over: Partial<HorizonPayment> & { id: string }): HorizonPayment {
  return {
    paging_token: over.id,
    type: 'payment',
    transaction_hash: HASH,
    transaction_successful: true,
    created_at: '2026-12-04T10:00:00Z',
    from: exchange,
    to: forwarder,
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: ISSUER,
    amount: '25.0000000',
    ...over,
  };
}

describe('reading payments into deposits', () => {
  it('keeps payments in, tells the asset mandates hold from any other, and moves the cursor past all', () => {
    const page = incomingFrom(
      [
        record({ id: '100', transaction: { memo_type: 'text', memo: 'acct\u0007 42' } }),
        record({ id: '101', asset_type: 'native', amount: '3.5000000' }),
        // Out of the account: the forward itself.
        record({ id: '102', from: forwarder, to: MANDATE }),
        // The opening transfer of nothing.
        record({
          id: '103',
          type: 'create_account',
          funder: sponsor.publicKey,
          account: forwarder,
          starting_balance: '0.0000000',
        }),
        record({ id: '104', transaction_successful: false }),
        record({ id: '105', type: 'account_merge', into: forwarder }),
        record({
          id: '106',
          type: 'invoke_host_function',
          asset_balance_changes: [
            {
              asset_type: 'credit_alphanum4',
              asset_code: 'USDC',
              asset_issuer: ISSUER,
              type: 'transfer',
              from: MANDATE,
              to: exchange,
              amount: '1.0000000',
            },
            {
              asset_type: 'credit_alphanum4',
              asset_code: 'USDC',
              asset_issuer: ISSUER,
              type: 'transfer',
              from: MANDATE,
              to: forwarder,
              amount: '2.0000000',
            },
          ],
        }),
      ],
      forwarder,
      ASSET,
      '99',
    );
    expect(page.cursor).toBe('106');
    expect(page.skipped).toBe(1);
    expect(
      page.payments.map((p) => [p.id, p.asset, p.forwardable, p.amount, p.from, p.memo]),
    ).toEqual([
      ['100', USDC, true, 250_000_000n, exchange, { type: 'text', value: 'acct 42' }],
      ['101', 'native', false, 35_000_000n, exchange, null],
      ['106-1', USDC, true, 20_000_000n, MANDATE, null],
    ]);
  });

  it('keeps the cursor it was given when the page is empty', () => {
    expect(incomingFrom([], forwarder, ASSET, '77')).toEqual({
      payments: [],
      cursor: '77',
      skipped: 0,
    });
  });

  it('refuses an amount that is not seven decimals, rather than guess', () => {
    expect(() =>
      incomingFrom([record({ id: '1', amount: '1.5' })], forwarder, ASSET, null),
    ).toThrow(ChainError);
    expect(() => paymentsFromHorizon({ records: [] })).toThrow(ChainError);
  });
});

function forwardTx(
  over: {
    contract?: string;
    to?: string;
    amount?: bigint;
    from?: string;
    extra?: boolean;
    memo?: boolean;
  } = {},
): Transaction {
  const from = over.from ?? forwarder;
  let builder = new TransactionBuilder(new Account(from, '7'), {
    fee: '10000',
    networkPassphrase: TESTNET_PASSPHRASE,
  }).addOperation(
    new Contract(over.contract ?? USDC_CONTRACT).call(
      'transfer',
      address(from),
      address(over.to ?? MANDATE),
      i128(over.amount ?? 250_000_000n),
    ),
  );
  if (over.extra === true) {
    builder = builder.addOperation(
      Operation.payment({ destination: exchange, asset: Asset.native(), amount: '1' }),
    );
  }
  if (over.memo === true) builder = builder.addMemo(Memo.text('hi'));
  return builder.setTimeout(300).build();
}

describe('the one shape a forward may take', () => {
  const want = { asset: USDC_CONTRACT, forwarder, mandate: MANDATE, amount: 250_000_000n };

  it('accepts the transfer of this amount from the forwarding account into the mandate', () => {
    expect(() => {
      checkForwardTransaction(forwardTx(), want);
    }).not.toThrow();
  });

  it('refuses any other destination, amount, contract, source, extra operation or memo', () => {
    const wrong = [
      forwardTx({ to: exchange }),
      forwardTx({ to: 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K' }),
      forwardTx({ amount: 250_000_001n }),
      forwardTx({ contract: 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K' }),
      forwardTx({ from: stranger.publicKey }),
      forwardTx({ extra: true }),
      forwardTx({ memo: true }),
    ];
    for (const tx of wrong) {
      expect(() => {
        checkForwardTransaction(tx, want);
      }).toThrow(ChainError);
    }
    // And a forward is never asked to pay an account, whatever the transaction says.
    expect(() => {
      checkForwardTransaction(forwardTx({ to: exchange }), { ...want, mandate: exchange });
    }).toThrow(/only pays a mandate contract/);
  });
});

/** Accounts, payments and sends in memory, with the signers each account has. */
class ForwardingNetwork implements StellarNetworkPort {
  authority = new Map<string, AccountAuthority>();
  records: HorizonPayment[] = [];
  submitted: (Transaction | FeeBumpTransaction)[] = [];
  answers: Partial<Submitted>[] = [];
  refuseNext = false;

  account() {
    return Promise.resolve({ exists: true, xlm: '0', usdc: null });
  }
  accountFacts(): Promise<AccountFacts> {
    return Promise.resolve({ exists: true, trustlines: [USDC], memoRequired: false });
  }
  loadAccount(id: string): Promise<Account> {
    return Promise.resolve(new Account(id, '500'));
  }
  prepare(tx: Transaction): Promise<Transaction> {
    return Promise.resolve(tx);
  }
  submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    if (this.refuseNext) {
      this.refuseNext = false;
      return Promise.reject(new ChainError('TX_FAILED', 'refused', { reason: 'tx_rejected' }));
    }
    this.submitted.push(tx);
    return Promise.resolve({
      hash: Buffer.from(tx.hash()).toString('hex'),
      status: 'SUCCESS',
      feeCharged: 100n,
      ...this.answers.shift(),
    });
  }
  friendbot(): Promise<void> {
    return Promise.resolve();
  }
  latestLedger(): Promise<number> {
    return Promise.resolve(10);
  }
  accountAuthority(id: string): Promise<AccountAuthority | null> {
    return Promise.resolve(this.authority.get(id) ?? null);
  }
  payments(): Promise<readonly HorizonPayment[]> {
    return Promise.resolve(this.records);
  }
}

class Budget implements FeeBudget {
  reserved: SponsoredFee[] = [];
  released: SponsoredFee[] = [];
  settled: bigint[] = [];
  reserve(fee: SponsoredFee): Promise<void> {
    this.reserved.push(fee);
    return Promise.resolve();
  }
  settle(_fee: SponsoredFee, charged: bigint): Promise<void> {
    this.settled.push(charged);
    return Promise.resolve();
  }
  release(fee: SponsoredFee): Promise<void> {
    this.released.push(fee);
    return Promise.resolve();
  }
}

function adapterOn(chain: ForwardingNetwork, withSponsor = true) {
  return new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain,
    factory: FACTORY,
    asset: ASSET,
    ...(withSponsor ? { feeSponsor: sponsor } : {}),
    now: () => NOW_MS,
  });
}

const call = () => callOptions('test-forwarding');

describe('the Stellar adapter for forwarding accounts', () => {
  it('opens an account with a key it does not keep, records it before sending, and sends it once', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    const seen: { address: string; txHash: string }[] = [];
    const done = await adapter.openForwardingAccount(owner.publicKey, call(), {
      beforeSend: (opened) => {
        seen.push(opened);
        expect(chain.submitted).toHaveLength(0);
        return Promise.resolve();
      },
    });
    expect(seen).toEqual([{ address: done.address, txHash: done.txHash }]);
    const [sent] = chain.submitted;
    if (sent === undefined || sent instanceof FeeBumpTransaction) throw new Error('no open sent');
    checkOpenTransaction(sent, {
      sponsor: sponsor.publicKey,
      forwarder: done.address,
      owner: owner.publicKey,
      asset: ASSET,
    });
    // Signed by the sponsor and by the new key, and by nobody else.
    expect(sent.signatures).toHaveLength(2);
  });

  it('sends nothing when the opening cannot be recorded, and needs a sponsor at all', async () => {
    const chain = new ForwardingNetwork();
    await expect(
      adapterOn(chain).openForwardingAccount(owner.publicKey, call(), {
        beforeSend: () => Promise.reject(new Error('db down')),
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE', reason: 'before_send_failed' });
    expect(chain.submitted).toHaveLength(0);
    await expect(
      adapterOn(chain, false).openForwardingAccount(owner.publicKey, call(), {
        beforeSend: () => Promise.resolve(),
      }),
    ).rejects.toMatchObject({ reason: 'no_fee_sponsor' });
  });

  it('reports a missing account, and judges one that is there', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    expect(await adapter.forwardingAccount(forwarder, owner.publicKey, call())).toEqual({
      kind: 'missing',
    });
    chain.authority.set(forwarder, goodAuthority());
    expect(await adapter.forwardingAccount(forwarder, owner.publicKey, call())).toEqual({
      kind: 'present',
      faults: [],
    });
  });

  it('reads incoming payments through the port', async () => {
    const chain = new ForwardingNetwork();
    chain.records = [record({ id: '500' })];
    const page = await adapterOn(chain).incomingPayments(forwarder, null, 50, call());
    expect(page.payments.map((p) => p.id)).toEqual(['500']);
    expect(page.cursor).toBe('500');
  });

  it('prepares the transfer into the mandate, and relays the owner signed copy inside a sponsored fee bump', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    const request = await adapter.prepareForward(
      { forwarder, signer: owner.publicKey, mandate: MANDATE, amount: 250_000_000n },
      call(),
    );
    expect(request.signer).toBe(owner.publicKey);
    expect(request.summary).toContain(MANDATE);
    const tx = TransactionBuilder.fromXdr(request.xdr, TESTNET_PASSPHRASE) as Transaction;
    owner.sign(tx);
    const budget = new Budget();
    const hashes: string[] = [];
    const sent = await adapter.submitForward(tx.toXdr(), request, call(), budget, {
      beforeSend: (hash) => {
        hashes.push(hash);
        return Promise.resolve();
      },
    });
    const [bump] = chain.submitted;
    expect(bump).toBeInstanceOf(FeeBumpTransaction);
    expect(bump instanceof FeeBumpTransaction ? bump.feeSource : '').toBe(sponsor.publicKey);
    expect(hashes).toEqual([sent.txHash]);
    expect(budget.reserved).toHaveLength(1);
    expect(budget.settled).toEqual([100n]);
  });

  it('refuses a forward signed by anyone but the owner, or changed after it was prepared', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    const request = await adapter.prepareForward(
      { forwarder, signer: owner.publicKey, mandate: MANDATE, amount: 250_000_000n },
      call(),
    );
    const byStranger = TransactionBuilder.fromXdr(request.xdr, TESTNET_PASSPHRASE) as Transaction;
    stranger.sign(byStranger);
    await expect(
      adapter.submitForward(byStranger.toXdr(), request, call(), new Budget()),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    // The same owner signing a transfer to their own wallet instead.
    const elsewhere = invokeTx(
      new Account(forwarder, '500'),
      USDC_CONTRACT,
      'transfer',
      [address(forwarder), address(owner.publicKey), i128(250_000_000n)],
      TESTNET_PASSPHRASE,
    );
    owner.sign(elsewhere);
    await expect(
      adapter.submitForward(elsewhere.toXdr(), request, call(), new Budget()),
    ).rejects.toMatchObject({ code: 'SIGNING_REQUEST_MISMATCH' });
    // A stored request that names an account as the mandate is refused too.
    await expect(
      adapter.submitForward(
        elsewhere.toXdr(),
        { ...request, mandate: owner.publicKey },
        call(),
        new Budget(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });
    expect(chain.submitted).toHaveLength(0);
  });

  it('releases the fee when the network refused the forward, and sends nothing it could not record', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    const request = await adapter.prepareForward(
      { forwarder, signer: owner.publicKey, mandate: MANDATE, amount: 250_000_000n },
      call(),
    );
    const tx = TransactionBuilder.fromXdr(request.xdr, TESTNET_PASSPHRASE) as Transaction;
    owner.sign(tx);
    const refused = new Budget();
    chain.refuseNext = true;
    await expect(adapter.submitForward(tx.toXdr(), request, call(), refused)).rejects.toMatchObject(
      {
        code: 'TX_FAILED',
      },
    );
    expect(refused.released).toHaveLength(1);
    const unrecorded = new Budget();
    await expect(
      adapter.submitForward(tx.toXdr(), request, call(), unrecorded, {
        beforeSend: () => Promise.reject(new Error('db down')),
      }),
    ).rejects.toMatchObject({ reason: 'before_send_failed' });
    expect(unrecorded.released).toHaveLength(1);
    expect(chain.submitted).toHaveLength(0);
  });

  it('reports a forward that failed on chain with its hash', async () => {
    const chain = new ForwardingNetwork();
    const adapter = adapterOn(chain);
    const request = await adapter.prepareForward(
      { forwarder, signer: owner.publicKey, mandate: MANDATE, amount: 250_000_000n },
      call(),
    );
    const tx = TransactionBuilder.fromXdr(request.xdr, TESTNET_PASSPHRASE) as Transaction;
    owner.sign(tx);
    chain.answers.push({ status: 'FAILED' });
    const error = await adapter
      .submitForward(tx.toXdr(), request, call(), new Budget())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainError);
    expect((error as ChainError).txHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the auth entry a simulation adds only when it authorizes this transfer and nothing else', () => {
    const tx = forwardTx();
    const op = tx.operations[0];
    if (op?.type !== 'invokeHostFunction') throw new Error('not a call');
    const fn = op.func;
    if (fn.type !== 'hostFunctionTypeInvokeContract') throw new Error('not a contract call');
    const root = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        fn.invokeContract,
      ),
      subInvocations: [],
    });
    const good = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: root,
    });
    const withAuth = (entry: xdr.SorobanAuthorizationEntry) =>
      new TransactionBuilder(new Account(forwarder, '7'), {
        fee: '10000',
        networkPassphrase: TESTNET_PASSPHRASE,
      })
        .addOperation(Operation.invokeHostFunction({ func: op.func, auth: [entry] }))
        .setTimeout(300)
        .build();
    const want = { asset: USDC_CONTRACT, forwarder, mandate: MANDATE, amount: 250_000_000n };
    expect(() => {
      checkForwardTransaction(withAuth(good), want);
    }).not.toThrow();
    const nested = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: root.function,
        subInvocations: [root],
      }),
    });
    expect(() => {
      checkForwardTransaction(withAuth(nested), want);
    }).toThrow(/authorizes more/);
  });
});
