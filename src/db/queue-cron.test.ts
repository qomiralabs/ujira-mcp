// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The schedule as the queue library takes it: one job per tick, keyed by the
// task, on its own queue, with no backfill after a restart, and refused when
// it names a task with no handler.

import { describe, expect, it } from 'vitest';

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
