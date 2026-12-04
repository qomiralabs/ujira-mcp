// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Forwarding accounts end to end, minus the database and the network: the
// sweep opens an account and reads payments into deposits, and the service
// forwards a deposit into its mandate, against a store in memory that keeps
// the same rules as the forwarding tables and a chain that records what it
// was asked to send.
//
// What must hold: a deposit is forwarded once however often it is read or
// submitted; a payment in another asset or below the minimum is held and
// never sent; and nothing is ever sent anywhere but the project's own
// mandate, by the owner's signature.

import { describe, expect, it } from 'vitest';

import { ChainError, type IncomingPayment } from '../src/chain/adapter.js';
import { ForwardingServiceError, type ForwardingCaller } from '../src/payouts/forwarding.js';
import { depositOf, LANDING_WINDOW_MS, OPEN_ATTEMPTS } from '../src/worker/forwarding-sweep.js';
import {
  A,
  B,
  EXCHANGE,
  FORWARDER,
  hash,
  MANDATE,
  MINIMUM,
  NETWORK,
  OTHER_MANDATE,
  OWNER,
  START,
  UNIT,
  USDC,
  world,
} from './forwarding-fakes.js';

let paymentIds = 100;
function payment(over: Partial<IncomingPayment> = {}): IncomingPayment {
  paymentIds += 1;
  return {
    id: String(paymentIds),
    txHash: hash(paymentIds),
    from: EXCHANGE,
    asset: USDC,
    forwardable: true,
    amount: 25n * UNIT,
    memo: { type: 'text', value: 'withdrawal 7' },
    at: new Date(START),
    ...over,
  };
}

async function openFor(w: ReturnType<typeof world>) {
  const mandateId = w.tables.addMandate(A, MANDATE);
  await w.service.open(w.a, mandateId);
  await w.run();
  return mandateId;
}

const sign = (xdr: string) => `signed:${xdr}`;

