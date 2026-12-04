// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The arithmetic and the argument handling of the database spike. No
// database is reached here; spike-run.test.ts runs it against one.

import { describe, expect, it } from 'vitest';

import { CONNECTION_BUDGET } from './config.js';
import {
  CONNECT_SAMPLES,
  connectSamplesFor,
  DEFAULT_SAMPLES,
  formatConnections,
  formatSummary,
  main,
  parseSamples,
  percentile,
  summarise,
} from './spike-cli.js';

describe('connectSamplesFor', () => {
  it('opens no more fresh connections than samples, and never more than the cap', () => {
    expect(connectSamplesFor(5)).toBe(5);
    expect(connectSamplesFor(CONNECT_SAMPLES)).toBe(CONNECT_SAMPLES);
    expect(connectSamplesFor(DEFAULT_SAMPLES)).toBe(CONNECT_SAMPLES);
    expect(CONNECT_SAMPLES).toBeLessThan(DEFAULT_SAMPLES);
  });
});

describe('formatConnections', () => {
  it('names our logins in order, sums every other login, and states the budget', () => {
    const line = formatConnections(103, [
      { login: 'ujira_worker', connections: 7 },
      { login: 'render_monitor', connections: 2 },
      { login: 'ujira_app', connections: 3 },
      { login: '', connections: 1 },
    ]);
    expect(line).toBe(
      `spike: connections max_connections=103 budget=${String(CONNECTION_BUDGET.reservedForUs)} in_use=13 ujira_app=3 ujira_worker=7 other=3`,
    );
    expect(line).not.toContain('render_monitor');
  });

  it('never names a login that only looks like ours', () => {
    const line = formatConnections(100, [{ login: 'ujira_app; drop', connections: 1 }]);
    expect(line).toContain('other=1');
    expect(line).not.toContain('drop');
  });
});

describe('percentile', () => {
  it('takes the nearest rank, never an interpolated value', () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 50)).toBe(5);
    expect(percentile(sorted, 95)).toBe(10);
    expect(percentile(sorted, 100)).toBe(10);
    expect(percentile(sorted, 10)).toBe(1);
  });

  it('handles one sample', () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 95)).toBe(7);
  });

  it('refuses an empty list or a rank outside (0, 100]', () => {
    expect(() => percentile([], 50)).toThrow(RangeError);
    expect(() => percentile([1], 0)).toThrow(RangeError);
    expect(() => percentile([1], 101)).toThrow(RangeError);
  });
});

describe('summarise', () => {
  it('sorts a copy and leaves the samples as they were', () => {
    const samples = [9, 1, 5, 3, 7];
    expect(summarise(samples)).toEqual({ n: 5, p50: 5, p95: 9, max: 9 });
    expect(samples).toEqual([9, 1, 5, 3, 7]);
  });

  it('prints milliseconds to two places', () => {
    expect(formatSummary({ n: 3, p50: 1.234, p95: 2, max: 10.5 })).toBe(
      'p50=1.23ms p95=2.00ms max=10.50ms n=3',
    );
  });
});

describe('parseSamples', () => {
  it('defaults when no flag is given', () => {
    expect(parseSamples([])).toBe(DEFAULT_SAMPLES);
  });

  it('reads --samples N', () => {
    expect(parseSamples(['--samples', '50'])).toBe(50);
  });

  it.each([
    [['--samples']],
    [['--samples', '0']],
    [['--samples', '1.5']],
    [['--samples', '-3']],
    [['--samples', '100000']],
    [['--count', '5']],
    [['--samples', '5', 'extra']],
  ])('refuses %j', (argv) => {
    expect(typeof parseSamples(argv)).toBe('string');
  });
});

describe('main', () => {
  it('refuses bad arguments before reading any configuration', async () => {
    const errors: string[] = [];
    const code = await main(
      ['--samples', 'many'],
      {},
      { out: () => undefined, err: (line) => errors.push(line) },
    );
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('sample count');
  });

  it('reports a configuration error by variable, never by value', async () => {
    const errors: string[] = [];
    const code = await main(
      [],
      {
        UJIRA_DB_APP_URL: 'postgresql://ujira_app:hunter2@db.example:6432/ujira',
        UJIRA_DB_WORKER_URL: 'postgresql://ujira_worker:hunter2@db.example:6432/ujira',
        UJIRA_DB_MIGRATOR_URL: 'postgresql://ujira_migrator:hunter2@db.example:5432/ujira',
      },
      { out: () => undefined, err: (line) => errors.push(line) },
    );
    expect(code).toBe(1);
    const printed = errors.join('\n');
    expect(printed).toContain('UJIRA_DB_WORKER_URL must not use the transaction pooler port 6432');
    expect(printed).not.toContain('hunter2');
    expect(printed).not.toContain('db.example');
  });
});
