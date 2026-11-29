// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// One contract for each store port, run against every implementation: the
// JSON files in the unit project, Postgres in the db project. UJIRA_STORE may
// switch between them only because both pass the same suite.

import { randomBytes } from 'node:crypto';

import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  MAX_RECIPIENTS,
  type MandateEntry,
  type RecipientEntry,
  type RegistryLimits,
  type RegistryStore,
} from '../src/console/registry.js';
import { defaultRecipientRef } from '../src/ids.js';
import { WALLET_RAIL } from '../src/rails/rail.js';
import type { Receipt, ReceiptStore } from '../src/receipts/log.js';

export const account = (): string => Keypair.random().publicKey();
export const contract = (): string => StrKey.encodeContract(randomBytes(32));
export const hash = (): string => randomBytes(32).toString('hex');

/** A time on the test day, `s` seconds after ten, as the console writes times. */
export const at = (s: number): string => new Date(Date.UTC(2026, 10, 28, 10, 0, s)).toISOString();

export interface StoreHarness<T> {
  /** A store over empty storage. */
  fresh(limits?: RegistryLimits): Promise<T>;
  /** Another store over the storage of the last fresh one, as after a restart. */
  reopen(limits?: RegistryLimits): Promise<T>;
}

function mandateEntry(principal: string, createdAt: string): Omit<MandateEntry, 'recipients'> {
  return { id: contract(), principal, createdAt, createTx: hash() };
}

function recipient(label: string, address = account()): RecipientEntry {
  return { label, address, recipientRef: defaultRecipientRef(address) };
}

export function registryStoreContract(name: string, h: StoreHarness<RegistryStore>): void {
  describe(`${name} registry store`, () => {
    it('starts empty', async () => {
      const r = await h.fresh();
      expect(r.all()).toEqual([]);
      expect(r.mandate(contract())).toBeUndefined();
      expect(r.mandatesOf(account())).toEqual([]);
      expect(r.faucetClaim(account())).toBeUndefined();
    });

    it("lists every mandate oldest first, and a principal's newest first, across a restart", async () => {
      const r = await h.fresh();
      const owner = account();
      const other = account();
      const first = mandateEntry(owner, at(1));
      const second = mandateEntry(other, at(2));
      const third = mandateEntry(owner, at(3));
      for (const m of [first, second, third]) await r.addMandate(m);
      // Adding one again changes nothing, not even its time.
      await r.addMandate({ ...first, createdAt: at(9) });
      for (const store of [r, await h.reopen()]) {
        expect(store.all().map((m) => m.id)).toEqual([first.id, second.id, third.id]);
        expect(store.mandatesOf(owner).map((m) => m.id)).toEqual([third.id, first.id]);
        expect(store.mandatesOf(other).map((m) => m.id)).toEqual([second.id]);
        expect(store.mandate(first.id)).toEqual({ ...first, recipients: [] });
      }
    });

    it('refuses a mandate past its cap and keeps the ones it has', async () => {
      const r = await h.fresh({ mandates: 2 });
      const owner = account();
      await r.addMandate(mandateEntry(owner, at(1)));
      await r.addMandate(mandateEntry(owner, at(2)));
      await expect(r.addMandate(mandateEntry(owner, at(3)))).rejects.toThrow('full');
      expect(r.all()).toHaveLength(2);
      expect((await h.reopen({ mandates: 2 })).all()).toHaveLength(2);
    });

    it('names recipients, renames them, moves a label to one wallet and bounds the list', async () => {
      const r = await h.fresh();
      const m = mandateEntry(account(), at(1));
      await r.addMandate(m);
      const alice = recipient('alice');
      const pal = recipient('pal');
      await r.upsertRecipients(m.id, [alice, pal]);
      // A new name for alice's wallet, and pal's name for a new wallet: the old
      // holder of the name is forgotten, so the name means one wallet.
      const renamed = { ...alice, label: 'Alice A' };
      const newPal = recipient('pal');
      await r.upsertRecipients(m.id, [renamed, newPal]);
      expect(r.mandate(m.id)?.recipients).toEqual([renamed, newPal]);
      // The same names again change nothing.
      await r.upsertRecipients(m.id, [renamed]);
      const many = Array.from({ length: MAX_RECIPIENTS + 5 }, (_, i) => recipient(`r${String(i)}`));
      await r.upsertRecipients(m.id, many);
      expect(r.mandate(m.id)?.recipients).toHaveLength(MAX_RECIPIENTS);
      const again = await h.reopen();
      expect(again.mandate(m.id)?.recipients).toEqual(r.mandate(m.id)?.recipients);
      expect(again.mandate(m.id)?.recipients.slice(0, 2)).toEqual([renamed, newPal]);
      await expect(r.upsertRecipients(contract(), [alice])).rejects.toThrow('no such mandate');
    });

    it('keeps the latest faucet claim per wallet and forgets the oldest past its cap', async () => {
      const r = await h.fresh({ faucetClaims: 2 });
      const [a, b, c] = [account(), account(), account()];
      await r.recordFaucet({ address: a, hash: hash(), at: at(1) });
      const latest = { address: a, hash: hash(), at: at(2) };
      await r.recordFaucet(latest);
      expect(r.faucetClaim(a)).toEqual(latest);
      await r.recordFaucet({ address: b, hash: hash(), at: at(3) });
      await r.recordFaucet({ address: c, hash: hash(), at: at(4) });
      for (const store of [r, await h.reopen({ faucetClaims: 2 })]) {
        expect(store.faucetClaim(a)).toBeUndefined();
        expect(store.faucetClaim(b)?.at).toBe(at(3));
        expect(store.faucetClaim(c)?.at).toBe(at(4));
      }
    });
  });
}

