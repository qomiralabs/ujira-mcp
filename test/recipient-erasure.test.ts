// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The erasure service, the replay input it reads and the operator command,
// with the repository stood in for. What the repository does to the rows is
// in src/db/repositories/erasure.test.ts and test/recipient-erasure.db.test.ts.

import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  Database,
  ErasureCounts,
  ErasureOutcome,
  ErasureRequest,
  LedgerCursor,
  LedgerEntry,
  ProjectContext,
  RecipientErasure,
} from '../src/db/index.js';
import {
  createRecipientErasureService,
  ERASED_EVENT,
  ErasureError,
  ledgerLine,
  parseReplayLines,
  ReplayInputError,
  type RecipientErasureService,
} from '../src/identity/erasure.js';
import { jsonLog, logRecord } from '../src/log.js';
import { runErasure, USAGE, type ErasureDeps } from '../src/server/erasure-cli.js';

const repository = vi.hoisted(() => ({
  outcomes: [] as ErasureOutcome[],
  requests: [] as { tenant: unknown; request: ErasureRequest }[],
  pages: [] as LedgerEntry[][],
  cursors: [] as (LedgerCursor | undefined)[],
}));

vi.mock('../src/db/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/index.js')>();
  return {
    ...actual,
    recipientErasures: {
      ...actual.recipientErasures,
      erase: (tx: unknown, request: ErasureRequest) => {
        repository.requests.push({ tenant: tx, request });
        const next = repository.outcomes.shift();
        if (next === undefined) throw new Error('no outcome queued');
        return Promise.resolve(next);
      },
    },
    erasureLedger: {
      page: (_tx: unknown, after: LedgerCursor | undefined) => {
        repository.cursors.push(after);
        return Promise.resolve(repository.pages.shift() ?? []);
      },
    },
  };
});

const TENANT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const NOW = new Date('2026-12-04T09:00:00.000Z');

const COUNTS: ErasureCounts = {
  emails: 1,
  payoutMethods: 2,
  walletChallenges: 3,
  signingRequests: 1,
  embedSessions: 1,
  identityChecks: 0,
  storedAnswers: 2,
  consoleEntries: 0,
  consoleReceipts: 0,
};

function erasure(recipientId = randomUUID()): RecipientErasure {
  return {
    id: randomUUID(),
    projectId: TENANT.projectId,
    recipientId,
    requestedBy: 'principal',
    actor: { kind: 'member', id: randomUUID() },
    erasedAt: NOW,
  };
}

// Each transaction hands the work the tenant it was opened for, so a test can
// see which tenant every call ran under.
function fakeDatabase(): Database {
  return {
    tenant: (context: ProjectContext) => ({
      transaction: (work: (tx: never) => Promise<unknown>) => work(context as never),
    }),
    unscoped: (work: (tx: never) => Promise<unknown>, role?: string) => work(role as never),
  } as unknown as Database;
}

beforeEach(() => {
  repository.outcomes.length = 0;
  repository.requests.length = 0;
  repository.pages.length = 0;
  repository.cursors.length = 0;
});

