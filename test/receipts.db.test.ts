// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Receipts end to end on a real database and its tenant policies: the
// receipt.issue task as the worker runs it, then the receipt service the
// routes read through. The chain is not called to issue; verify is covered
// against a recorded testnet transaction in src/receipts/verify.test.ts.
// Seals go the whole way: signed at issue, batched and published by the
// sweep over a chain held in memory, then checked as a third party would.

import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import type { DigestRecord, MessageSigner } from '../src/chain/adapter.js';
import { receiptRef } from '../src/chain/stellar/wallet-proof.js';
import {
  payoutLegs,
  payouts,
  receipts,
  receiptSeals,
  unwiredJobQueue,
  type Database,
  type Payout,
  type QueuedJob,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  newPayout,
  payoutWorld,
  queueFixture,
  type PayoutWorld,
  type QueueFixture,
  type TestDatabase,
} from '../src/db/testing/index.js';
import { createReceiptService } from '../src/receipts/service.js';
import { payoutJobHandler, type WorkerTransaction } from '../src/worker/payout-jobs.js';
import { databaseSealPorts, ReceiptSealSweep } from '../src/worker/receipt-seal-sweep.js';
import { receiptTask } from '../src/worker/receipt-task.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

let database: TestDatabase;
let fixture: QueueFixture;
let db: Database;
let world: PayoutWorld;
let other: PayoutWorld;
const lines: string[] = [];

const chain = {
  network: 'stellar:testnet' as const,
  receiptRef: (hash: string, index: number) => receiptRef('stellar:testnet', hash, index),
  transfers: () => Promise.reject(new Error('issuing never reads the chain')),
};

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  fixture = await queueFixture(database);
  db = databaseAsServiceRoles(roleUrls, database, 4);
  world = await payoutWorld(db, await fixture.tenant('Receipts'));
  other = await payoutWorld(db, await fixture.tenant('Someone else'));
});

afterAll(async () => {
  await db.close();
  await fixture.close();
  await database.drop();
});

function testSigner(): MessageSigner {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x ?? '';
  return {
    id: 'GRECEIPTKEYFORTESTS',
    publicKeyHex: Buffer.from(x, 'base64url').toString('hex'),
    sign: (message) => sign(null, message, privateKey),
  };
}

const signer = testSigner();
const KEYS = [{ id: signer.id, publicKeyHex: signer.publicKeyHex }];

const handler = () =>
  payoutJobHandler(db, receiptTask({ chain, signer, log: (line) => lines.push(line) }), (line) =>
    lines.push(line),
  );

// A chain held in memory that keeps what was published, by transaction.
function digestChain() {
  const published = new Map<string, string>();
  return {
    published,
    network: 'stellar:testnet' as const,
    publishDigest: (digest: string) => {
      const txHash = randomUUID().replace(/-/g, '').padEnd(64, '0');
      published.set(txHash, digest);
      return Promise.resolve({ txHash });
    },
    digestRecord: (txHash: string): Promise<DigestRecord> => {
      const digest = published.get(txHash);
      return Promise.resolve(
        digest === undefined
          ? { status: 'NOT_FOUND' }
          : { status: 'SUCCESS', ledger: 7, source: signer.id, digest, at: new Date() },
      );
    },
  };
}

function job(payoutId: string, on: PayoutWorld = world, attempt = 1): QueuedJob {
  return {
    id: randomUUID(),
    task: 'receipt.issue',
    payload: { ...on.context, payoutId },
    attempt,
    maxAttempts: 10,
    signal: new AbortController().signal,
  };
}

const asWorker = <T>(on: PayoutWorld, work: (tx: WorkerTransaction) => Promise<T>): Promise<T> =>
  db.withTenant('worker', { ...on.context, scope: 'project' }, work);

async function blocked(on: PayoutWorld = world): Promise<Payout> {
  const created = await db
    .tenant(on.context)
    .transaction((tx) =>
      payouts.create(tx, newPayout(on, { blockedBy: 'PER_PAYMENT_CAP_EXCEEDED' }), unwiredJobQueue),
    );
  return created.payout;
}

