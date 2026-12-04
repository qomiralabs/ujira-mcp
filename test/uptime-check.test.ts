// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The uptime check: what counts as down or degraded in the health answers,
// that a change of state needs two answers that agree, and that an incident
// is opened, commented on and closed against fake answers and a fake issue
// tracker, and through the GitHub API against a fake fetch.

import { describe, expect, it } from 'vitest';

import {
  CONFIRM_DELAY_MS,
  DEFAULT_TARGET,
  REMINDER_MS,
  assessAnswers,
  ask,
  decide,
  gitHubTracker,
  judgeDeep,
  judgeShallow,
  needsSecondLook,
  parseSilence,
  parseTarget,
  readState,
  run,
  signature,
  summary,
  trimAnswer,
  writeState,
  type Answer,
  type Assessment,
  type Incident,
  type IncidentTracker,
  type RunOptions,
} from '../scripts/uptime-check.js';

const prune = (status: string) => ({ status, lastAt: null, ageSeconds: 405, maxAgeSeconds: 10800 });

function deepBody(
  status: string,
  overrides: Record<string, unknown> = {},
  prunes: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    status,
    checkedAt: '2026-12-01T20:24:25.630Z',
    checks: {
      database: { status: 'ok', ms: 242 },
      rpc: { status: 'ok', ms: 62, latestLedger: 6026603 },
      worker: { status: 'not_configured', lastAt: null, ageSeconds: null, maxAgeSeconds: null },
      reconcile: {
        status: 'ok',
        lastAt: '2026-12-01T20:24:00.842Z',
        ageSeconds: 24,
        maxAgeSeconds: 360,
      },
      prunes: { auth_challenge_prune: prune('ok'), session_prune: prune('ok'), ...prunes },
      ...overrides,
    },
  });
}

const json = (status: number, body: string): Answer => ({ kind: 'answer', status, body });
const SHALLOW_OK = json(200, '{"status":"ok"}');
const DEEP_OK = json(200, deepBody('ok'));
const RECONCILE_STALE = json(
  200,
  deepBody('degraded', {
    reconcile: { status: 'stale', lastAt: null, ageSeconds: 900, maxAgeSeconds: 360 },
  }),
);
const DATABASE_DOWN = json(
  503,
  deepBody('down', { database: { status: 'failing', ms: 2000, code: 'ECONNREFUSED' } }),
);
const BAD_GATEWAY = json(502, '<html><body>Application failed to respond</body></html>');

const AT = '2026-12-01T04:10:00.000Z';