export interface ReceiptHarness extends StoreHarness<ReceiptStore> {
  /** Two mandates the store takes receipts for. */
  readonly mandates: readonly [string, string];
}

const OWNER = account();
const AGENT = account();
const DESTINATION = account();

export function receipt(mandate: string, taskId: string, over: Partial<Receipt> = {}): Receipt {
  return {
    task_id: taskId,
    mandate,
    principal: OWNER,
    agent: AGENT,
    network: 'testnet',
    recipient: 'alice',
    destination: DESTINATION,
    amount: 25_000_000n,
    asset: 'USDC',
    rail: WALLET_RAIL,
    outcome: 'paid',
    tx_hash: hash(),
    created_at: at(0),
    updated_at: at(0),
    ...over,
  };
}

export function receiptStoreContract(name: string, h: ReceiptHarness): void {
  describe(`${name} receipt store`, () => {
    it('finds a receipt by mandate and task, and nothing for any other', async () => {
      const store = await h.fresh();
      const [m, other] = h.mandates;
      const r = receipt(m, 'task-1');
      expect(await store.upsert(r)).toEqual(r);
      expect(await store.find(m, 'task-1')).toEqual(r);
      expect(await store.find(m, 'task-2')).toBeUndefined();
      expect(await store.find(other, 'task-1')).toBeUndefined();
      expect(await store.find(contract(), 'task-1')).toBeUndefined();
      expect(await store.list(contract())).toEqual([]);
    });

    it('keeps one receipt per task, replaced as the payout moves on', async () => {
      const store = await h.fresh();
      const [m] = h.mandates;
      await store.upsert(receipt(m, 'task-1', { outcome: 'approval_required', updated_at: at(1) }));
      const paid = receipt(m, 'task-1', { outcome: 'approved_then_paid', updated_at: at(5) });
      await store.upsert(paid);
      expect(await store.list(m)).toEqual([paid]);
    });

    it("lists a mandate's receipts newest first, filtered and bounded", async () => {
      const store = await h.fresh();
      const [m, other] = h.mandates;
      const a = receipt(m, 'a', { updated_at: at(1) });
      const b = receipt(m, 'b', {
        outcome: 'blocked',
        reason: 'payment_cap_exceeded',
        updated_at: at(3),
      });
      const c = receipt(m, 'c', { updated_at: at(3) });
      const d = receipt(m, 'd', { updated_at: at(2) });
      const theirs = receipt(other, 'a', { updated_at: at(9) });
      for (const r of [a, b, c, d, theirs]) await store.upsert(r);
      // Two updated in the same instant: the one first written later comes first.
      expect((await store.list(m)).map((r) => r.task_id)).toEqual(['c', 'b', 'd', 'a']);
      // Replacing one keeps its place among equals.
      await store.upsert({ ...b, reason: 'daily_cap_exceeded' });
      expect((await store.list(m)).map((r) => r.task_id)).toEqual(['c', 'b', 'd', 'a']);
      expect((await store.list(m, { outcome: 'blocked' })).map((r) => r.task_id)).toEqual(['b']);
      expect((await store.list(m, { taskId: 'd' })).map((r) => r.task_id)).toEqual(['d']);
      expect((await store.list(m, { limit: 2 })).map((r) => r.task_id)).toEqual(['c', 'b']);
      expect(await store.list(other)).toEqual([theirs]);
    });

    it('keeps every field, and an amount past what a float can hold', async () => {
      const store = await h.fresh();
      const [m] = h.mandates;
      const full = receipt(m, 'full', {
        amount: 2n ** 70n + 1n,
        outcome: 'settling',
        reason: 'waiting for SDP',
        blocked_by: 'contract',
        contract_error: 42,
        payout_id: hash(),
        tx_hash: hash(),
        request_tx_hash: hash(),
        sdp_disbursement_id: 'disb-1',
        sdp_payment_id: 'pay-1',
        sdp_tx_hash: hash(),
        settles_as: 'approved_then_paid',
        created_at: at(1),
        updated_at: at(2),
      });
      const bare = receipt(m, 'bare', { amount: 0n });
      delete (bare as { tx_hash?: string }).tx_hash;
      await store.upsert(full);
      await store.upsert(bare);
      for (const s of [store, await h.reopen()]) {
        expect(await s.find(m, 'full')).toEqual(full);
        const read = await s.find(m, 'bare');
        expect(read).toEqual(bare);
        expect(read !== undefined && 'tx_hash' in read).toBe(false);
      }
    });
  });
}
