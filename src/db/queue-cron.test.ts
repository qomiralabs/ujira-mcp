// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The schedule as the queue library takes it: one job per tick, keyed by the
// task, on its own queue, with no backfill after a restart, and refused when
// it names a task with no handler.

import { describe, expect, it } from 'vitest';

import {
  EMBED_SESSION_PRUNE_SCHEDULE,
  WALLET_CHALLENGE_PRUNE_SCHEDULE,
} from '../worker/retention-prunes.js';
import { cronItemsOf, type JobHandler } from './queue.js';

const noop: JobHandler = () => Promise.resolve();

describe('the schedule', () => {
  it('becomes one cron item per task, keyed by the task, with no backfill', () => {
    const [item, ...rest] = cronItemsOf(
      [{ task: 'payouts.reconcile', match: '*/2 * * * *', queue: 'reconcile', maxAttempts: 1 }],
      { 'payouts.reconcile': noop },
    );
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      task: 'payouts.reconcile',
      identifier: 'payouts.reconcile',
      options: {
        backfillPeriod: 0,
        maxAttempts: 1,
        queueName: 'reconcile',
        jobKey: 'payouts.reconcile',
        jobKeyMode: 'replace',
      },
    });
    // Every second minute and no other.
    const at = (min: number) => item?.match({ min, hour: 10, date: 28, month: 11, dow: 6 });
    expect([0, 1, 2, 3, 58, 59].map(at)).toEqual([true, false, true, false, true, false]);
  });

  it('runs each retention prune once an hour at its own minute, keyed by its task, with no backfill', () => {
    const items = cronItemsOf([WALLET_CHALLENGE_PRUNE_SCHEDULE, EMBED_SESSION_PRUNE_SCHEDULE], {
      'wallet_challenges.prune': noop,
      'embed_sessions.prune': noop,
    });
    expect(items.map((item) => [item.task, item.options])).toEqual([
      [
        'wallet_challenges.prune',
        expect.objectContaining({
          backfillPeriod: 0,
          maxAttempts: 1,
          queueName: 'prune:wallet_challenges',
          jobKey: 'wallet_challenges.prune',
          jobKeyMode: 'replace',
        }),
      ],
      [
        'embed_sessions.prune',
        expect.objectContaining({
          backfillPeriod: 0,
          maxAttempts: 1,
          queueName: 'prune:embed_sessions',
          jobKey: 'embed_sessions.prune',
          jobKeyMode: 'replace',
        }),
      ],
    ]);
    // The minutes that match at three hours of the day, which are the same.
    const minutes = (index: number) =>
      Array.from({ length: 60 }, (_, min) => min).filter((min) =>
        [0, 13, 23].every((hour) =>
          items[index]?.match({ min, hour, date: 29, month: 11, dow: 0 }),
        ),
      );
    expect(minutes(0)).toEqual([17]);
    expect(minutes(1)).toEqual([47]);
  });

  it('refuses a scheduled task that has no handler', () => {
    expect(() =>
      cronItemsOf(
        [{ task: 'payouts.reconcile', match: '* * * * *', queue: 'q', maxAttempts: 1 }],
        {},
      ),
    ).toThrow('the scheduled task payouts.reconcile has no handler');
  });

  it('is empty when nothing is scheduled', () => {
    expect(cronItemsOf([], {})).toEqual([]);
  });
});
