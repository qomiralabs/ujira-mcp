// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Cancelling a lapsed payout through the Stellar adapter, against the fake
// mandate, which follows the contract's rule: the principal and the payout's
// own agent may cancel an open payout at any time, anyone else only once it
// has lapsed. The executor is anyone else here.

import { describe, expect, it } from 'vitest';

import {
  FakeMandateRpc,
  MANDATE,
  UNIT,
  agent,
  approver,
  executor,
  testSigner,
} from '../../../test/fake-rpc.js';
import { FakeNetwork } from '../../../test/fake-network.js';
import { defaultRecipientRef, payoutIdFor, taskRefFor } from '../../ids.js';
import { ChainError, callOptions, type PayoutIntent } from '../adapter.js';
import { StellarChainAdapter } from './adapter.js';
import { TESTNET_FACTORY, TESTNET_USDC_CONTRACT, TESTNET_USDC_ISSUER } from './testnet.js';

const alice = testSigner('alice').publicKey;
const DAY = 86_400n;

function world() {
  const rpc = new FakeMandateRpc();
  rpc.allowRecipient(defaultRecipientRef(alice), alice);
  // The adapter's clock and the mandate's start together and move together,
  // unless a test moves one alone.
  const clock = { seconds: rpc.now };
  const adapter = new StellarChainAdapter({
    gateway: rpc,
    chain: new FakeNetwork(),
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
    now: () => Number(clock.seconds) * 1000,
  });
  const later = (seconds: bigint) => {
    clock.seconds += seconds;
    rpc.now += seconds;
  };
  return { rpc, adapter, clock, later };
}

function intent(task: string, amount: bigint, deadline = 1_800_000_300n): PayoutIntent {
  return {
    mandate: MANDATE,
    payoutId: payoutIdFor(MANDATE, task),
    taskRef: taskRefFor(task),
    recipientRef: defaultRecipientRef(alice),
    legs: [{ destination: alice, amount }],
    fee: 0n,
    deadline,
  };
}

const o = () => callOptions('test');

async function refusal(work: () => Promise<unknown>): Promise<ChainError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof ChainError) return error;
    throw error;
  }
  throw new Error('expected a ChainError');
}

describe('cancelLapsedPayout', () => {
  it('sends nothing for a payout inside its time to live, and says when it lapses', async () => {
    const { rpc, adapter } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'not_lapsed',
      expiresAt: rpc.now + DAY,
    });
    expect(rpc.calls).not.toContain('invoke:cancel');
    expect(rpc.pending).toBe(30n * UNIT);
  });

  it('cancels a lapsed pending payout with the executor, releasing what it held', async () => {
    const { rpc, adapter, later } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    later(DAY);
    const result = await adapter.cancelLapsedPayout(MANDATE, id, executor, o());
    expect(result.kind).toBe('cancelled');
    expect(result.kind === 'cancelled' ? result.txHash : undefined).toMatch(/^[0-9a-f]{64}$/);
    expect(rpc.cancelledBy).toEqual([executor.publicKey]);
    expect(rpc.pending).toBe(0n);
    expect(await adapter.payoutState(MANDATE, id, o())).toEqual({ kind: 'cancelled' });
    // Asked again, as a retry would, it finds the cancel and sends nothing.
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'cancelled',
    });
    expect(rpc.calls.filter((call) => call === 'invoke:cancel')).toHaveLength(1);
  });

  it('cancels a lapsed approved payout, which can no longer execute', async () => {
    const { rpc, adapter, later } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    await adapter.mandate(MANDATE).approve(approver, id);
    expect(rpc.committed).toBe(30n * UNIT);
    later(DAY);
    const late = await refusal(() => adapter.executePayout(MANDATE, id, executor, o()));
    expect(late.specError).toBe('PAYOUT_LAPSED');
    expect((await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).kind).toBe('cancelled');
    expect(rpc.committed).toBe(0n);
    expect(rpc.paid).toEqual([]);
  });

  it('answers how a finished or unknown payout ended, sending nothing', async () => {
    const { rpc, adapter } = world();
    const id = payoutIdFor(MANDATE, 't1');
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'absent',
    });
    rpc.payouts.set(id, { tombstone: 3 });
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'closed',
      status: 'executed',
    });
    rpc.payouts.set(id, { tombstone: 4 });
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'closed',
      status: 'rejected',
    });
    rpc.payouts.set(id, { tombstone: 9 });
    expect((await refusal(() => adapter.cancelLapsedPayout(MANDATE, id, executor, o()))).code).toBe(
      'UNAVAILABLE',
    );
    expect(rpc.calls).not.toContain('invoke:cancel');
  });

  it('passes on the refusal when the chain clock has not reached the expiry ours has', async () => {
    const { rpc, adapter, clock } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    clock.seconds += DAY;
    const refused = await refusal(() => adapter.cancelLapsedPayout(MANDATE, id, executor, o()));
    expect([refused.code, refused.specError]).toEqual(['CONTRACT_REFUSED', 'UNAUTHORIZED']);
    expect(rpc.pending).toBe(30n * UNIT);
  });

  it('passes on the refusal of a revoked mandate, which takes no cancel', async () => {
    const { rpc, adapter, later } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    later(DAY);
    rpc.revoked = true;
    const refused = await refusal(() => adapter.cancelLapsedPayout(MANDATE, id, executor, o()));
    expect([refused.code, refused.specError]).toEqual(['CONTRACT_REFUSED', 'MANDATE_REVOKED']);
  });

  it('answers the outcome when the payout finished between the read and the cancel', async () => {
    const { rpc, adapter, later } = world();
    await adapter.requestPayout(intent('t1', 30n * UNIT), agent, o());
    const id = payoutIdFor(MANDATE, 't1');
    later(DAY);
    // Someone else's cancel lands first, so ours is refused as the wrong status.
    const invoke = rpc.invoke.bind(rpc);
    rpc.invoke = async (contract, method, args, signer, hooks) => {
      if (method === 'cancel') rpc.payouts.set(id, { tombstone: 5 });
      return invoke(contract, method, args, signer, hooks);
    };
    expect(await adapter.cancelLapsedPayout(MANDATE, id, executor, o())).toEqual({
      kind: 'cancelled',
    });
  });

  it('refuses a contract or a payout id it cannot read before any call', async () => {
    const { rpc, adapter } = world();
    const id = payoutIdFor(MANDATE, 't1');
    expect(
      (await refusal(() => adapter.cancelLapsedPayout('not-a-contract', id, executor, o()))).code,
    ).toBe('INVALID_ADDRESS');
    await expect(adapter.cancelLapsedPayout(MANDATE, 'XYZ', executor, o())).rejects.toThrow(
      RangeError,
    );
    expect(rpc.calls).toEqual([]);
  });
});
