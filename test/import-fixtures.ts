// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A data directory of made up console files, written by the console's own
// file stores so every format is exactly what a live server writes: two
// wallets with three mandates between them, recipient names, faucet claims,
// receipts of every shape for the registry's mandates and for a public demo
// mandate the registry does not hold, and two test wallets with their keys.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Keypair, StrKey } from '@stellar/stellar-sdk';

import { ConsoleRegistry } from '../src/console/registry.js';
import { TestWalletStore } from '../src/demo/wallets.js';
import { defaultRecipientRef } from '../src/ids.js';
import { WALLET_RAIL } from '../src/rails/rail.js';
import { ReceiptLog, type Receipt } from '../src/receipts/log.js';

const account = (): string => Keypair.random().publicKey();
const contract = (): string => StrKey.encodeContract(randomBytes(32));
const hash = (): string => randomBytes(32).toString('hex');
const at = (s: number): string => new Date(Date.UTC(2026, 10, 20, 9, 0, s)).toISOString();

export interface Fixture {
  readonly dir: string;
  /** Every value written, so a test can check none of them reaches the output. */
  readonly values: readonly string[];
  readonly secrets: readonly string[];
  readonly counts: {
    readonly principals: number;
    readonly consoleMandates: number;
    readonly publicDemoMandates: number;
    readonly recipientNames: number;
    readonly receipts: number;
    readonly faucetClaims: number;
    readonly testWallets: number;
  };
  readonly remove: () => void;
}

export async function writeFixture(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'ujira-import-'));
  const values: string[] = [];
  const keep = <T extends string>(v: T): T => {
    values.push(v);
    return v;
  };

  const registry = ConsoleRegistry.open(join(dir, 'console-registry.json'));
  const [ada, bea] = [keep(account()), keep(account())];
  const mandates = [
    { id: keep(contract()), principal: ada, createdAt: at(1), createTx: keep(hash()) },
    { id: keep(contract()), principal: bea, createdAt: at(2), createTx: keep(hash()) },
    { id: keep(contract()), principal: ada, createdAt: at(3), createTx: keep(hash()) },
  ] as const;
  for (const m of mandates) await registry.addMandate(m);
  const names = ['Kofi', 'Amara'].map((label) => {
    const address = keep(account());
    return { label: keep(label), address, recipientRef: defaultRecipientRef(address) };
  });
  await registry.upsertRecipients(mandates[0].id, names);
  await registry.recordFaucet({ address: keep(account()), hash: keep(hash()), at: at(10) });
  await registry.recordFaucet({ address: keep(account()), hash: keep(hash()), at: at(11) });

  const demo = keep(contract());
  const agent = keep(account());
  const receipt = (mandate: string, task: string, over: Partial<Receipt> = {}): Receipt => ({
    task_id: keep(task),
    mandate,
    principal: mandate === demo ? keep(account()) : ada,
    agent,
    network: 'testnet',
    recipient: 'Kofi',
    destination: names[0]?.address ?? account(),
    amount: 25_000_000n,
    asset: 'USDC',
    rail: WALLET_RAIL,
    outcome: 'paid',
    tx_hash: keep(hash()),
    created_at: at(20),
    updated_at: at(21),
    ...over,
  });
  const log = new ReceiptLog(join(dir, 'receipts.json'));
  const receipts = [
    receipt(mandates[0].id, 'invoice-1'),
    receipt(mandates[0].id, 'invoice-2', {
      outcome: 'blocked',
      reason: 'payment_cap_exceeded',
      blocked_by: 'contract',
      contract_error: 7,
      amount: 2n ** 70n,
    }),
    receipt(mandates[1].id, 'payroll-1', {
      outcome: 'settling',
      settles_as: 'approved_then_paid',
      payout_id: keep(hash()),
      request_tx_hash: keep(hash()),
      sdp_disbursement_id: keep('disbursement-1'),
      sdp_payment_id: keep('payment-1'),
      sdp_tx_hash: keep(hash()),
    }),
    receipt(demo, 'demo-1'),
    receipt(demo, 'demo-2', { outcome: 'approval_required' }),
  ];
  for (const r of receipts) await log.upsert(r);

  const wallets = TestWalletStore.open(join(dir, 'test-wallets.json'));
  const secrets: string[] = [];
  for (const s of [30, 31]) {
    const kp = Keypair.random();
    keep(kp.publicKey());
    secrets.push(kp.secret());
    await wallets.add(kp, at(s));
  }

  return {
    dir,
    values,
    secrets,
    counts: {
      principals: 3,
      consoleMandates: mandates.length,
      publicDemoMandates: 1,
      recipientNames: names.length,
      receipts: receipts.length,
      faucetClaims: 2,
      testWallets: secrets.length,
    },
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