async function paid(txHash: string): Promise<Payout> {
  const created = await db
    .tenant(world.context)
    .transaction((tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
  const id = created.payout.id;
  const legId = created.legs[0]?.id ?? '';
  await asWorker(world, async (tx) => {
    await payouts.transition(tx, id, { from: 'queued', to: 'submitting' });
    await payouts.transition(tx, id, {
      from: 'submitting',
      to: 'approved',
      requestTxHash: 'e'.repeat(64),
    });
    await payouts.transition(tx, id, { from: 'approved', to: 'settling' });
    await payoutLegs.transition(tx, legId, { from: 'planned', to: 'submitted', txHash });
    await payoutLegs.transition(tx, legId, { from: 'submitted', to: 'settled' });
    await payouts.transition(tx, id, { from: 'settling', to: 'paid' });
  });
  return created.payout;
}

async function receiptsOf(on: PayoutWorld, payoutId: string): Promise<number> {
  const found = await asWorker(on, (tx) => receipts.forPayout(tx, payoutId));
  return found === undefined ? 0 : 1;
}

describe('receipt.issue', () => {
  it('writes exactly one receipt, even when the task runs twice or races itself', async () => {
    const payout = await blocked();
    await handler()(job(payout.id));
    await handler()(job(payout.id));
    await Promise.all([handler()(job(payout.id)), handler()(job(payout.id))]);
    const issued = lines.filter(
      (line) => line.includes('event=receipt_issued') && line.includes(payout.id),
    );
    expect(issued).toHaveLength(4);
    expect(issued.filter((line) => line.includes('created=true'))).toHaveLength(1);
    expect(await receiptsOf(world, payout.id)).toBe(1);
  });

  it("names the blocked payout's refusing rule and no transaction", async () => {
    const payout = await blocked();
    await handler()(job(payout.id));
    const service = createReceiptService({ db, chain });
    const [view] = (
      await service.list(world.context, { limit: 100, statuses: ['blocked'] })
    ).items.filter((item) => item.payoutId === payout.id);
    expect(view).toMatchObject({
      outcome: 'blocked',
      blockedBy: 'PER_PAYMENT_CAP_EXCEEDED',
      txHash: null,
      ref: null,
    });
  });

  it('references the transaction that paid a paid payout', async () => {
    const hash = 'ab'.repeat(32);
    const payout = await paid(hash);
    await handler()(job(payout.id));
    const service = createReceiptService({ db, chain });
    const page = await service.list(world.context, { limit: 100, statuses: ['paid'] });
    const view = page.items.find((item) => item.payoutId === payout.id);
    expect(view).toMatchObject({
      outcome: 'paid',
      txHash: hash,
      ref: `ujira:tx:v1:stellar:testnet:${hash}:0`,
      requestTxHash: 'e'.repeat(64),
    });
    if (view === undefined) throw new Error('no receipt listed');
    expect(await service.get(world.context, view.id)).toEqual(view);
  });

  it('does not issue for a payout still moving, and dead letters it on the last try', async () => {
    const created = await db
      .tenant(world.context)
      .transaction((tx) => payouts.create(tx, newPayout(world), unwiredJobQueue));
    const id = created.payout.id;
    await expect(handler()(job(id))).rejects.toMatchObject({ code: 'RECEIPT_NOT_FINISHED' });
    await expect(handler()(job(id, world, 10))).rejects.toMatchObject({
      code: 'RECEIPT_NOT_FINISHED',
    });
    expect(await receiptsOf(world, id)).toBe(0);
    expect(
      lines.some(
        (line) => line.includes(`payout=${id}`) && line.includes('payout_status=needs_attention'),
      ),
    ).toBe(true);
  });

  it("ends at once for a payout the job's tenant does not have, another tenant's included", async () => {
    const theirs = await blocked(other);
    await handler()(job(theirs.id, world));
    await handler()(job(randomUUID(), world));
    expect(await receiptsOf(other, theirs.id)).toBe(0);
    expect(
      lines.filter(
        (line) =>
          line.includes('event=payout_dead_letter') && line.includes('reason=TARGET_MISSING'),
      ),
    ).toHaveLength(2);
  });
});

describe('the receipt service', () => {
  it('filters by mandate, recipient, status and issue time, and pages newest first', async () => {
    const service = createReceiptService({ db, chain });
    const first = await blocked();
    const second = await blocked();
    await handler()(job(first.id));
    await handler()(job(second.id));
    const byMandate = await service.list(world.context, { limit: 100, mandateId: world.mandateId });
    const ids = byMandate.items.map((item) => item.payoutId);
    expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));
    expect(
      (await service.list(world.context, { limit: 100, mandateId: other.mandateId })).items,
    ).toEqual([]);
    expect(
      (await service.list(world.context, { limit: 100, recipientId: world.otherRecipientId }))
        .items,
    ).toEqual([]);
    const future = new Date(Date.now() + 60_000);
    expect((await service.list(world.context, { limit: 100, issuedFrom: future })).items).toEqual(
      [],
    );
    const onePage = await service.list(world.context, { limit: 1 });
    expect(onePage.items).toHaveLength(1);
    expect(onePage.next).not.toBeNull();
    const next = await service.list(world.context, { limit: 1, after: onePage.next ?? '' });
    expect(next.items[0]?.id).not.toBe(onePage.items[0]?.id);
  });

  it('exports every receipt the filter selects, across pages, with minor units', async () => {
    const service = createReceiptService({ db, chain });
    for (let i = 0; i < 3; i += 1) {
      const payout = await blocked();
      await handler()(job(payout.id));
    }
    const chunks: string[] = [];
    for await (const chunk of service.exportCsv(world.context, { statuses: ['blocked'] })) {
      chunks.push(chunk);
    }
    const text = chunks.join('');
    const listed = await service.list(world.context, { limit: 100, statuses: ['blocked'] });
    const rows = text.trimEnd().split('\r\n');
    expect(rows[0]?.startsWith('receipt_id,payout_id,task_id,recipient,amount,')).toBe(true);
    expect(rows).toHaveLength(listed.items.length + 1);
    expect(text).toContain(',2.5,USDC,blocked,PER_PAYMENT_CAP_EXCEEDED,,');
    expect(text).toContain(',25000000,0,7,stellar:testnet,');
  });

  it("does not read another tenant's receipt", async () => {
    const service = createReceiptService({ db, chain });
    const theirs = await blocked(other);
    await payoutJobHandler(
      db,
      receiptTask({ chain, log: () => undefined }),
      () => undefined,
    )(job(theirs.id, other));
    const [mine] = (await service.list(other.context, { limit: 1 })).items;
    if (mine === undefined) throw new Error('the other tenant has no receipt');
    await expect(service.get(world.context, mine.id)).rejects.toMatchObject({
      code: 'RECEIPT_NOT_FOUND',
    });
    await expect(service.verify(world.context, mine.id, 'req')).rejects.toMatchObject({
      code: 'RECEIPT_NOT_FOUND',
    });
  });
});