describe('the erasure service', () => {
  it('erases under the tenant it was asked for, and logs ids and counts only', async () => {
    const lines: string[] = [];
    const service = createRecipientErasureService({
      db: fakeDatabase(),
      log: (l) => lines.push(l),
    });
    const done = erasure();
    repository.outcomes.push({ kind: 'erased', erasure: done, removed: COUNTS });
    const actor = { kind: 'member' as const, id: randomUUID() };
    const result = await service.erase(
      TENANT,
      { recipientId: done.recipientId, actor, requestedBy: 'principal' },
      'req-1',
    );
    expect(result).toEqual({ erasure: done, alreadyErased: false, removed: COUNTS });
    expect(repository.requests).toEqual([
      {
        tenant: TENANT,
        request: { recipientId: done.recipientId, requestedBy: 'principal', actor },
      },
    ]);
    expect(lines).toHaveLength(1);
    const record = logRecord(lines[0] ?? '', 'test', NOW);
    expect(record).toMatchObject({
      event: ERASED_EVENT,
      principalId: TENANT.principalId,
      projectId: TENANT.projectId,
      recipientId: done.recipientId,
      erasureId: done.id,
      requestedBy: 'principal',
      payoutMethods: 2,
    });
  });

  it('answers with the first erasure, and logs nothing, when the recipient was erased before', async () => {
    const lines: string[] = [];
    const service = createRecipientErasureService({
      db: fakeDatabase(),
      log: (l) => lines.push(l),
    });
    const first = erasure();
    repository.outcomes.push({ kind: 'already_erased', erasure: first });
    const result = await service.erase(
      TENANT,
      { recipientId: first.recipientId, actor: { kind: 'system' }, requestedBy: 'operator' },
      'req-2',
    );
    expect(result).toEqual({ erasure: first, alreadyErased: true, removed: null });
    expect(lines).toEqual([]);
  });

  it('refuses a recipient the tenant does not hold', async () => {
    const service = createRecipientErasureService({ db: fakeDatabase() });
    repository.outcomes.push({ kind: 'not_found' });
    const refused = service.erase(
      TENANT,
      { recipientId: randomUUID(), actor: { kind: 'system' }, requestedBy: 'operator' },
      'req-3',
    );
    await expect(refused).rejects.toBeInstanceOf(ErasureError);
  });

  it('reads the ledger as the worker, outside any tenant', async () => {
    const service = createRecipientErasureService({ db: fakeDatabase() });
    const entry: LedgerEntry = {
      ...TENANT,
      erasureId: randomUUID(),
      recipientId: randomUUID(),
      erasedAt: NOW,
    };
    repository.pages.push([entry]);
    expect(await service.ledger(undefined, 10)).toEqual([entry]);
  });

  it('replays each record under its own tenant as a restore, and counts what it found', async () => {
    const lines: string[] = [];
    const service = createRecipientErasureService({
      db: fakeDatabase(),
      log: (l) => lines.push(l),
    });
    const other: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
    const records = [
      { ...TENANT, recipientId: randomUUID() },
      { ...other, recipientId: randomUUID() },
      { ...TENANT, recipientId: randomUUID() },
    ];
    repository.outcomes.push(
      { kind: 'erased', erasure: erasure(records[0]?.recipientId), removed: COUNTS },
      { kind: 'already_erased', erasure: erasure(records[1]?.recipientId) },
      { kind: 'not_found' },
    );
    const report = await service.replay(records, 'replay-1');
    expect(report).toEqual({ applied: 1, alreadyErased: 1, absent: 1 });
    expect(repository.requests.map((r) => r.tenant)).toEqual([TENANT, other, TENANT]);
    for (const { request } of repository.requests) {
      expect(request.requestedBy).toBe('restore');
      expect(request.actor).toEqual({ kind: 'system' });
    }
    expect(lines.map((l) => l.split(' ')[0])).toEqual([
      `event=${ERASED_EVENT}`,
      'event=recipient_erasure_replay',
    ]);
  });
});

describe('the erasure log line', () => {
  it('keeps the ids a replay needs through the sink, and nothing personal', async () => {
    const written: string[] = [];
    const log = jsonLog({ write: (json) => written.push(json), service: 'test', now: () => NOW });
    const service = createRecipientErasureService({ db: fakeDatabase(), log });
    const done = erasure();
    repository.outcomes.push({ kind: 'erased', erasure: done, removed: COUNTS });
    await service.erase(
      TENANT,
      { recipientId: done.recipientId, actor: { kind: 'system' }, requestedBy: 'operator' },
      'req-4',
    );
    expect(written).toHaveLength(1);
    // The sink's own JSON is what a replay reads back.
    const parsed = parseReplayLines(written.join('\n'));
    expect(parsed.records).toEqual([{ ...TENANT, recipientId: done.recipientId }]);
  });
});

