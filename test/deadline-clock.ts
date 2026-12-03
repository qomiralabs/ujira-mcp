// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Chain calls are bounded by AbortSignal.timeout, which runs on Node's own
// timer where fake timers do not reach, and the database tests need real
// timers for the driver anyway. So a deadline test swaps the signal for one
// that aborts only when the test moves this clock past it, and a "slow" chain
// call is one that moves the clock while it runs.

import { vi } from 'vitest';

export interface DeadlineClock {
  /** Moves the clock on, aborting every signal whose deadline is now behind it. */
  advance(ms: number): void;
  /** Puts the real AbortSignal.timeout back. */
  restore(): void;
}

export function deadlineClock(): DeadlineClock {
  let now = 0;
  const pending: { at: number; controller: AbortController }[] = [];
  const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    pending.push({ at: now + ms, controller });
    return controller.signal;
  });
  return {
    advance(ms) {
      now += ms;
      for (const { at, controller } of pending) {
        if (at <= now && !controller.signal.aborted) {
          controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
        }
      }
    },
    restore() {
      spy.mockRestore();
    },
  };
}
