// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The in-process bucket: a burst, a refill by time, one bucket per key, and a
// bounded number of keys.

import { describe, expect, it } from 'vitest';

import { createLocalBudget } from '../src/auth/local-budget.js';

function budget(capacity = 2, refillPerSecond = 1, maxKeys = 100) {
  const clock = { now: 1_000_000 };
  const b = createLocalBudget({ capacity, refillPerSecond, maxKeys }, () => clock.now);
  return { clock, take: (key: string) => b.take(key) };
}

describe('a local budget', () => {
  it('allows its burst, then refuses until time refills it', () => {
    const { clock, take } = budget();
    expect([take('a'), take('a'), take('a')]).toEqual([true, true, false]);
    clock.now += 500;
    expect(take('a')).toBe(false);
    clock.now += 500;
    expect([take('a'), take('a')]).toEqual([true, false]);
    clock.now += 60_000;
    expect([take('a'), take('a'), take('a')]).toEqual([true, true, false]);
  });

  it('keeps one bucket per key', () => {
    const { take } = budget(1);
    expect([take('a'), take('a'), take('b')]).toEqual([true, false, true]);
  });

  it('refills nothing when the clock steps back', () => {
    const { clock, take } = budget(1);
    expect(take('a')).toBe(true);
    clock.now -= 10_000;
    expect(take('a')).toBe(false);
  });

  it('holds a bounded number of keys, dropping the one idle longest', () => {
    const { take } = budget(1, 1, 2);
    expect([take('a'), take('b')]).toEqual([true, true]);
    // Used again, so b is now the one idle longest.
    expect(take('a')).toBe(false);
    expect(take('c')).toBe(true);
    // b was dropped, so it starts full again, and drops a in turn.
    expect(take('b')).toBe(true);
    expect(take('c')).toBe(false);
    expect(take('a')).toBe(true);
  });
});