describe('replay input', () => {
  const record = () => ({ ...TENANT, recipientId: randomUUID() });

  it('reads ledger lines and erasure log records, and skips every other line', () => {
    const fromLedger = record();
    const fromLog = record();
    const text = [
      JSON.stringify({ ...fromLedger, erasureId: randomUUID(), erasedAt: NOW.toISOString() }),
      '',
      JSON.stringify({ event: ERASED_EVENT, level: 'info', ...fromLog, emails: 1 }),
      JSON.stringify({ event: 'payout_requested', ...record() }),
      'plain text a log can hold',
      '[1, 2]',
      'null',
    ].join('\r\n');
    const parsed = parseReplayLines(text);
    expect(parsed.records).toEqual([fromLedger, fromLog]);
    expect(parsed.skipped).toBe(4);
  });

  it('applies one recipient named twice once', () => {
    const one = record();
    const parsed = parseReplayLines(`${JSON.stringify(one)}\n${JSON.stringify(one)}\n`);
    expect(parsed.records).toEqual([one]);
  });

  it('stops on an erasure record that does not hold three ids, naming only its line', () => {
    const broken = JSON.stringify({ event: ERASED_EVENT, principalId: 'Ada Lovelace' });
    let caught: unknown;
    try {
      parseReplayLines(`${JSON.stringify(record())}\n${broken}`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayInputError);
    expect((caught as ReplayInputError).line).toBe(2);
    expect((caught as Error).message).not.toContain('Ada');
  });

  it('writes a ledger entry as a line it reads back', () => {
    const entry: LedgerEntry = {
      ...TENANT,
      erasureId: randomUUID(),
      recipientId: randomUUID(),
      erasedAt: NOW,
    };
    const line = ledgerLine(entry);
    expect(JSON.parse(line)).toEqual({
      ...TENANT,
      recipientId: entry.recipientId,
      erasureId: entry.erasureId,
      erasedAt: NOW.toISOString(),
    });
    expect(parseReplayLines(line).records).toEqual([{ ...TENANT, recipientId: entry.recipientId }]);
  });
});

describe('the erasure command', () => {
  function run(argv: readonly string[], service: Partial<RecipientErasureService>, files = {}) {
    const out: string[] = [];
    const err: string[] = [];
    let opened = 0;
    let closed = 0;
    const deps: ErasureDeps = {
      open: () => {
        opened += 1;
        return {
          service: {
            erase: () => Promise.reject(new Error('not expected')),
            ledger: () => Promise.resolve([]),
            replay: () => Promise.reject(new Error('not expected')),
            ...service,
          },
          close: () => {
            closed += 1;
            return Promise.resolve();
          },
        };
      },
      readText: (path) => {
        const text = (files as Record<string, string>)[path];
        return text === undefined
          ? Promise.reject(new Error(`ENOENT ${path}`))
          : Promise.resolve(text);
      },
    };
    return {
      result: runErasure(argv, {}, { out: (l) => out.push(l), err: (l) => err.push(l) }, deps),
      out,
      err,
      counts: () => ({ opened, closed }),
    };
  }

  it('erases one recipient as an operator and prints ids and counts', async () => {
    const recipientId = randomUUID();
    const done = erasure(recipientId);
    const asked: unknown[] = [];
    const call = run(
      [
        'erase',
        '--principal',
        TENANT.principalId,
        '--project',
        TENANT.projectId,
        '--recipient',
        recipientId,
      ],
      {
        erase: (context, input) => {
          asked.push({ context, input });
          return Promise.resolve({ erasure: done, alreadyErased: false, removed: COUNTS });
        },
      },
    );
    expect(await call.result).toBe(0);
    expect(asked).toEqual([
      {
        context: TENANT,
        input: { recipientId, actor: { kind: 'system' }, requestedBy: 'operator' },
      },
    ]);
    expect(JSON.parse(call.out[0] ?? '{}')).toEqual({
      erasureId: done.id,
      recipientId,
      erasedAt: NOW.toISOString(),
      alreadyErased: false,
      removed: COUNTS,
    });
    expect(call.counts()).toEqual({ opened: 1, closed: 1 });
  });

  it('refuses an id that is not one, before opening anything', async () => {
    const call = run(
      ['erase', '--principal', 'x', '--project', TENANT.projectId, '--recipient', randomUUID()],
      {},
    );
    expect(await call.result).toBe(2);
    expect(call.err).toEqual(['erasure: --principal must be an id']);
    expect(call.counts().opened).toBe(0);
  });

  it('prints usage for an unknown command or option', async () => {
    for (const argv of [[], ['forget'], ['erase', '--name', 'Ada']]) {
      const call = run(argv, {});
      expect(await call.result).toBe(2);
      expect(call.err).toEqual([USAGE]);
    }
  });

  it('says only what it chose to say about a failure', async () => {
    const call = run(
      [
        'erase',
        '--principal',
        TENANT.principalId,
        '--project',
        TENANT.projectId,
        '--recipient',
        randomUUID(),
      ],
      {
        erase: () =>
          Promise.reject(
            Object.assign(new Error('duplicate key (label)=(Ada Lovelace)'), { code: '23505' }),
          ),
      },
    );
    expect(await call.result).toBe(1);
    expect(call.err).toEqual(['erasure: Error 23505']);
    expect(call.counts().closed).toBe(1);
  });

  it('exports the ledger page by page, from where it is asked to start', async () => {
    const entries = Array.from({ length: 1001 }, (_, i) => ({
      ...TENANT,
      erasureId: randomUUID(),
      recipientId: randomUUID(),
      erasedAt: new Date(NOW.getTime() + i),
    }));
    const pages = [entries.slice(0, 1000), entries.slice(1000)];
    const cursors: (LedgerCursor | undefined)[] = [];
    const start = { time: NOW.toISOString(), id: randomUUID() };
    const call = run(['export', '--after-time', start.time, '--after-id', start.id], {
      ledger: (after) => {
        cursors.push(after);
        return Promise.resolve(pages.shift() ?? []);
      },
    });
    expect(await call.result).toBe(0);
    expect(call.out).toHaveLength(1001);
    expect(cursors).toEqual([
      { erasedAt: NOW, erasureId: start.id },
      { erasedAt: entries[999]?.erasedAt, erasureId: entries[999]?.erasureId },
    ]);
    expect(call.err).toEqual(['erasure: exported 1001 erasures']);
  });

  it('refuses half a starting point', async () => {
    const call = run(['export', '--after-time', NOW.toISOString()], {});
    expect(await call.result).toBe(2);
    const bad = run(['export', '--after-time', 'yesterday', '--after-id', randomUUID()], {});
    expect(await bad.result).toBe(2);
    const badId = run(['export', '--after-time', NOW.toISOString(), '--after-id', 'x'], {});
    expect(await badId.result).toBe(2);
  });

  it('replays a file and reports what it applied and skipped', async () => {
    const one = { ...TENANT, recipientId: randomUUID() };
    const replayed: unknown[] = [];
    const call = run(
      ['replay', '--file', 'ledger.jsonl'],
      {
        replay: (records) => {
          replayed.push(...records);
          return Promise.resolve({ applied: 1, alreadyErased: 0, absent: 0 });
        },
      },
      { 'ledger.jsonl': `${JSON.stringify(one)}\nnot json\n` },
    );
    expect(await call.result).toBe(0);
    expect(replayed).toEqual([one]);
    expect(JSON.parse(call.out[0] ?? '{}')).toEqual({
      applied: 1,
      alreadyErased: 0,
      absent: 0,
      records: 1,
      skipped: 1,
    });
  });

  it('needs a file to replay, and stops on a bad record before opening anything', async () => {
    const none = run(['replay'], {});
    expect(await none.result).toBe(2);
    const broken = run(
      ['replay', '--file', 'bad.jsonl'],
      {},
      { 'bad.jsonl': '{"event":"recipient_erased"}' },
    );
    expect(await broken.result).toBe(1);
    expect(broken.err).toEqual(['erasure: line 1 is not an erasure record']);
    expect(broken.counts().opened).toBe(0);
  });
});