describe('what counts as down or degraded', () => {
  it('passes the live answer, where the worker is not configured', () => {
    const a = assessAnswers(AT, SHALLOW_OK, DEEP_OK);
    expect(a).toEqual({ at: AT, health: 'ok', failures: [] });
  });

  it('is degraded when the reconcile sweep is stale', () => {
    const a = assessAnswers(AT, SHALLOW_OK, RECONCILE_STALE);
    expect(a.health).toBe('degraded');
    expect(a.failures).toHaveLength(1);
    expect(a.failures[0]?.check).toBe('/healthz/deep');
    expect(a.failures[0]?.reasons).toEqual(['status degraded', 'reconcile stale']);
  });

  it('is degraded when a prune is stale, naming the prune', () => {
    const deep = json(200, deepBody('degraded', {}, { session_prune: prune('stale') }));
    expect(judgeDeep(deep)).toEqual({
      reasons: ['status degraded', 'session_prune stale'],
      down: false,
    });
  });

  it('is degraded when the newest backup is stale, naming the backup', () => {
    const backup = (status: string) => ({
      status,
      lastAt: '2026-11-30T03:17:00.000Z',
      ageSeconds: 147_000,
      maxAgeSeconds: 93_600,
    });
    const stale = json(200, deepBody('degraded', { backup: backup('stale') }));
    expect(judgeDeep(stale)).toEqual({ reasons: ['status degraded', 'backup stale'], down: false });
    expect(assessAnswers(AT, SHALLOW_OK, stale).health).toBe('degraded');
    const failing = json(
      200,
      deepBody('degraded', { backup: { ...backup('failing'), code: 'ECONNRESET' } }),
    );
    expect(judgeDeep(failing).reasons).toEqual(['status degraded', 'backup failing (ECONNRESET)']);
    expect(judgeDeep(json(200, deepBody('ok', { backup: backup('ok') }))).reasons).toEqual([]);
    expect(
      judgeDeep(json(200, deepBody('ok', { backup: backup('not_configured') }))).reasons,
    ).toEqual([]);
    // A server from before the backup part answers without one, and passes.
    expect(judgeDeep(DEEP_OK).reasons).toEqual([]);
  });

  it('is degraded when the chain RPC fails, with its code', () => {
    const deep = json(200, deepBody('degraded', { rpc: { status: 'failing', code: 'TIMEOUT' } }));
    expect(assessAnswers(AT, SHALLOW_OK, deep).health).toBe('degraded');
    expect(judgeDeep(deep).reasons).toEqual(['status degraded', 'rpc failing (TIMEOUT)']);
  });

  it('is down when the database fails and the deep check answers 503', () => {
    const a = assessAnswers(AT, SHALLOW_OK, DATABASE_DOWN);
    expect(a.health).toBe('down');
    expect(a.failures[0]?.reasons).toEqual([
      'HTTP 503',
      'status down',
      'database failing (ECONNREFUSED)',
    ]);
  });

  it('is down when /healthz does not answer 200, and names only the status for an HTML page', () => {
    const a = assessAnswers(AT, BAD_GATEWAY, BAD_GATEWAY);
    expect(a.health).toBe('down');
    expect(a.failures.map((f) => [f.check, f.reasons])).toEqual([
      ['/healthz', ['HTTP 502']],
      ['/healthz/deep', ['HTTP 502']],
    ]);
  });

  it('is down when the service does not answer at all', () => {
    const timeout: Answer = { kind: 'error', code: 'timeout' };
    const a = assessAnswers(AT, timeout, timeout);
    expect(a.health).toBe('down');
    expect(a.failures[0]?.answer).toBe('no answer: timeout');
  });

  it('is degraded when only the deep check is unreachable', () => {
    const a = assessAnswers(AT, SHALLOW_OK, { kind: 'error', code: 'ECONNRESET' });
    expect(a.health).toBe('degraded');
  });

  it('fails a 200 that is not JSON or not ok', () => {
    expect(judgeShallow(json(200, '<html></html>'))).toEqual(['the answer is not JSON']);
    expect(judgeShallow(json(200, '{"status":"starting"}'))).toEqual(['status starting']);
    expect(judgeDeep(json(200, 'nope')).reasons).toEqual(['the answer is not JSON']);
  });

  it('flags a stale part even when the overall status says ok, and a missing checks object', () => {
    const lying = json(
      200,
      deepBody('ok', { worker: { status: 'stale', lastAt: null, ageSeconds: 120 } }),
    );
    expect(judgeDeep(lying).reasons).toEqual(['worker stale']);
    expect(judgeDeep(json(200, '{"status":"ok"}')).reasons).toEqual(['the answer has no checks']);
    const noPrunes = JSON.parse(deepBody('ok')) as { checks: Record<string, unknown> };
    delete noPrunes.checks['prunes'];
    delete noPrunes.checks['rpc'];
    expect(judgeDeep(json(200, JSON.stringify(noPrunes))).reasons).toEqual([
      'rpc missing',
      'prunes missing',
    ]);
  });

  it('never copies an odd word from the answer into a reason', () => {
    const odd = json(200, JSON.stringify({ status: '| <b>x</b> `y`', checks: {} }));
    expect(judgeDeep(odd).reasons[0]).toBe('status unexpected value');
  });
});