describe('opening a forwarding account', () => {
  it('opens one account per project, owned by the wallet the mandate names, and shows it once checked', async () => {
    const w = world();
    const mandateId = w.tables.addMandate(A, MANDATE);
    const asked = await w.service.open(w.a, mandateId);
    expect(asked).toMatchObject({ status: 'opening', address: null, owner: OWNER });
    expect(await w.service.open({ ...w.a, wallet: EXCHANGE }, mandateId)).toMatchObject({
      id: asked.id,
      owner: OWNER,
    });
    await w.run();
    expect(w.chain.opened).toEqual([OWNER]);
    expect(await w.service.account(w.a)).toMatchObject({ status: 'active', address: FORWARDER });
  });

  it('never offers an account the chain shows another key can sign for, and says so', async () => {
    const w = world();
    w.chain.faults = { kind: 'present', faults: ['extra_signer'] };
    await openFor(w);
    expect(await w.service.account(w.a)).toMatchObject({ status: 'failed', address: null });
    expect(w.logs.some((l) => l.includes('event=forwarding_account_faulty'))).toBe(true);
  });

  it('gives up after a bounded number of tries, to the dead letter line', async () => {
    const w = world();
    const mandateId = w.tables.addMandate(A, MANDATE);
    await w.service.open(w.a, mandateId);
    const account = [...w.tables.accounts.values()][0];
    if (account === undefined) throw new Error('no account');
    w.tables.accounts.set(account.id, { ...account, openAttempts: OPEN_ATTEMPTS });
    await w.run();
    expect(w.chain.opened).toEqual([]);
    expect(await w.service.account(w.a)).toMatchObject({ status: 'failed' });
    expect(w.logs.some((l) => l.includes('event=forwarding_dead_letter'))).toBe(true);
  });

  it('refuses a mandate of another project as not found, and an API key outright', async () => {
    const w = world();
    const theirs = w.tables.addMandate(B, OTHER_MANDATE);
    await expect(w.service.open(w.a, theirs)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(w.service.open({ ...A, wallet: null }, theirs)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});

describe('deposits and forwards', () => {
  it('forwards a deposit once into its own mandate, signed by the owner', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment());
    await w.run();
    const [deposit] = (await w.service.deposits(w.a, { limit: 10 })).items;
    if (deposit === undefined) throw new Error('no deposit');
    expect(deposit).toMatchObject({
      status: 'ready',
      amount: { amount: '250000000', asset: 'USDC' },
    });
    const request = await w.service.prepare(w.a, deposit.id, 'req-1');
    expect(request).toMatchObject({ signer: OWNER, action: 'forward' });
    const sent = await w.service.submit(w.a, deposit.id, sign(request.xdr), 'req-2');
    expect(w.chain.sent).toEqual([
      {
        forwarder: FORWARDER,
        mandate: MANDATE,
        amount: 25n * UNIT,
        signer: OWNER,
        txHash: sent.txHash,
      },
    ]);
    // Submitted again, as a retry would: refused, and nothing more is sent.
    await expect(
      w.service.submit(w.a, deposit.id, sign(request.xdr), 'req-3'),
    ).rejects.toMatchObject({ code: 'DEPOSIT_NOT_READY' });
    await expect(w.service.prepare(w.a, deposit.id, 'req-4')).rejects.toBeInstanceOf(
      ForwardingServiceError,
    );
    expect(w.chain.sent).toHaveLength(1);
    expect((await w.service.deposits(w.a, { limit: 10 })).items[0]).toMatchObject({
      status: 'forwarded',
      forwardTxHash: sent.txHash,
    });
  });

  it('records a payment read again, by a reset cursor or a second worker, once', async () => {
    const w = world();
    await openFor(w);
    const once = payment();
    w.chain.payments.push(once);
    await w.run();
    // The same payment read again from the start.
    const account = [...w.tables.accounts.values()][0];
    if (account === undefined) throw new Error('no account');
    w.tables.accounts.set(account.id, { ...account, paymentsCursor: null });
    await w.run();
    await w.run();
    expect((await w.service.deposits(w.a, { limit: 10 })).items).toHaveLength(1);
  });

  it('holds a payment in another asset, and never prepares or sends it', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment({ asset: 'native', forwardable: false, amount: 50n * UNIT }));
    await w.run();
    const [held] = (await w.service.deposits(w.a, { limit: 10 })).items;
    expect(held).toMatchObject({
      status: 'held',
      holdReason: 'wrong_asset',
      amount: { asset: 'XLM' },
    });
    await expect(w.service.prepare(w.a, held?.id ?? '', 'r')).rejects.toMatchObject({
      code: 'DEPOSIT_NOT_READY',
    });
    expect(w.chain.sent).toEqual([]);
  });

  it('holds a payment below the minimum, so dust cannot spend the sponsor', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment({ amount: MINIMUM - 1n }), payment({ amount: MINIMUM }));
    await w.run();
    const items = (await w.service.deposits(w.a, { limit: 10 })).items;
    expect(items.map((d) => [d.amount.amount, d.status, d.holdReason])).toEqual([
      [MINIMUM.toString(), 'ready', null],
      [(MINIMUM - 1n).toString(), 'held', 'below_minimum'],
    ]);
  });

  it('turns every payment into a deposit by the same rule', () => {
    const unit = { scale: 7, minimum: MINIMUM };
    expect(depositOf('a', NETWORK, payment(), unit)).toMatchObject({
      status: 'ready',
      holdReason: null,
    });
    expect(
      depositOf('a', NETWORK, payment({ forwardable: false, amount: 1n }), unit),
    ).toMatchObject({ status: 'held', holdReason: 'wrong_asset' });
  });

  it('frees a deposit whose forward the network refused before applying it, and ends one that failed on chain', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment(), payment());
    await w.run();
    const [second, first] = (await w.service.deposits(w.a, { limit: 10 })).items;
    if (first === undefined || second === undefined) throw new Error('no deposits');
    w.chain.failSend = new ChainError('TX_FAILED', 'refused', { reason: 'tx_rejected' });
    const r1 = await w.service.prepare(w.a, first.id, 'r1');
    await expect(w.service.submit(w.a, first.id, sign(r1.xdr), 'r2')).rejects.toBeInstanceOf(
      ChainError,
    );
    expect((await w.tables.store().deposit(A, first.id))?.status).toBe('ready');
    w.chain.failSend = new ChainError('TX_FAILED', 'failed on chain', { txHash: hash(1) });
    const r2 = await w.service.prepare(w.a, second.id, 'r3');
    await expect(w.service.submit(w.a, second.id, sign(r2.xdr), 'r4')).rejects.toBeInstanceOf(
      ChainError,
    );
    expect((await w.tables.store().deposit(A, second.id))?.status).toBe('failed');
    expect(w.chain.sent).toEqual([]);
  });

  it('settles a forward whose answer was lost from the chain, and frees one shown never to have landed', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment(), payment());
    await w.run();
    const [late, lost] = (await w.service.deposits(w.a, { limit: 10 })).items;
    if (late === undefined || lost === undefined) throw new Error('no deposits');
    // The send went out but its answer never came back.
    w.chain.failSend = new ChainError('TIMEOUT', 'no answer');
    const r1 = await w.service.prepare(w.a, lost.id, 'r1');
    await expect(w.service.submit(w.a, lost.id, sign(r1.xdr), 'r2')).rejects.toBeInstanceOf(
      ChainError,
    );
    const r2 = await w.service.prepare(w.a, late.id, 'r3');
    await expect(w.service.submit(w.a, late.id, sign(r2.xdr), 'r4')).rejects.toBeInstanceOf(
      ChainError,
    );
    expect((await w.tables.store().deposit(A, lost.id))?.status).toBe('submitted');
    // One of the two did land after all.
    const landed = (await w.tables.store().deposit(A, late.id))?.forwardTxHash ?? '';
    w.chain.results.set(landed, 'SUCCESS');
    await w.run();
    expect((await w.tables.store().deposit(A, late.id))?.status).toBe('forwarded');
    // The other is not freed while it could still land, and is once it cannot.
    expect((await w.tables.store().deposit(A, lost.id))?.status).toBe('submitted');
    w.tables.clock += LANDING_WINDOW_MS + 1;
    await w.run();
    expect((await w.tables.store().deposit(A, lost.id))?.status).toBe('ready');
  });

  it('cannot read, prepare or submit a deposit of another tenant', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment());
    await w.run();
    const [deposit] = (await w.service.deposits(w.a, { limit: 10 })).items;
    if (deposit === undefined) throw new Error('no deposit');
    const b: ForwardingCaller = { ...B, wallet: OWNER };
    expect((await w.service.deposits(b, { limit: 10 })).items).toEqual([]);
    expect(await w.service.account(b)).toBeNull();
    await expect(w.service.prepare(b, deposit.id, 'r')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(w.service.submit(b, deposit.id, 'x', 'r')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(w.chain.sent).toEqual([]);
  });

  it('sends nothing anywhere but the project mandate, whatever the caller does', async () => {
    const w = world();
    await openFor(w);
    w.chain.payments.push(payment(), payment({ asset: 'native', forwardable: false }));
    await w.run();
    for (const d of (await w.service.deposits(w.a, { limit: 10 })).items) {
      try {
        const r = await w.service.prepare(w.a, d.id, 'r');
        await w.service.submit(w.a, d.id, sign(r.xdr), 'r');
      } catch (error) {
        if (!(error instanceof ForwardingServiceError)) throw error;
      }
    }
    expect(w.chain.sent.map((s) => [s.forwarder, s.mandate, s.signer])).toEqual([
      [FORWARDER, MANDATE, OWNER],
    ]);
    expect(w.logs.join('\n')).not.toContain('withdrawal 7');
    expect(w.logs.join('\n')).not.toContain(EXCHANGE);
  });
});
