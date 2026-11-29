// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The reconcile sweep over stand in ports: it queues one check per stuck
// payout under that payout's own tenant, walks a backlog round by round,
// beats the reconcile heartbeat when a run finishes, and stops beating when
// runs fail, which /healthz/deep and reconcile_stale then show. The same
// sweep over a real database is in test/reconcile.db.test.ts.

import { describe, expect, it } from 'vitest';

import type { Database, ReconcileCursor, ReconcileTarget } from '../src/db/index.js';
import { DeepHealth } from '../src/server/health.js';
import { HeartbeatWatch } from '../src/worker/alerts.js';
import { Heartbeats, RECONCILE_MAX_AGE_MS } from '../src/worker/heartbeat.js';
import {
  MAX_PER_RUN,
  RECONCILE_SCHEDULE,
  RECONCILE_TASK,
  ReconcileSweep,
  reconcileSweepTask,
  type SweepPorts,
} from '../src/worker/reconcile-sweep.js';

const TENANTS = [
  {
    principalId: '0b8f4a52-6f2e-4d4b-9f39-2f6f5b1c7a10',
    projectId: '5a1e7c3d-1b2a-4c5d-8e9f-0a1b2c3d4e5f',
  },
  {
    principalId: '1c9e5b63-7a3f-4e5c-8a4a-3a7a6c2d8b21',
    projectId: '6b2f8d4e-2c3b-4d6e-9f0a-1b2c3d4e5f60',
  },
] as const;

function targets(count: number): ReconcileTarget[] {
  return Array.from({ length: count }, (_, i) => {
    const tenant = TENANTS[i % 2] ?? TENANTS[0];
    const n = String(i).padStart(12, '0');
    return {
      ...tenant,
      payoutId: `00000000-0000-4000-8000-${n}`,
      position: `2026-11-28T10:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(6, '0')}Z`,
    };
  });
}

/** Stand in ports over a sorted list, recording every page asked for and every enqueue. */
function fakePorts(all: readonly ReconcileTarget[]) {
  const pages: { after: ReconcileCursor | undefined; limit: number }[] = [];
  const queued: ReconcileTarget[] = [];
  const ports: SweepPorts = {
    targets: (after, limit) => {
      pages.push({ after, limit });
      const start =
        after === undefined ? 0 : all.findIndex((t) => t.payoutId === after.payoutId) + 1;
      return Promise.resolve(all.slice(start, start + limit));
    },
    enqueue: (target) => {
      queued.push(target);
      return Promise.resolve();
    },
  };
  return { ports, pages, queued };
}

const live = () => new AbortController().signal;