describe('the answer in a public issue', () => {
  it('drops backticks and control characters and keeps the status', () => {
    expect(trimAnswer(json(502, 'bad ```gateway```\u0007\nnext'))).toBe(
      "HTTP 502\nbad '''gateway''' \nnext",
    );
  });

  it('redacts a URL credential, a secret seed and a long token', () => {
    const seed = `S${'A'.repeat(55)}`;
    const text = trimAnswer(
      json(500, `postgres://app:hunter2@db/x seed ${seed} token ${'z'.repeat(60)}`),
    );
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain(seed);
    expect(text).not.toContain('z'.repeat(60));
    expect(text).toContain('://[redacted]@');
  });

  it('trims a long answer', () => {
    const text = trimAnswer(json(200, 'a '.repeat(3000)));
    expect(text.length).toBeLessThan(2_100);
    expect(text.endsWith('... (trimmed)')).toBe(true);
  });
});

const ok = (at: string): Assessment => ({ at, health: 'ok', failures: [] });
const down = (at: string): Assessment => assessAnswers(at, BAD_GATEWAY, BAD_GATEWAY);
const degraded = (at: string): Assessment => assessAnswers(at, SHALLOW_OK, RECONCILE_STALE);

function incidentFor(a: Assessment | null, noticedAt = AT): Incident {
  const state = a === null ? null : { signature: signature(a), noticedAt };
  return {
    number: 7,
    createdAt: AT,
    body: state === null ? 'edited by a person' : writeState('report', state),
    state,
  };
}

describe('the decision', () => {
  const now = Date.parse(AT);

  it('takes a second look only when the first would change the state', () => {
    expect(needsSecondLook(null, ok(AT))).toBe(false);
    expect(needsSecondLook(null, down(AT))).toBe(true);
    expect(needsSecondLook(incidentFor(down(AT)), down(AT))).toBe(false);
    expect(needsSecondLook(incidentFor(down(AT)), ok(AT))).toBe(true);
  });

  it('opens only on two failures in a row', () => {
    expect(decide(null, [down(AT)], now).kind).toBe('quiet');
    expect(decide(null, [down(AT), ok(AT)], now)).toEqual({
      kind: 'quiet',
      note: 'failed once, then passed; no incident',
    });
    expect(decide(null, [down(AT), degraded(AT)], now)).toEqual({
      kind: 'open',
      assessment: degraded(AT),
    });
    expect(decide(null, [ok(AT)], now)).toEqual({ kind: 'quiet', note: 'ok' });
  });

  it('comments when what fails changes, or when the marker was lost', () => {
    expect(decide(incidentFor(down(AT)), [degraded(AT)], now)).toMatchObject({
      kind: 'comment',
      why: 'changed',
    });
    expect(decide(incidentFor(null), [down(AT)], now)).toMatchObject({
      kind: 'comment',
      why: 'changed',
    });
  });

  it('stays quiet within the hour, then reminds', () => {
    const open = incidentFor(down(AT));
    expect(decide(open, [down(AT)], now + REMINDER_MS - 1).kind).toBe('quiet');
    expect(decide(open, [down(AT)], now + REMINDER_MS)).toMatchObject({
      kind: 'comment',
      why: 'reminder',
    });
    expect(decide(incidentFor(down(AT), 'garbled'), [down(AT)], now)).toMatchObject({
      why: 'reminder',
    });
  });

  it('closes only on two passes in a row', () => {
    const open = incidentFor(down(AT));
    expect(decide(open, [ok(AT), ok(AT)], now)).toEqual({ kind: 'close', assessment: ok(AT) });
    expect(decide(open, [ok(AT)], now).kind).toBe('quiet');
    expect(decide(open, [ok(AT), degraded(AT)], now)).toMatchObject({
      kind: 'comment',
      why: 'changed',
    });
  });

  it('needs an answer', () => {
    expect(() => decide(null, [], now)).toThrow('at least one answer');
  });
});

