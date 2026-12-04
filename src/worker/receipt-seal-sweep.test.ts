// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The seal sweep over ports held in memory: what it batches and publishes,
// how a chain failure is counted and, after enough of them, given up on, and
// that nothing but a chain failure is ever swallowed.

import { generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ChainError, type MessageSigner, type TxSigner } from '../chain/adapter.js';
import type { PublishOutcome, SealBatch, SealTarget } from '../db/index.js';
import {
  MAX_PUBLISHED_PER_RUN,
  PUBLISH_ATTEMPTS,
  ReceiptSealSweep,
  SEAL_SCHEDULE,
  type SealSweepPorts,
} from './receipt-seal-sweep.js';

const A: SealTarget = {
  principalId: '7d0c2f3e-6a51-4c1e-9a7e-0b1f5c0f6a10',
  projectId: '1f4b2b8e-2a8d-4f0f-8c55-6f0e3e2c9b21',
};
const B: SealTarget = {
  principalId: '5a1e9c2d-7b3f-4e8a-a1c2-3d4e5f6a7b8c',
  projectId: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
};

function signer(): MessageSigner {
  const { privateKey } = generateKeyPairSync('ed25519');
  return {
    id: 'GRECEIPTKEY',
    publicKeyHex: '0'.repeat(64),
    sign: (m) => sign(null, m, privateKey),
  };
}

const publisher: TxSigner = { publicKey: 'GRECEIPTKEY', sign: () => undefined };

function batch(id: string, attempts = 0): SealBatch {
  return {
    id,
    root: id.slice(0, 1).repeat(64),
    leafCount: 3,
    signer: 'GRECEIPTKEY',
    signature: 'sig',
    publication: null,
    publishAttempts: attempts,
    createdAt: new Date('2026-11-25T12:00:00Z'),
  };
}

interface World {
  readonly targets: readonly SealTarget[];
  readonly waiting: Map<SealTarget, SealBatch[]>;
  readonly batched?: Map<SealTarget, number>;
}

function ports(world: World) {
  const recorded: { target: SealTarget; batchId: string; outcome: PublishOutcome }[] = [];
  const asked: number[] = [];
  const p: SealSweepPorts = {
    targets: (limit) => {
      asked.push(limit);
      return Promise.resolve(world.targets);
    },
    batch: (target) => Promise.resolve(world.batched?.get(target) ?? 0),
    unpublished: (target, limit) =>
      Promise.resolve((world.waiting.get(target) ?? []).slice(0, limit)),
    record: (target, batchId, outcome) => {
      recorded.push({ target, batchId, outcome });
      const found = (world.waiting.get(target) ?? []).find((b) => b.id === batchId);
      return Promise.resolve(
        found === undefined
          ? undefined
          : { ...found, publishAttempts: found.publishAttempts + ('failed' in outcome ? 1 : 0) },
      );
    },
  };
  return { ports: p, recorded, asked };
}

function sweep(p: SealSweepPorts, publish: (root: string) => Promise<{ txHash: string }>) {
  const lines: string[] = [];
  const published: string[] = [];
  const run = new ReceiptSealSweep({
    ports: p,
    chain: {
      network: 'stellar:testnet',
      publishDigest: (root) => {
        published.push(root);
        return publish(root);
      },
    },
    signer: signer(),
    publisher,
    log: (line) => lines.push(line),
    now: () => 0,
  });
  return { run, lines, published };
}

const signal = () => new AbortController().signal;

