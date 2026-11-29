// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A token bucket per key, held in this process only. It bounds extra work on
// a request that is already being refused, where a database call to share
// the count across instances would cost about what it saves. Each instance
// keeps its own, so the bound is per instance.

export interface LocalBudgetRule {
  /** The burst: how many takes a full bucket allows at once. */
  readonly capacity: number;
  readonly refillPerSecond: number;
  /** How many keys are held before the least recently used one is dropped. */
  readonly maxKeys: number;
}

export interface LocalBudget {
  /** Takes one token for the key; false when it has none left. */
  take(key: string): boolean;
}

interface Held {
  readonly tokens: number;
  readonly at: number;
}

export function createLocalBudget(
  rule: LocalBudgetRule,
  now: () => number = Date.now,
): LocalBudget {
  const held = new Map<string, Held>();
  return {
    take: (key) => {
      const at = now();
      const last = held.get(key);
      // A clock that steps back refills nothing rather than draining the bucket.
      const elapsed = last === undefined ? 0 : Math.max(at - last.at, 0);
      const tokens =
        last === undefined
          ? rule.capacity
          : Math.min(rule.capacity, last.tokens + (elapsed / 1000) * rule.refillPerSecond);
      const allowed = tokens >= 1;
      // Taken out and put back, so the map's order runs from least to most
      // recently used and a full map drops the key idle the longest.
      held.delete(key);
      if (held.size >= rule.maxKeys) {
        const oldest = held.keys().next().value;
        if (oldest !== undefined) held.delete(oldest);
      }
      held.set(key, { tokens: allowed ? tokens - 1 : tokens, at });
      return allowed;
    },
  };
}