describe('the state marker', () => {
  it('round trips and replaces itself', () => {
    const body = writeState('Report', { signature: 'down | x', noticedAt: AT });
    expect(readState(body)).toEqual({ signature: 'down | x', noticedAt: AT });
    const again = writeState(body, { signature: 'degraded', noticedAt: AT });
    expect(again.match(/uptime-check:state/g)).toHaveLength(1);
    expect(readState(again)?.signature).toBe('degraded');
  });

  it('reads nothing from a missing or broken marker', () => {
    expect(readState('no marker')).toBeNull();
    expect(readState('<!-- uptime-check:state {"signature":1} -->')).toBeNull();
    expect(readState('<!-- uptime-check:state {nope} -->')).toBeNull();
  });
});

describe('the settings', () => {
  it('checks ujira.co unless given an https base URL', () => {
    expect(parseTarget(undefined)).toBe(DEFAULT_TARGET);
    expect(parseTarget('  ')).toBe(DEFAULT_TARGET);
    expect(parseTarget('https://example.com/fake/')).toBe('https://example.com/fake');
    expect(() => parseTarget('http://example.com')).toThrow('https');
    expect(() => parseTarget('https://u:p@example.com')).toThrow('credentials');
    expect(() => parseTarget('https://example.com/?a=1')).toThrow('query');
    expect(() => parseTarget('not a url')).toThrow('not a URL');
  });

  it('silences until a zoned time at most 24 hours ahead', () => {
    const now = Date.parse(AT);
    expect(parseSilence('', now)).toEqual({});
    expect(parseSilence('2026-12-01T06:00Z', now)).toEqual({
      until: Date.parse('2026-12-01T06:00Z'),
    });
    expect(parseSilence('2026-12-01T06:00', now).note).toContain('with a zone');
    expect(parseSilence('2026-13-45T06:00Z', now).note).toContain('not a valid time');
    expect(parseSilence('2026-12-03T06:00Z', now).note).toContain('24 hours');
  });
});

describe('asking', () => {
  it('names a timeout and a network code, and never throws', async () => {
    const timedOut = (() =>
      Promise.reject(new DOMException('late', 'TimeoutError'))) as unknown as typeof fetch;
    expect(await ask(timedOut, 'https://example.com', 10)).toEqual({
      kind: 'error',
      code: 'timeout',
    });
    const unresolved = (() =>
      Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }),
      )) as unknown as typeof fetch;
    expect(await ask(unresolved, 'https://example.invalid', 10)).toEqual({
      kind: 'error',
      code: 'ENOTFOUND',
    });
    const odd = (() => Promise.reject(new Error('x'))) as unknown as typeof fetch;
    expect(await ask(odd, 'https://example.com', 10)).toEqual({
      kind: 'error',
      code: 'network error',
    });
  });
});

/** An issue tracker in memory, recording every call. */
class FakeTracker implements IncidentTracker {
  issues: { number: number; title: string; body: string; open: boolean; createdAt: string }[] = [];
  comments: { issue: number; body: string }[] = [];
  calls: string[] = [];
  constructor(private readonly clock: () => number) {}

  findOpen(): Promise<Incident | null> {
    this.calls.push('findOpen');
    const issue = this.issues.find((i) => i.open);
    return Promise.resolve(
      issue === undefined
        ? null
        : {
            number: issue.number,
            createdAt: issue.createdAt,
            body: issue.body,
            state: readState(issue.body),
          },
    );
  }
  open(title: string, body: string): Promise<number> {
    this.calls.push('open');
    const number = this.issues.length + 1;
    this.issues.push({
      number,
      title,
      body,
      open: true,
      createdAt: new Date(this.clock()).toISOString(),
    });
    return Promise.resolve(number);
  }
  comment(issue: number, body: string): Promise<void> {
    this.calls.push(`comment ${issue}`);
    this.comments.push({ issue, body });
    return Promise.resolve();
  }
  update(issue: number, title: string, body: string): Promise<void> {
    this.calls.push(`update ${issue}`);
    const found = this.issues.find((i) => i.number === issue);
    if (found === undefined) throw new Error('no such issue');
    found.title = title;
    found.body = body;
    return Promise.resolve();
  }
  close(issue: number): Promise<void> {
    this.calls.push(`close ${issue}`);
    const found = this.issues.find((i) => i.number === issue);
    if (found === undefined) throw new Error('no such issue');
    found.open = false;
    return Promise.resolve();
  }
}

