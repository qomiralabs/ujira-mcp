// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The schedule as the queue library takes it: one job per tick, keyed by the
// task, on its own queue, with no backfill after a restart, and refused when
// it names a task with no handler.

import { describe, expect, it } from 'vitest';

import { PRUNES } from '../worker/retention-prunes.js';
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
    const schedules = PRUNES.map((p) => p.schedule);
    const items = cronItemsOf(
      schedules,
      Object.fromEntries(schedules.map((s): [string, JobHandler] => [s.task, noop])),
    );
    expect(
      items.map((item) => ({
        task: item.task,
        backfillPeriod: item.options.backfillPeriod,
        maxAttempts: item.options.maxAttempts,
        queueName: item.options.queueName,
        jobKey: item.options.jobKey,
        jobKeyMode: item.options.jobKeyMode,
      })),
    ).toEqual(
      schedules.map((s) => ({
        task: s.task,
        backfillPeriod: 0,
        maxAttempts: 1,
        queueName: s.queue,
        jobKey: s.task,
        jobKeyMode: 'replace',
      })),
    );
    // The minutes that match at three hours of the day, which are the same.
    const minutes = items.map((item) =>
      Array.from({ length: 60 }, (_, min) => min).filter((min) =>
        [0, 13, 23].every((hour) => item.match({ min, hour, date: 29, month: 11, dow: 0 })),
      ),
    );
    expect(minutes).toEqual([[7], [17], [27], [32], [37], [47], [52], [57]]);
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
