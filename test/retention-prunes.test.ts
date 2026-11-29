// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The retention prunes over a stand in delete: a run calls the database's
// prune in batches until one comes back short, stops at its batch limit,
// beats its heartbeat when it finishes, and logs how many rows went and
// nothing about which. A prune that stops beating shows stale in the deep
// health check. The same prunes over a real database are in
// test/retention-prunes.db.test.ts.

import { describe, expect, it } from 'vitest';

import type { Database } from '../src/db/index.js';
import { DeepHealth } from '../src/server/health.js';
import { HeartbeatWatch } from '../src/worker/alerts.js';
import { Heartbeats, PRUNE_MAX_AGE_MS } from '../src/worker/heartbeat.js';
import {
  BATCH_SIZE,
  EMBED_SESSION_PRUNE_SCHEDULE,
  EMBED_SESSION_PRUNE_TASK,
  MAX_BATCHES,
  RetentionPrune,
  WALLET_CHALLENGE_PRUNE_SCHEDULE,
  WALLET_CHALLENGE_PRUNE_TASK,
  embedSessionPruneTask,
  walletChallengePruneTask,
  type DeleteBatch,
} from '../src/worker/retention-prunes.js';

const live = () => new AbortController().signal;

/** A stand in delete over `rows` lapsed rows, recording each batch size asked for. */
function lapsed(rows: number) {
  let left = rows;
  const asked: number[] = [];
  const deleteBatch: DeleteBatch = (batchSize) => {
    asked.push(batchSize);
    const removed = Math.min(left, batchSize);
    left -= removed;
    return Promise.resolve(removed);
  };
  return { deleteBatch, asked, left: () => left };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe('a retention prune run', () => {
  it('removes in batches until one comes back short, beats, and logs the count', async () => {
    const rows = lapsed(5);
    const heartbeats = new Heartbeats();
    heartbeats.expect('wallet_challenge_prune', PRUNE_MAX_AGE_MS);
    const lines: string[] = [];
    const prune = new RetentionPrune({
      deleteBatch: rows.deleteBatch,
      event: 'wallet_challenge_prune_run',
      heartbeat: 'wallet_challenge_prune',
      log: (l) => lines.push(l),
      heartbeats,
      batchSize: 2,
    });
    expect(await prune.run(live())).toEqual({ removed: 5, complete: true });
    expect(rows.asked).toEqual([2, 2, 2]);
    expect(heartbeats.state('wallet_challenge_prune').lastAt).not.toBeNull();
    expect(lines).toEqual([
      expect.stringMatching(/^event=wallet_challenge_prune_run removed=5 complete=true ms=\d+$/),
    ]);
  });

  it('asks once more after a full last batch, and stops on the empty one', async () => {
    const rows = lapsed(4);
    const prune = new RetentionPrune({
      deleteBatch: rows.deleteBatch,
      event: 'embed_session_prune_run',
      heartbeat: 'embed_session_prune',
      log: () => undefined,
      batchSize: 2,
    });
    expect(await prune.run(live())).toEqual({ removed: 4, complete: true });
    expect(rows.asked).toEqual([2, 2, 2]);
  });

  it('logs a run with nothing to remove, and beats all the same', async () => {
    const heartbeats = new Heartbeats();
    heartbeats.expect('embed_session_prune', PRUNE_MAX_AGE_MS);
    const lines: string[] = [];
    const prune = new RetentionPrune({
      deleteBatch: lapsed(0).deleteBatch,
      event: 'embed_session_prune_run',
      heartbeat: 'embed_session_prune',
      log: (l) => lines.push(l),
      heartbeats,
    });
    expect(await prune.run(live())).toEqual({ removed: 0, complete: true });
    expect(heartbeats.state('embed_session_prune').lastAt).not.toBeNull();
    expect(lines).toEqual([expect.stringMatching(/^event=embed_session_prune_run removed=0 /)]);
  });

  it('stops at its batch limit with rows still to go, and leaves them to the next run', async () => {
    const rows = lapsed(10);
    const heartbeats = new Heartbeats();
    heartbeats.expect('wallet_challenge_prune', PRUNE_MAX_AGE_MS);
    const lines: string[] = [];
    const prune = new RetentionPrune({
      deleteBatch: rows.deleteBatch,
      event: 'wallet_challenge_prune_run',
      heartbeat: 'wallet_challenge_prune',
      log: (l) => lines.push(l),
      heartbeats,
      batchSize: 2,
      maxBatches: 3,
    });
    expect(await prune.run(live())).toEqual({ removed: 6, complete: false });
    expect(rows.left()).toBe(4);
    // A run that made progress is alive, even with a backlog.
    expect(heartbeats.state('wallet_challenge_prune').lastAt).not.toBeNull();
    expect(lines.at(-1)).toMatch(/removed=6 complete=false/);
    expect(await prune.run(live())).toEqual({ removed: 4, complete: true });
  });

  it('runs a thousand rows a batch, a hundred batches a run, by default', () => {
    expect(BATCH_SIZE).toBe(1_000);
    expect(MAX_BATCHES).toBe(100);
  });

  it('logs a failed run with its code and the rows it did remove, beats nothing, and throws', async () => {
    const heartbeats = new Heartbeats();
    heartbeats.expect('wallet_challenge_prune', PRUNE_MAX_AGE_MS);
    const lines: string[] = [];
    let calls = 0;
    const down = Object.assign(new Error('connection refused at db.internal:5432'), {
      code: 'DB_UNAVAILABLE',
    });
    const prune = new RetentionPrune({
      deleteBatch: (batchSize) => {
        calls += 1;
        return calls === 1 ? Promise.resolve(batchSize) : Promise.reject(down);
      },
      event: 'wallet_challenge_prune_run',
      heartbeat: 'wallet_challenge_prune',
      log: (l) => lines.push(l),
      heartbeats,
      batchSize: 3,
    });
    await expect(prune.run(live())).rejects.toBe(down);
    expect(lines).toEqual([
      expect.stringMatching(
        /^event=wallet_challenge_prune_run_failed level=error removed=3 error=DB_UNAVAILABLE ms=\d+$/,
      ),
    ]);
    // The message, which names a host, stays out of the line.
    expect(lines[0]).not.toContain('db.internal');
    expect(heartbeats.state('wallet_challenge_prune').lastAt).toBeNull();
  });

  it('stops between batches when the worker is stopping', async () => {
    const stop = new AbortController();
    let calls = 0;
    const prune = new RetentionPrune({
      deleteBatch: (batchSize) => {
        calls += 1;
        stop.abort();
        return Promise.resolve(batchSize);
      },
      event: 'embed_session_prune_run',
      heartbeat: 'embed_session_prune',
      log: () => undefined,
      batchSize: 2,
    });
    await expect(prune.run(stop.signal)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('a prune that stops running shows stale in the deep health check and writes a warning', async () => {
    let now = 1_800_000_000_000;
    const clock = () => now;
    const heartbeats = new Heartbeats(clock);
    heartbeats.expect('embed_session_prune', PRUNE_MAX_AGE_MS);
    const prune = new RetentionPrune({
      deleteBatch: lapsed(1).deleteBatch,
      event: 'embed_session_prune_run',
      heartbeat: 'embed_session_prune',
      log: () => undefined,
      heartbeats,
      now: clock,
    });
    await prune.run(live());
    const health = new DeepHealth({ heartbeats, now: clock, cacheMs: 0 });
    let report = await health.check();
    expect(report.status).toBe('ok');
    expect(report.checks.embedSessionPrune.status).toBe('ok');
    expect(report.checks.walletChallengePrune.status).toBe('not_configured');

    // Three hours and a minute with no finished run.
    now += PRUNE_MAX_AGE_MS + 60_000;
    report = await health.check();
    expect(report.status).toBe('degraded');
    expect(report.checks.embedSessionPrune).toMatchObject({
      status: 'stale',
      ageSeconds: 10_860,
      maxAgeSeconds: 10_800,
    });
    const lines: string[] = [];
    await new HeartbeatWatch({ heartbeats, log: (l) => lines.push(l) }).runOnce();
    expect(lines).toEqual([
      'event=prune_heartbeat_stale level=warn prune=embed_session_prune lastAt=2027-01-15T08:00:00.000Z ageSeconds=10860 maxAgeSeconds=10800',
    ]);

    // The next run that finishes clears it.
    await prune.run(live());
    expect((await health.check()).checks.embedSessionPrune.status).toBe('ok');
  });
});

describe('the scheduled prunes', () => {
  it('run hourly, each at its own minute on its own queue, once per tick', () => {
    expect(WALLET_CHALLENGE_PRUNE_SCHEDULE).toEqual({
      task: WALLET_CHALLENGE_PRUNE_TASK,
      match: '17 * * * *',
      queue: 'prune:wallet_challenges',
      maxAttempts: 1,
    });
    expect(EMBED_SESSION_PRUNE_SCHEDULE).toEqual({
      task: EMBED_SESSION_PRUNE_TASK,
      match: '47 * * * *',
      queue: 'prune:embed_sessions',
      maxAttempts: 1,
    });
    expect(WALLET_CHALLENGE_PRUNE_TASK).toBe('wallet_challenges.prune');
    expect(EMBED_SESSION_PRUNE_TASK).toBe('embed_sessions.prune');
  });

  for (const [build, schedule, heartbeat, event] of [
    [
      walletChallengePruneTask,
      WALLET_CHALLENGE_PRUNE_SCHEDULE,
      'wallet_challenge_prune',
      'wallet_challenge_prune_run_failed',
    ],
    [
      embedSessionPruneTask,
      EMBED_SESSION_PRUNE_SCHEDULE,
      'embed_session_prune',
      'embed_session_prune_run_failed',
    ],
  ] as const) {
    it(`${schedule.task} prunes as the worker and beats ${heartbeat}`, async () => {
      const roles: (string | undefined)[] = [];
      const db = {
        unscoped: (_work: unknown, role?: string) => {
          roles.push(role);
          return Promise.reject(Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' }));
        },
      } as unknown as Database;
      const lines: string[] = [];
      const task = build(db, (l) => lines.push(l), new Heartbeats());
      expect(task.schedule).toBe(schedule);
      expect(task.heartbeat).toEqual({ name: heartbeat, maxAgeMs: PRUNE_MAX_AGE_MS });
      // Building it touches nothing; a tick deletes through the worker's login.
      expect(roles).toEqual([]);
      await expect(task.run(live())).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' });
      expect(roles).toEqual(['worker']);
      expect(lines).toEqual([expect.stringContaining(`event=${event} `)]);
      expect(lines[0]).not.toMatch(UUID);
    });
  }

  it('beat for three hours before they are stale', () => {
    expect(PRUNE_MAX_AGE_MS).toBe(3 * 60 * 60_000);
  });
});
