// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The retention prunes over a stand in delete: a run calls the database's
// prune in batches until one comes back short, stops at its batch limit,
// beats its heartbeat when it finishes, and logs how many rows went and
// nothing about which. A prune that stops beating shows stale in the deep
// health check. The same prunes over a real database are in
// src/db/retention-prunes.test.ts.

import { describe, expect, it } from 'vitest';

import type { Database } from '../src/db/index.js';
import { DeepHealth } from '../src/server/health.js';
import { HeartbeatWatch } from '../src/worker/alerts.js';
import { Heartbeats, PRUNE_HEARTBEATS, PRUNE_MAX_AGE_MS } from '../src/worker/heartbeat.js';
import {
  BATCH_SIZE,
  MAX_BATCHES,
  PRUNES,
  RetentionPrune,
  pruneTask,
  retentionPruneTasks,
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
    const lines: string[] = [];
    const health = new DeepHealth({
      heartbeats,
      now: clock,
      cacheMs: 0,
      log: (l) => lines.push(l),
    });
    let report = await health.check();
    expect(report.status).toBe('ok');
    expect(report.checks.prunes.embed_session_prune.status).toBe('ok');
    expect(Object.keys(report.checks.prunes)).toEqual([...PRUNE_HEARTBEATS]);
    for (const name of PRUNE_HEARTBEATS.filter((n) => n !== 'embed_session_prune')) {
      expect(report.checks.prunes[name].status, name).toBe('not_configured');
    }

    // Three hours and a minute with no finished run.
    now += PRUNE_MAX_AGE_MS + 60_000;
    report = await health.check();
    expect(report.status).toBe('degraded');
    expect(report.checks.prunes.embed_session_prune).toMatchObject({
      status: 'stale',
      ageSeconds: 10_860,
      maxAgeSeconds: 10_800,
    });
    expect(lines.at(-1)).toMatch(
      /^event=health_degraded level=warn .* stalePrunes=embed_session_prune$/,
    );
    lines.length = 0;
    await new HeartbeatWatch({ heartbeats, log: (l) => lines.push(l) }).runOnce();
    expect(lines).toEqual([
      'event=prune_heartbeat_stale level=warn prune=embed_session_prune lastAt=2027-01-15T08:00:00.000Z ageSeconds=10860 maxAgeSeconds=10800',
    ]);

    // The next run that finishes clears it.
    await prune.run(live());
    expect((await health.check()).checks.prunes.embed_session_prune.status).toBe('ok');
  });
});

describe('the scheduled prunes', () => {
  it('cover every table once an hour, each at its own minute, on its own queue, once per tick', () => {
    expect(
      PRUNES.map((p) => [p.schedule.task, p.schedule.match, p.schedule.queue, p.heartbeat]),
    ).toEqual([
      ['auth_challenges.prune', '7 * * * *', 'prune:auth_challenges', 'auth_challenge_prune'],
      [
        'wallet_challenges.prune',
        '17 * * * *',
        'prune:wallet_challenges',
        'wallet_challenge_prune',
      ],
      ['sessions.prune', '27 * * * *', 'prune:sessions', 'session_prune'],
      [
        'rate_limit_buckets.prune',
        '32 * * * *',
        'prune:rate_limit_buckets',
        'rate_limit_bucket_prune',
      ],
      ['security_events.prune', '37 * * * *', 'prune:security_events', 'security_event_prune'],
      ['embed_sessions.prune', '47 * * * *', 'prune:embed_sessions', 'embed_session_prune'],
      ['signing_requests.prune', '52 * * * *', 'prune:signing_requests', 'signing_request_prune'],
      ['idempotency_keys.prune', '57 * * * *', 'prune:idempotency_keys', 'idempotency_key_prune'],
    ]);
    for (const p of PRUNES) {
      expect(p.schedule.maxAttempts, p.schedule.task).toBe(1);
      expect(p.event, p.schedule.task).toBe(`${p.heartbeat}_run`);
    }
    // Every prune heartbeat has its prune, and the other way round.
    expect(PRUNES.map((p) => p.heartbeat)).toEqual([...PRUNE_HEARTBEATS]);
  });

  it('reads the rate limit buckets in batches of ten thousand, and every other table in the default', () => {
    expect(PRUNES.map((p) => [p.schedule.task, p.batchSize])).toEqual(
      PRUNES.map((p) => [
        p.schedule.task,
        p.schedule.task === 'rate_limit_buckets.prune' ? 10_000 : undefined,
      ]),
    );
  });

  for (const definition of PRUNES) {
    it(`${definition.schedule.task} prunes as the worker and beats ${definition.heartbeat}`, async () => {
      const roles: (string | undefined)[] = [];
      const db = {
        unscoped: (_work: unknown, role?: string) => {
          roles.push(role);
          return Promise.reject(Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' }));
        },
      } as unknown as Database;
      const lines: string[] = [];
      const task = pruneTask(definition, db, (l) => lines.push(l), new Heartbeats());
      expect(task.schedule).toBe(definition.schedule);
      expect(task.heartbeat).toEqual({ name: definition.heartbeat, maxAgeMs: PRUNE_MAX_AGE_MS });
      // Building it touches nothing; a tick deletes through the worker's login.
      expect(roles).toEqual([]);
      await expect(task.run(live())).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' });
      expect(roles).toEqual(['worker']);
      expect(lines).toEqual([expect.stringContaining(`event=${definition.event}_failed `)]);
      expect(lines[0]).not.toMatch(UUID);
    });
  }

  it('builds every prune for the worker role, in order', () => {
    const tasks = retentionPruneTasks({} as Database, () => undefined);
    expect(tasks.map((t) => t.schedule.task)).toEqual(PRUNES.map((p) => p.schedule.task));
  });

  it('beat for three hours before they are stale', () => {
    expect(PRUNE_MAX_AGE_MS).toBe(3 * 60 * 60_000);
  });
});