describe('receipt seals', () => {
  async function issued(payout: Payout): Promise<string> {
    await handler()(job(payout.id));
    const found = await asWorker(world, (tx) => receipts.forPayout(tx, payout.id));
    if (found === undefined) throw new Error('no receipt issued');
    return found.id;
  }

  async function sweep(digests: ReturnType<typeof digestChain>) {
    return new ReceiptSealSweep({
      ports: databaseSealPorts(db),
      chain: digests,
      signer,
      publisher: { publicKey: signer.id, sign: () => undefined },
      log: (line) => lines.push(line),
    }).run(new AbortController().signal);
  }

  it('seals a receipt at issue, once, signed by the receipt key', async () => {
    const payout = await blocked();
    const id = await issued(payout);
    await handler()(job(payout.id));
    const sealed = await asWorker(world, (tx) => receiptSeals.forReceipt(tx, id));
    expect(sealed?.seal).toMatchObject({ receiptId: id, signer: signer.id, placement: null });
    expect(sealed?.batch).toBeNull();
  });

  it('checks a blocked receipt by its seal once it is batched and published', async () => {
    const id = await issued(await blocked());
    const digests = digestChain();
    const run = await sweep(digests);
    expect(run.batched).toBeGreaterThan(0);
    expect(run.failed).toBe(0);
    const service = createReceiptService({ db, chain, digests, keys: KEYS });
    const verified = await service.verify(world.context, id, 'req');
    expect(verified).toEqual({
      matched: false,
      field: 'txHash',
      txHash: null,
      seal: {
        valid: true,
        document: 'ok',
        signature: 'ok',
        inclusion: 'ok',
        rootSignature: 'ok',
        publication: 'ok',
      },
    });
    const proof = await service.proof(world.context, id);
    expect(proof.seal?.batch?.publication?.network).toBe('stellar:testnet');
    if (proof.seal === null) throw new Error('not sealed');
    expect((await service.check(proof.document, proof.seal, 'req')).valid).toBe(true);
    // Nothing is left waiting, so the next run has nothing to do.
    expect(await sweep(digests)).toMatchObject({ batched: 0, published: 0 });
  });

  it('checks a paid receipt by its seal as well as by its transaction', async () => {
    const id = await issued(await paid(randomUUID().replace(/-/g, '').repeat(2)));
    const digests = digestChain();
    await sweep(digests);
    const service = createReceiptService({ db, chain, digests, keys: KEYS });
    const proof = await service.proof(world.context, id);
    expect(proof.document.outcome).toBe('paid');
    if (proof.seal === null) throw new Error('not sealed');
    expect(await service.check(proof.document, proof.seal, 'req')).toMatchObject({
      valid: true,
      publication: 'ok',
    });
  });

  it('fails a tampered receipt, and a root that is not on chain', async () => {
    const id = await issued(await blocked());
    const digests = digestChain();
    await sweep(digests);
    const service = createReceiptService({ db, chain, digests, keys: KEYS });
    const { document, seal } = await service.proof(world.context, id);
    if (seal === null || seal.batch === null) throw new Error('not batched');
    const raised = { ...document, amount: { ...document.amount, amount: '1' } };
    expect(await service.check(raised, seal, 'req')).toMatchObject({
      valid: false,
      document: 'failed',
    });
    const cleared = { ...document, blockedBy: null, outcome: 'paid' };
    expect((await service.check(cleared, seal, 'req')).valid).toBe(false);
    const elsewhere = digestChain();
    const unpublished = createReceiptService({ db, chain, digests: elsewhere, keys: KEYS });
    expect(await unpublished.check(document, seal, 'req')).toMatchObject({
      valid: false,
      publication: 'failed',
    });
    // With no key UJIRA published, the same seal vouches for nothing.
    const strangers = createReceiptService({ db, chain, digests, keys: [] });
    expect((await strangers.check(document, seal, 'req')).valid).toBe(false);
  });

  it('answers no seal for a receipt issued before receipts were sealed', async () => {
    const payout = await blocked();
    const legacy = await asWorker(world, (tx) => receipts.issue(tx, payout.id, null));
    const service = createReceiptService({ db, chain, keys: KEYS });
    expect((await service.verify(world.context, legacy.receipt.id, 'req')).seal).toBeNull();
    expect((await service.proof(world.context, legacy.receipt.id)).seal).toBeNull();
  });

  it("does not hand out another tenant's proof", async () => {
    const theirs = await blocked(other);
    await payoutJobHandler(
      db,
      receiptTask({ chain, signer, log: () => undefined }),
      () => undefined,
    )(job(theirs.id, other));
    const found = await asWorker(other, (tx) => receipts.forPayout(tx, theirs.id));
    if (found === undefined) throw new Error('no receipt issued');
    const service = createReceiptService({ db, chain, keys: KEYS });
    await expect(service.proof(world.context, found.id)).rejects.toMatchObject({
      code: 'RECEIPT_NOT_FOUND',
    });
  });
});