describe('the receipt seal sweep', () => {
  it('runs hourly, one at a time, with the next tick as its retry', () => {
    expect(SEAL_SCHEDULE).toEqual({
      task: 'receipts.seal',
      match: '17 * * * *',
      queue: 'receipt-seals',
      maxAttempts: 1,
    });
  });

  it('batches each project and publishes every root it has waiting, under that project', async () => {
    const world: World = {
      targets: [A, B],
      waiting: new Map([
        [A, [batch('a1'), batch('a2')]],
        [B, [batch('b1')]],
      ]),
      batched: new Map([[A, 1]]),
    };
    const { ports: p, recorded } = ports(world);
    const { run, lines, published } = sweep(p, (root) =>
      Promise.resolve({ txHash: root.replace(/./g, 'f') }),
    );
    expect(await run.run(signal())).toEqual({ projects: 2, batched: 1, published: 3, failed: 0 });
    expect(published).toEqual(['a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)]);
    expect(recorded).toEqual([
      {
        target: A,
        batchId: 'a1',
        outcome: { published: { network: 'stellar:testnet', txHash: 'f'.repeat(64) } },
      },
      {
        target: A,
        batchId: 'a2',
        outcome: { published: { network: 'stellar:testnet', txHash: 'f'.repeat(64) } },
      },
      {
        target: B,
        batchId: 'b1',
        outcome: { published: { network: 'stellar:testnet', txHash: 'f'.repeat(64) } },
      },
    ]);
    expect(lines.filter((line) => line.startsWith('event=receipt_batch_published'))).toHaveLength(
      3,
    );
    expect(lines.at(-1)).toBe(
      'event=receipt_seal_run projects=2 batched=1 published=3 failed=0 ms=0',
    );
  });

  it('counts a chain failure on its batch and goes on with the rest', async () => {
    const world: World = {
      targets: [A, B],
      waiting: new Map([
        [A, [batch('a1')]],
        [B, [batch('b1')]],
      ]),
    };
    const { ports: p, recorded } = ports(world);
    const { run, lines } = sweep(p, (root) =>
      root.startsWith('a')
        ? Promise.reject(new ChainError('UNAVAILABLE', 'down', { reason: 'network_unavailable' }))
        : Promise.resolve({ txHash: 'c'.repeat(64) }),
    );
    expect(await run.run(signal())).toMatchObject({ published: 1, failed: 1 });
    expect(recorded[0]).toEqual({ target: A, batchId: 'a1', outcome: { failed: true } });
    const failed = lines.find((line) => line.startsWith('event=receipt_batch_publish_failed'));
    expect(failed).toContain('attempts=1 error=UNAVAILABLE reason=network_unavailable');
    expect(failed).toContain('level=warn');
  });

  it('gives a batch up with an error line once it has failed every attempt', async () => {
    const world: World = {
      targets: [A],
      waiting: new Map([[A, [batch('a1', PUBLISH_ATTEMPTS - 1)]]]),
    };
    const { ports: p } = ports(world);
    const { run, lines } = sweep(p, () => Promise.reject(new ChainError('TIMEOUT', 'slow')));
    await run.run(signal());
    const given = lines.find((line) => line.startsWith('event=receipt_batch_dead_letter'));
    expect(given).toContain(`attempts=${String(PUBLISH_ATTEMPTS)}`);
    expect(given).toContain('level=error');
  });

  it('stops publishing once a run has sent its share, and leaves the rest for the next', async () => {
    const many = Array.from({ length: MAX_PUBLISHED_PER_RUN + 5 }, (_, i) =>
      batch(`a${String(i)}`),
    );
    const world: World = {
      targets: [A, B],
      waiting: new Map([
        [A, many],
        [B, [batch('b1')]],
      ]),
    };
    const { ports: p } = ports(world);
    const { run, published } = sweep(p, () => Promise.resolve({ txHash: 'd'.repeat(64) }));
    expect(await run.run(signal())).toMatchObject({
      projects: 2,
      published: MAX_PUBLISHED_PER_RUN,
    });
    expect(published).toHaveLength(MAX_PUBLISHED_PER_RUN);
  });

  it('throws anything but a chain failure, after its failure line', async () => {
    const world: World = { targets: [A], waiting: new Map([[A, [batch('a1')]]]) };
    const { ports: p } = ports(world);
    const { run, lines } = sweep(p, () => Promise.reject(new TypeError('bug')));
    await expect(run.run(signal())).rejects.toThrow(TypeError);
    expect(lines.at(-1)).toContain('event=receipt_seal_run_failed');
    const broken: SealSweepPorts = { ...p, targets: () => Promise.reject(new Error('db down')) };
    await expect(
      sweep(broken, () => Promise.resolve({ txHash: '' })).run.run(signal()),
    ).rejects.toThrow('db down');
  });

  it('gives up promptly when the worker stops', async () => {
    const world: World = { targets: [A], waiting: new Map([[A, [batch('a1')]]]) };
    const { ports: p } = ports(world);
    const { run, published } = sweep(p, () => Promise.resolve({ txHash: 'e'.repeat(64) }));
    const stopping = new AbortController();
    stopping.abort();
    await expect(run.run(stopping.signal)).rejects.toThrow();
    expect(published).toEqual([]);
  });
});