/** ujira.co as a scenario: each check answers what the current scenario says. */
function harness() {
  let clock = Date.parse(AT);
  let scenario: { shallow: Answer; deep: Answer } = { shallow: SHALLOW_OK, deep: DEEP_OK };
  const queue: { shallow: Answer; deep: Answer }[] = [];
  const sleeps: number[] = [];
  const tracker = new FakeTracker(() => clock);
  const respond = (a: Answer): Promise<Response> =>
    a.kind === 'error'
      ? Promise.reject(new DOMException('late', 'TimeoutError'))
      : Promise.resolve(new Response(a.body, { status: a.status }));
  const fakeFetch = ((url: string) => {
    const current = scenario;
    return respond(url.endsWith('/healthz/deep') ? current.deep : current.shallow);
  }) as unknown as typeof fetch;
  const options = (): RunOptions => ({
    target: DEFAULT_TARGET,
    fetch: fakeFetch,
    tracker,
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      const next = queue.shift();
      if (next !== undefined) scenario = next;
      return Promise.resolve();
    },
    log: () => undefined,
    runUrl: 'https://github.com/qomiralabs/ujira-mcp/actions/runs/1',
  });
  return {
    tracker,
    sleeps,
    set(shallow: Answer, deep: Answer, afterSecondLook?: { shallow: Answer; deep: Answer }) {
      scenario = { shallow, deep };
      queue.length = 0;
      if (afterSecondLook !== undefined) queue.push(afterSecondLook);
    },
    advance(ms: number) {
      clock += ms;
    },
    run: (extra: Partial<RunOptions> = {}) => run({ ...options(), ...extra }),
  };
}

