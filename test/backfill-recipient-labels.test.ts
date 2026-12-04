// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The backfill command's arguments and refusals, which need no database.

import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { backfillOptions, runBackfillCommand } from '../src/server/backfill-recipient-labels.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    output: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
  };
}

describe('db:backfill-recipient-labels', () => {
  it('reads its options', () => {
    expect(backfillOptions([])).toEqual({ mode: 'run' });
    expect(backfillOptions(['--dry-run'])).toEqual({ mode: 'dry-run' });
    expect(backfillOptions(['--verify', '--batch-size', '50'])).toEqual({
      mode: 'verify',
      batchSize: 50,
    });
    expect(
      backfillOptions(['--batch-size', '1000', '--max-batches', '3', '--pause-ms', '250']),
    ).toEqual({ mode: 'run', batchSize: 1000, maxBatches: 3, pauseMs: 250 });
  });

  it.each([
    [['--dry-run', '--verify']],
    [['--batch-size', '0']],
    [['--batch-size', '1001']],
    [['--batch-size', 'ten']],
    [['--pause-ms', '-1']],
    [['--max-batches', '1.5']],
    [['--what']],
    [['positional']],
  ])('refuses %j with its usage and exit 2', async (argv) => {
    expect(backfillOptions(argv)).toBeUndefined();
    const c = capture();
    expect(await runBackfillCommand(argv, {}, c.output)).toBe(2);
    expect(c.err[0]).toMatch(/^usage: db:backfill-recipient-labels/);
  });

  it('refuses to run without the keys the server has, naming them and never a value', async () => {
    const kek = randomBytes(32).toString('base64');
    const c = capture();
    expect(await runBackfillCommand([], {}, c.output)).toBe(1);
    expect(c.err).toEqual([
      expect.stringContaining('the label backfill needs UJIRA_KEY_ENCRYPTION_KEY') as unknown,
    ]);
    const d = capture();
    expect(await runBackfillCommand([], { UJIRA_KEY_ENCRYPTION_KEY: kek }, d.output)).toBe(1);
    expect(d.err[0]).toContain('the label backfill needs UJIRA_LABEL_HASH_KEY');
    expect(d.err.join(' ')).not.toContain(kek.slice(0, 12));
  });

  it('refuses a database setting it cannot use, by name, before connecting', async () => {
    const c = capture();
    const code = await runBackfillCommand(
      ['--dry-run'],
      {
        UJIRA_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        UJIRA_LABEL_HASH_KEY: `1:${randomBytes(32).toString('base64')}`,
      },
      c.output,
    );
    expect(code).toBe(1);
    expect(c.err[0]).toMatch(/^label backfill: .*UJIRA_DB_/);
  });
});
