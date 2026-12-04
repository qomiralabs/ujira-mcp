// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import type { WebhookDispatchTarget } from '../db/index.js';
import { WebhookDispatchSweep, type DispatchPorts } from './dispatch-sweep.js';

const target = (n: number): WebhookDispatchTarget => ({
  principalId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  projectId: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
});

// Projects in id order, each with some dispatches waiting.
function ports(waiting: Map<string, number>) {
  const calls: string[] = [];
  const all = [...waiting.keys()].sort();
  const p: DispatchPorts = {
    targets: (after, limit) => {
      const from = after === undefined ? 0 : all.indexOf(after.principalId) + 1;
      return Promise.resolve(
        all
          .slice(from)
          .filter((key) => (waiting.get(key) ?? 0) > 0)
          .slice(0, limit)
          .map((key) => ({ principalId: key, projectId: key.replace(/^0/, '1') })),
      );
    },
    enqueue: (t, limit) => {
      const left = waiting.get(t.principalId) ?? 0;
      const taken = Math.min(left, limit);
      waiting.set(t.principalId, left - taken);
      calls.push(`${t.principalId}:${String(taken)}`);
      return Promise.resolve(taken);
    },
  };
  return { ports: p, calls };
}

const signal = new AbortController().signal;

describe('the webhook dispatch sweep', () => {
  it('queues every waiting dispatch of every project, in batches', async () => {
    const waiting = new Map([
      [target(1).principalId, 250],
      [target(2).principalId, 3],
    ]);
    const { ports: p, calls } = ports(waiting);
    const lines: string[] = [];
    const run = await new WebhookDispatchSweep({ ports: p, log: (l) => lines.push(l) }).run(signal);
    expect(run).toEqual({ projects: 2, queued: 253, complete: true });
    expect(calls).toEqual([
      `${target(1).principalId}:100`,
      `${target(1).principalId}:100`,
      `${target(1).principalId}:50`,
      `${target(2).principalId}:3`,
    ]);
    expect(lines[0]).toMatch(/^event=webhook_dispatch_run projects=2 queued=253 complete=true/);
  });

  it('caps one project per run so it cannot hold the others back, and resumes after it', async () => {
    const waiting = new Map([
      [target(1).principalId, 10],
      [target(2).principalId, 10],
      [target(3).principalId, 10],
    ]);
    const { ports: p } = ports(waiting);
    const sweep = new WebhookDispatchSweep({
      ports: p,
      log: () => undefined,
      batch: 2,
      maxPerTarget: 4,
      maxTargets: 2,
      targetPage: 2,
    });
    expect(await sweep.run(signal)).toEqual({ projects: 2, queued: 8, complete: false });
    // The next run starts after where this one stopped.
    expect(await sweep.run(signal)).toMatchObject({ projects: 1, queued: 4, complete: true });
    expect(waiting.get(target(3).principalId)).toBe(6);
  });

  it('reports a failed run with a code and throws, so the tick is marked failed', async () => {
    const lines: string[] = [];
    const sweep = new WebhookDispatchSweep({
      ports: {
        targets: () => Promise.reject(Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' })),
        enqueue: () => Promise.resolve(0),
      },
      log: (l) => lines.push(l),
    });
    await expect(sweep.run(signal)).rejects.toThrow('down');
    expect(lines[0]).toMatch(/^event=webhook_dispatch_run_failed .*error=DB_UNAVAILABLE/);
  });

  it('stops when the worker is stopping', async () => {
    const stopping = new AbortController();
    stopping.abort();
    const { ports: p } = ports(new Map([[target(1).principalId, 1]]));
    await expect(
      new WebhookDispatchSweep({ ports: p, log: () => undefined }).run(stopping.signal),
    ).rejects.toThrow();
  });
});