describe('a run against fake answers', () => {
  it('opens, stays quiet, comments on a change, reminds, then closes', async () => {
    const h = harness();

    // Healthy: one look, no issue work.
    let result = await h.run();
    expect(result).toMatchObject({ exitCode: 0, decision: { kind: 'quiet', note: 'ok' } });
    expect(h.sleeps).toEqual([]);

    // Down twice in a row, a minute apart: one incident opens.
    h.advance(10 * 60_000);
    h.set(BAD_GATEWAY, BAD_GATEWAY);
    result = await h.run();
    expect(h.sleeps).toEqual([CONFIRM_DELAY_MS]);
    expect(result).toMatchObject({ exitCode: 1, issue: 1, decision: { kind: 'open' } });
    const [opened] = h.tracker.issues;
    expect(opened?.title).toBe('ujira.co is down');
    expect(opened?.body).toContain(
      'found ujira.co down at 2026-12-01T04:20:00Z and 2026-12-01T04:21:00Z',
    );
    expect(opened?.body).toContain('| `/healthz` | HTTP 502 |');
    expect(opened?.body).toContain('Application failed to respond');
    expect(opened?.body).toContain('actions/runs/1');
    expect(readState(opened?.body ?? '')?.noticedAt).toBe('2026-12-01T04:21:00.000Z');

    // Still down the same way ten minutes later: no second look, no comment.
    h.advance(10 * 60_000);
    result = await h.run();
    expect(result).toMatchObject({ exitCode: 1, decision: { kind: 'quiet' } });
    expect(h.sleeps).toHaveLength(1);
    expect(h.tracker.comments).toHaveLength(0);

    // The database comes back but the reconcile sweep is stale: one comment,
    // and the title follows.
    h.advance(10 * 60_000);
    h.set(SHALLOW_OK, RECONCILE_STALE);
    result = await h.run();
    expect(result).toMatchObject({ exitCode: 1, decision: { kind: 'comment', why: 'changed' } });
    expect(h.tracker.comments.at(-1)?.body).toContain('What fails changed.');
    expect(h.tracker.comments.at(-1)?.body).toContain('reconcile stale');
    expect(opened?.title).toBe('ujira.co is degraded');

    // Still degraded within the hour: quiet. An hour on: a reminder.
    h.advance(30 * 60_000);
    await h.run();
    expect(h.tracker.comments).toHaveLength(1);
    h.advance(31 * 60_000);
    result = await h.run();
    expect(result.decision).toMatchObject({ kind: 'comment', why: 'reminder' });
    expect(h.tracker.comments.at(-1)?.body).toMatch(/^Still degraded at /);

    // Healthy once, then failing on the second look: stays open.
    h.advance(10 * 60_000);
    h.set(SHALLOW_OK, DEEP_OK, { shallow: BAD_GATEWAY, deep: BAD_GATEWAY });
    result = await h.run();
    expect(result).toMatchObject({ exitCode: 1, decision: { kind: 'comment', why: 'changed' } });
    expect(opened?.open).toBe(true);

    // Healthy twice in a row: a comment and the close.
    h.advance(10 * 60_000);
    h.set(SHALLOW_OK, DEEP_OK);
    result = await h.run();
    expect(result).toMatchObject({ exitCode: 0, issue: 1, decision: { kind: 'close' } });
    expect(opened?.open).toBe(false);
    expect(h.tracker.comments.at(-1)?.body).toMatch(
      /^Recovered: `\/healthz` and `\/healthz\/deep` passed at 2026-12-01T06:03:00Z and 2026-12-01T06:04:00Z, checking `https:\/\/ujira\.co`\. Open for about 103 minutes\. Closing\./,
    );
    expect(h.tracker.calls.filter((c) => c === 'open')).toHaveLength(1);
    expect(summary(DEFAULT_TARGET, result)).toContain('Closed incident #1.');
  });

  it('does nothing when one slow answer is followed by a good one', async () => {
    const h = harness();
    const late: Answer = { kind: 'error', code: 'timeout' };
    h.set(late, late, { shallow: SHALLOW_OK, deep: DEEP_OK });
    const result = await h.run();
    expect(result).toMatchObject({ exitCode: 0, decision: { kind: 'quiet' } });
    expect(h.tracker.issues).toHaveLength(0);
    expect(summary(DEFAULT_TARGET, result)).toContain('failed once, then passed');
  });

  it('touches no issue while silenced, and reports green', async () => {
    const h = harness();
    h.set(BAD_GATEWAY, BAD_GATEWAY);
    const result = await h.run({ silenceUntil: Date.parse(AT) + 60_000 });
    expect(result).toMatchObject({ exitCode: 0, silenced: true });
    expect(h.tracker.calls).toEqual([]);
    expect(h.sleeps).toEqual([]);
  });

  it('checks again once the silence has passed', async () => {
    const h = harness();
    h.set(BAD_GATEWAY, BAD_GATEWAY);
    const result = await h.run({ silenceUntil: Date.parse(AT) - 1 });
    expect(result).toMatchObject({ silenced: false, decision: { kind: 'open' } });
  });
});