describe('the reconcile sweep', () => {
  it('queues one check per stuck payout, under the tenant the payout belongs to', async () => {
    const all = targets(5);
    const { ports, queued } = fakePorts(all);
    const lines: string[] = [];
    const sweep = new ReconcileSweep({ ports, log: (l) => lines.push(l), pageSize: 2 });
    expect(await sweep.run(live())).toEqual({ queued: 5, complete: true });
    expect(queued).toEqual(all);
    // Each enqueue carries its own tenant, never the one before it.
    expect(queued.map((t) => t.principalId)).toEqual([
      TENANTS[0].principalId,
      TENANTS[1].principalId,
      TENANTS[0].principalId,
      TENANTS[1].principalId,
      TENANTS[0].principalId,
    ]);
    expect(lines.at(-1)).toMatch(/^event=reconcile_run queued=5 complete=true ms=\d+$/);
  });

  it('logs a run with nothing to do, and beats all the same', async () => {
    const { ports } = fakePorts([]);
    const heartbeats = new Heartbeats();
    heartbeats.expect('reconcile', RECONCILE_MAX_AGE_MS);
    const lines: string[] = [];
    const sweep = new ReconcileSweep({ ports, log: (l) => lines.push(l), heartbeats });
    expect(await sweep.run(live())).toEqual({ queued: 0, complete: true });
    expect(heartbeats.state('reconcile').lastAt).not.toBeNull();
    expect(lines).toEqual([expect.stringMatching(/^event=reconcile_run queued=0 complete=true/)]);
  });

  it('takes at most its share per run and goes on from there the next run, then starts over', async () => {
    const all = targets(7);
    const { ports, pages, queued } = fakePorts(all);
    const sweep = new ReconcileSweep({ ports, log: () => undefined, pageSize: 2, maxPerRun: 3 });
    expect(await sweep.run(live())).toEqual({ queued: 3, complete: false });
    expect(pages.map((p) => p.limit)).toEqual([2, 1]);
    expect(await sweep.run(live())).toEqual({ queued: 3, complete: false });
    expect(await sweep.run(live())).toEqual({ queued: 1, complete: true });
    expect(queued.map((t) => t.payoutId)).toEqual(all.map((t) => t.payoutId));
    // A finished round starts again from the oldest.
    pages.length = 0;
    await sweep.run(live());
    expect(pages[0]?.after).toBeUndefined();
  });

  it('starts over after a run that reached the end exactly on a full page', async () => {
    const all = targets(4);
    const { ports, pages } = fakePorts(all);
    const sweep = new ReconcileSweep({ ports, log: () => undefined, pageSize: 2 });
    expect(await sweep.run(live())).toEqual({ queued: 4, complete: true });
    expect(pages.map((p) => p.limit)).toEqual([2, 2, 2]);
    expect(pages.at(-1)?.after).toEqual({
      position: all[3]?.position,
      payoutId: all[3]?.payoutId,
    });
  });

  it('caps a run at five hundred by default', () => {
    expect(MAX_PER_RUN).toBe(500);
  });

  it('logs a failed run with its code, beats nothing, and throws for the queue', async () => {
    const heartbeats = new Heartbeats();
    heartbeats.expect('reconcile', RECONCILE_MAX_AGE_MS);
    const lines: string[] = [];
    const down = Object.assign(new Error('connection refused at db.internal:5432'), {
      code: 'DB_UNAVAILABLE',
    });
    const sweep = new ReconcileSweep({
      ports: { targets: () => Promise.reject(down), enqueue: () => Promise.resolve() },
      log: (l) => lines.push(l),
      heartbeats,
    });
    await expect(sweep.run(live())).rejects.toBe(down);
    expect(lines).toEqual([
      expect.stringMatching(
        /^event=reconcile_run_failed level=error queued=0 error=DB_UNAVAILABLE ms=\d+$/,
      ),
    ]);
    // The message names a host; the line carries only the code.
    expect(lines.join('\n')).not.toContain('db.internal');
    expect(heartbeats.state('reconcile').lastAt).toBeNull();
  });

  it('stops between enqueues when the worker is stopping', async () => {
    const all = targets(3);
    const { ports, queued } = fakePorts(all);
    const stop = new AbortController();
    const sweep = new ReconcileSweep({
      ports: {
        targets: ports.targets,
        enqueue: async (target) => {
          await ports.enqueue(target);
          stop.abort();
        },
      },
      log: () => undefined,
    });
    await expect(sweep.run(stop.signal)).rejects.toThrow();
    expect(queued).toHaveLength(1);
  });

  it('a sweep that stops running shows stale in the deep health check and writes reconcile_stale', async () => {
    let now = 1_800_000_000_000;
    const clock = () => now;
    const heartbeats = new Heartbeats(clock);
    heartbeats.expect('reconcile', RECONCILE_MAX_AGE_MS);
    const { ports } = fakePorts(targets(1));
    const sweep = new ReconcileSweep({ ports, log: () => undefined, heartbeats, now: clock });
    await sweep.run(live());
    const health = new DeepHealth({ heartbeats, now: clock, cacheMs: 0 });
    expect((await health.check()).checks.reconcile.status).toBe('ok');

    // Ten minutes with no finished run.
    now += 10 * 60_000;
    const report = await health.check();
    expect(report.status).toBe('degraded');
    expect(report.checks.reconcile).toMatchObject({ status: 'stale', ageSeconds: 600 });
    const lines: string[] = [];
    await new HeartbeatWatch({ heartbeats, log: (l) => lines.push(l) }).runOnce();
    expect(lines).toEqual([expect.stringMatching(/^event=reconcile_stale /)]);

    // The next run that finishes clears it.
    await sweep.run(live());
    expect((await health.check()).checks.reconcile.status).toBe('ok');
  });
});

describe('the scheduled task', () => {
  it('runs every two minutes on its own queue, once per tick, and beats the reconcile heartbeat', async () => {
    expect(RECONCILE_SCHEDULE).toEqual({
      task: RECONCILE_TASK,
      match: '*/2 * * * *',
      queue: 'reconcile',
      maxAttempts: 1,
    });
    const calls: string[] = [];
    const db = {
      unscoped: () => {
        calls.push('unscoped');
        return Promise.reject(Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' }));
      },
    } as unknown as Database;
    const lines: string[] = [];
    const task = reconcileSweepTask(db, (l) => lines.push(l), new Heartbeats());
    expect(task.schedule).toBe(RECONCILE_SCHEDULE);
    expect(task.heartbeat).toEqual({ name: 'reconcile', maxAgeMs: RECONCILE_MAX_AGE_MS });
    // Building it touches nothing; a tick reads through the worker's database.
    expect(calls).toEqual([]);
    await expect(task.run(live())).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' });
    expect(calls).toEqual(['unscoped']);
    expect(lines.at(-1)).toContain('event=reconcile_run_failed');
  });
});