describe('the GitHub tracker', () => {
  type Call = { method: string; url: string; body?: unknown; auth: string | null };

  function fakeGitHub(responses: Record<string, { status: number; body?: unknown }>) {
    const calls: Call[] = [];
    const fetcher = ((url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      const headers = new Headers(init.headers);
      calls.push({
        method,
        url,
        auth: headers.get('authorization'),
        ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
      });
      const path = url.replace('https://api.github.test/repos/o/r', '');
      const answer = responses[`${method} ${path.split('?')[0] ?? ''}`] ?? { status: 500 };
      return Promise.resolve(
        new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status,
        }),
      );
    }) as unknown as typeof fetch;
    const tracker = gitHubTracker({
      api: 'https://api.github.test',
      repo: 'o/r',
      token: 'token-not-real',
      fetch: fetcher,
    });
    return { calls, tracker };
  }

  it('finds the open incident with the marker, skipping pull requests and other incidents', async () => {
    const marked = writeState('report', { signature: 'down', noticedAt: AT });
    const { calls, tracker } = fakeGitHub({
      'GET /issues': {
        status: 200,
        body: [
          { number: 1, body: marked, created_at: AT, pull_request: {} },
          { number: 2, body: 'a person filed this', created_at: AT },
          { number: 3, body: marked, created_at: AT },
        ],
      },
    });
    expect(await tracker.findOpen()).toEqual({
      number: 3,
      createdAt: AT,
      body: marked,
      state: { signature: 'down', noticedAt: AT },
    });
    expect(calls[0]?.url).toBe(
      'https://api.github.test/repos/o/r/issues?state=open&labels=incident&per_page=100&sort=created&direction=asc',
    );
    expect(calls[0]?.auth).toBe('Bearer token-not-real');
  });

  it('answers null with no incident open', async () => {
    const { tracker } = fakeGitHub({ 'GET /issues': { status: 200, body: [] } });
    expect(await tracker.findOpen()).toBeNull();
  });

  it('creates the label when it is missing, then opens the issue with it', async () => {
    const { calls, tracker } = fakeGitHub({
      'GET /labels/incident': { status: 404 },
      'POST /labels': { status: 201, body: {} },
      'POST /issues': { status: 201, body: { number: 42 } },
    });
    expect(await tracker.open('ujira.co is down', 'body')).toBe(42);
    expect(calls.map((c) => `${c.method} ${c.url.replace('https://api.github.test', '')}`)).toEqual(
      ['GET /repos/o/r/labels/incident', 'POST /repos/o/r/labels', 'POST /repos/o/r/issues'],
    );
    expect(calls[1]?.body).toMatchObject({ name: 'incident' });
    expect(calls[2]?.body).toEqual({
      title: 'ujira.co is down',
      body: 'body',
      labels: ['incident'],
    });
  });

  it('carries on when another run made the label first, and skips it when it exists', async () => {
    const race = fakeGitHub({
      'GET /labels/incident': { status: 404 },
      'POST /labels': { status: 422 },
      'POST /issues': { status: 201, body: { number: 5 } },
    });
    expect(await race.tracker.open('t', 'b')).toBe(5);
    const present = fakeGitHub({
      'GET /labels/incident': { status: 200, body: { name: 'incident' } },
      'POST /issues': { status: 201, body: { number: 6 } },
    });
    expect(await present.tracker.open('t', 'b')).toBe(6);
    expect(present.calls).toHaveLength(2);
  });

  it('comments, updates and closes', async () => {
    const { calls, tracker } = fakeGitHub({
      'POST /issues/9/comments': { status: 201, body: {} },
      'PATCH /issues/9': { status: 200, body: {} },
    });
    await tracker.comment(9, 'still down');
    await tracker.update(9, 'ujira.co is degraded', 'new body');
    await tracker.close(9);
    expect(calls.map((c) => [c.method, c.body])).toEqual([
      ['POST', { body: 'still down' }],
      ['PATCH', { title: 'ujira.co is degraded', body: 'new body' }],
      ['PATCH', { state: 'closed', state_reason: 'completed' }],
    ]);
  });

  it('fails loudly on a refusal, without the token in the message', async () => {
    const { tracker } = fakeGitHub({ 'GET /issues': { status: 403 } });
    const error = await tracker.findOpen().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toMatch(/^GitHub answered 403 to GET \/issues/);
    expect(error?.message).not.toContain('token-not-real');
    const odd = fakeGitHub({ 'GET /issues': { status: 200, body: { not: 'a list' } } });
    await expect(odd.tracker.findOpen()).rejects.toThrow('a list of issues');
    const noNumber = fakeGitHub({
      'GET /labels/incident': { status: 200, body: {} },
      'POST /issues': { status: 201, body: {} },
    });
    await expect(noNumber.tracker.open('t', 'b')).rejects.toThrow('issue number');
    const broken = fakeGitHub({ 'GET /labels/incident': { status: 500 } });
    await expect(broken.tracker.open('t', 'b')).rejects.toThrow('answered 500');
  });
});
