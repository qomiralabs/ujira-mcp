// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The uptime check behind .github/workflows/uptime.yml. It asks the hosted
// service's /healthz and /healthz/deep and keeps one GitHub issue labelled
// `incident` in step with what they answer:
//
//   - a change of state needs two answers in a row that agree, a minute
//     apart, so one slow answer neither opens nor closes an incident;
//   - failing with no incident open opens one;
//   - failing with one open comments when what fails changes, and once an
//     hour while it lasts;
//   - passing with one open comments and closes it.
//
// The open incident keeps the check's state in a hidden marker in its body,
// so the check needs no store of its own. It runs on Node's type stripping
// with no dependencies, so the workflow installs nothing: only erasable
// syntax, and only node: imports.
//
// Run it with `node scripts/uptime-check.ts`. It reads GITHUB_TOKEN,
// GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID and
// GITHUB_STEP_SUMMARY from the runner, UPTIME_TARGET (the base URL, by
// default https://ujira.co) and UPTIME_SILENCE_UNTIL.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_TARGET = 'https://ujira.co';
export const LABEL = 'incident';
export const REQUEST_TIMEOUT_MS = 15_000;
export const CONFIRM_DELAY_MS = 60_000;
export const REMINDER_MS = 60 * 60_000;
/** A silence further ahead than this is refused, so a forgotten one cannot hide an outage for long. */
export const MAX_SILENCE_MS = 24 * 60 * 60_000;
export const ANSWER_LIMIT = 2_000;

const MARKER = 'uptime-check:state';
const MARKER_PATTERN = /<!-- uptime-check:state (\{.*?\}) -->/;

export type Answer =
  | { readonly kind: 'answer'; readonly status: number; readonly body: string }
  | { readonly kind: 'error'; readonly code: string };

export type Health = 'ok' | 'degraded' | 'down';

export interface Failure {
  readonly check: string;
  readonly reasons: readonly string[];
  /** Trimmed and scrubbed, ready for a public issue. */
  readonly answer: string;
}

export interface Assessment {
  readonly at: string;
  readonly health: Health;
  readonly failures: readonly Failure[];
}

export interface IncidentState {
  readonly signature: string;
  readonly noticedAt: string;
}

export interface Incident {
  readonly number: number;
  readonly createdAt: string;
  readonly body: string;
  /** Null when the marker is missing or was edited into something unreadable. */
  readonly state: IncidentState | null;
}

export type Decision =
  | { readonly kind: 'quiet'; readonly note: string }
  | { readonly kind: 'open'; readonly assessment: Assessment }
  | {
      readonly kind: 'comment';
      readonly assessment: Assessment;
      readonly why: 'changed' | 'reminder';
    }
  | { readonly kind: 'close'; readonly assessment: Assessment };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A short word from the answer, or a stand in, so nothing odd reaches a table cell. */
function word(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,48}$/.test(value)
    ? value
    : 'unexpected value';
}

/** Why /healthz failed; empty when it answered 200 with status ok. */
export function judgeShallow(answer: Answer): string[] {
  if (answer.kind === 'error') return [answer.code];
  const parsed = parseJson(answer.body);
  if (answer.status !== 200) return [`HTTP ${answer.status}`];
  if (!isRecord(parsed)) return ['the answer is not JSON'];
  return parsed['status'] === 'ok' ? [] : [`status ${word(parsed['status'])}`];
}

function partReasons(name: string, part: unknown): string[] {
  if (!isRecord(part)) return [`${name} missing`];
  const status = part['status'];
  if (status === 'ok' || status === 'not_configured') return [];
  if (status === 'failing') {
    const code = part['code'];
    return [code === undefined ? `${name} failing` : `${name} failing (${word(code)})`];
  }
  return [`${name} ${word(status)}`];
}

/**
 * Why /healthz/deep failed, and whether it says the service is down. A part
 * the service does not run reads not_configured and is not a failure; any
 * part failing or stale is one, even if the overall status somehow says ok.
 */
export function judgeDeep(answer: Answer): { reasons: string[]; down: boolean } {
  if (answer.kind === 'error') return { reasons: [answer.code], down: false };
  const parsed = parseJson(answer.body);
  if (!isRecord(parsed)) {
    return {
      reasons: [answer.status === 200 ? 'the answer is not JSON' : `HTTP ${answer.status}`],
      down: answer.status === 503,
    };
  }
  const reasons: string[] = [];
  if (answer.status !== 200) reasons.push(`HTTP ${answer.status}`);
  const status = parsed['status'];
  if (status !== 'ok') reasons.push(`status ${word(status)}`);
  const checks = parsed['checks'];
  if (isRecord(checks)) {
    for (const name of ['database', 'rpc', 'worker', 'reconcile']) {
      reasons.push(...partReasons(name, checks[name]));
    }
    const prunes = checks['prunes'];
    if (isRecord(prunes)) {
      for (const [name, part] of Object.entries(prunes)) {
        reasons.push(...partReasons(word(name), part));
      }
    } else reasons.push('prunes missing');
    // The newest off site backup, stale after 26 hours. Absent from a server
    // older than the part, which is not a failure of that server.
    if (checks['backup'] !== undefined) reasons.push(...partReasons('backup', checks['backup']));
  } else if (reasons.length === 0) reasons.push('the answer has no checks');
  return { reasons, down: status === 'down' || answer.status === 503 };
}

/** The answer as it can go into a public issue: no backticks, no control characters, bounded. */
export function trimAnswer(answer: Answer): string {
  if (answer.kind === 'error') return `no answer: ${answer.code}`;
  const scrubbed = answer.body
    // A credential in a URL, a Stellar secret seed, or a long token.
    .replace(/:\/\/[^\s/@]+@/g, '://[redacted]@')
    .replace(/\bS[A-Z2-7]{55}\b/g, '[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{48,}/g, '[redacted]')
    .replace(/`/g, "'")
    // eslint-disable-next-line no-control-regex -- the point is to remove them
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .trim();
  const body =
    scrubbed.length > ANSWER_LIMIT ? `${scrubbed.slice(0, ANSWER_LIMIT)} ... (trimmed)` : scrubbed;
  return `HTTP ${answer.status}\n${body}`;
}

/** What both checks said, as one verdict. */
export function assessAnswers(at: string, shallow: Answer, deep: Answer): Assessment {
  const failures: Failure[] = [];
  const shallowReasons = judgeShallow(shallow);
  if (shallowReasons.length > 0) {
    failures.push({ check: '/healthz', reasons: shallowReasons, answer: trimAnswer(shallow) });
  }
  const deepVerdict = judgeDeep(deep);
  if (deepVerdict.reasons.length > 0) {
    failures.push({
      check: '/healthz/deep',
      reasons: deepVerdict.reasons,
      answer: trimAnswer(deep),
    });
  }
  const health: Health =
    shallowReasons.length > 0 || deepVerdict.down
      ? 'down'
      : failures.length > 0
        ? 'degraded'
        : 'ok';
  return { at, health, failures };
}

/** What failed, without anything that changes from one answer to the next. */
export function signature(assessment: Assessment): string {
  return [
    assessment.health,
    ...assessment.failures.map((f) => `${f.check}: ${f.reasons.join(', ')}`),
  ].join(' | ');
}

/** A second answer is needed only when the first would change the incident's state. */
export function needsSecondLook(incident: Incident | null, first: Assessment): boolean {
  const failing = first.health !== 'ok';
  return failing !== (incident !== null);
}

export function decide(
  incident: Incident | null,
  answers: readonly Assessment[],
  now: number,
): Decision {
  const latest = answers.at(-1);
  if (latest === undefined) throw new Error('decide needs at least one answer');
  const failing = latest.health !== 'ok';
  const agreed = answers.length >= 2 && answers.every((a) => (a.health !== 'ok') === failing);
  if (incident === null) {
    if (failing && agreed) return { kind: 'open', assessment: latest };
    if (failing)
      return { kind: 'quiet', note: 'failed once; an incident opens on a second failure' };
    if (answers.length >= 2) {
      return { kind: 'quiet', note: 'failed once, then passed; no incident' };
    }
    return { kind: 'quiet', note: 'ok' };
  }
  if (!failing && agreed) return { kind: 'close', assessment: latest };
  if (!failing) {
    return { kind: 'quiet', note: `passed once; #${incident.number} closes on a second pass` };
  }
  const state = incident.state;
  if (state === null || state.signature !== signature(latest)) {
    return { kind: 'comment', assessment: latest, why: 'changed' };
  }
  const noticed = Date.parse(state.noticedAt);
  if (Number.isNaN(noticed) || now - noticed >= REMINDER_MS) {
    return { kind: 'comment', assessment: latest, why: 'reminder' };
  }
  return {
    kind: 'quiet',
    note: `still failing the same way; #${incident.number} was told at ${state.noticedAt}`,
  };
}

export function readState(body: string): IncidentState | null {
  const json = MARKER_PATTERN.exec(body)?.[1];
  if (json === undefined) return null;
  const parsed = parseJson(json);
  if (!isRecord(parsed)) return null;
  const sig = parsed['signature'];
  const noticedAt = parsed['noticedAt'];
  return typeof sig === 'string' && typeof noticedAt === 'string'
    ? { signature: sig, noticedAt }
    : null;
}

export function writeState(body: string, state: IncidentState): string {
  // JSON never holds "-->" here: the signature is built from short words.
  const marker = `<!-- ${MARKER} ${JSON.stringify(state)} -->`;
  return MARKER_PATTERN.test(body)
    ? body.replace(MARKER_PATTERN, marker)
    : `${body.trimEnd()}\n\n${marker}\n`;
}

function shortTime(iso: string): string {
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

export function hostOf(target: string): string {
  return new URL(target).host;
}

export function titleFor(target: string, assessment: Assessment): string {
  return `${hostOf(target)} is ${assessment.health}`;
}

function failureDetails(assessment: Assessment): string {
  const rows = assessment.failures.map((f) => `| \`${f.check}\` | ${f.reasons.join('; ')} |`);
  const answers = assessment.failures.map(
    (f) => `The answer from \`${f.check}\`, trimmed:\n\n\`\`\`text\n${f.answer}\n\`\`\``,
  );
  return ['| Check | What failed |', '| --- | --- |', ...rows, '', ...answers].join('\n');
}

function runLine(runUrl: string | undefined): string {
  return runUrl === undefined ? '' : `\n\nRun: ${runUrl}`;
}

export function openBody(
  target: string,
  answers: readonly Assessment[],
  runUrl: string | undefined,
): string {
  const latest = answers.at(-1);
  if (latest === undefined) throw new Error('openBody needs an answer');
  const times = answers.map((a) => shortTime(a.at)).join(' and ');
  const body = [
    `The uptime check found ${hostOf(target)} ${latest.health} at ${times} (UTC), checking \`${target}\`.`,
    '',
    failureDetails(latest),
    runLine(runUrl).trim(),
    '',
    'The check runs every 10 minutes. It comments here when what fails changes and once an hour while it lasts, and closes this issue when two checks in a row pass. To silence it during a planned change, see "Uptime alerts" in the README.',
  ].join('\n');
  return writeState(body, { signature: signature(latest), noticedAt: latest.at });
}

export function commentBody(
  target: string,
  decision: { assessment: Assessment; why: 'changed' | 'reminder' },
  runUrl: string | undefined,
): string {
  const { assessment, why } = decision;
  const lead =
    why === 'changed'
      ? `What fails changed. At ${shortTime(assessment.at)} ${hostOf(target)} is ${assessment.health}, checking \`${target}\`.`
      : `Still ${assessment.health} at ${shortTime(assessment.at)}, checking \`${target}\`.`;
  return `${lead}\n\n${failureDetails(assessment)}${runLine(runUrl)}`;
}

export function closeBody(
  target: string,
  incident: Incident,
  answers: readonly Assessment[],
  runUrl: string | undefined,
): string {
  const latest = answers.at(-1);
  if (latest === undefined) throw new Error('closeBody needs an answer');
  const minutes = Math.max(
    0,
    Math.round((Date.parse(latest.at) - Date.parse(incident.createdAt)) / 60_000),
  );
  const times = answers.map((a) => shortTime(a.at)).join(' and ');
  return `Recovered: \`/healthz\` and \`/healthz/deep\` passed at ${times}, checking \`${target}\`. Open for about ${minutes} minutes. Closing.${runLine(runUrl)}`;
}

/** The base URL to check: https only, with no credentials, query or fragment. */
export function parseTarget(raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (value === '') return DEFAULT_TARGET;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('UPTIME_TARGET is not a URL');
  }
  if (url.protocol !== 'https:') throw new Error('UPTIME_TARGET must be an https URL');
  if (url.username !== '' || url.password !== '') {
    throw new Error('UPTIME_TARGET must not carry credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('UPTIME_TARGET must not carry a query or a fragment');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** When a planned change silences the check until, or why the value given is ignored. */
export function parseSilence(
  raw: string | undefined,
  now: number,
): { until?: number; note?: string } {
  const value = raw?.trim() ?? '';
  if (value === '') return {};
  const until = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return {
      note: 'UPTIME_SILENCE_UNTIL is not an ISO 8601 time with a zone, such as 2026-12-02T06:00Z; not silenced',
    };
  }
  if (Number.isNaN(until))
    return { note: 'UPTIME_SILENCE_UNTIL is not a valid time; not silenced' };
  if (until - now > MAX_SILENCE_MS) {
    return { note: 'UPTIME_SILENCE_UNTIL is more than 24 hours ahead; not silenced' };
  }
  return { until };
}

function transportCode(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'timeout';
  }
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const code: unknown = isRecord(cause) ? cause['code'] : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'network error';
}

export async function ask(fetcher: typeof fetch, url: string, timeoutMs: number): Promise<Answer> {
  try {
    const response = await fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'ujira-uptime-check' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { kind: 'answer', status: response.status, body: await response.text() };
  } catch (error) {
    return { kind: 'error', code: transportCode(error) };
  }
}

export interface IncidentTracker {
  findOpen(): Promise<Incident | null>;
  open(title: string, body: string): Promise<number>;
  comment(issue: number, body: string): Promise<void>;
  update(issue: number, title: string, body: string): Promise<void>;
  close(issue: number): Promise<void>;
}

export interface GitHubOptions {
  readonly api: string;
  readonly repo: string;
  readonly token: string;
  readonly fetch: typeof fetch;
}

/** A refusal from the GitHub API. The message names the call, never the token. */
export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, method: string, path: string) {
    super(`GitHub answered ${status} to ${method} ${path}`);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/** The incident issue through the REST API, with the workflow's own token. */
export function gitHubTracker(o: GitHubOptions): IncidentTracker {
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${o.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'ujira-uptime-check',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await o.fetch(`${o.api}/repos/${o.repo}${path}`, init);
    const text = await response.text();
    if (!response.ok) throw new GitHubError(response.status, method, path);
    return text === '' ? undefined : parseJson(text);
  }

  async function ensureLabel(): Promise<void> {
    try {
      await call('GET', `/labels/${LABEL}`);
      return;
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
    }
    try {
      await call('POST', '/labels', {
        name: LABEL,
        color: 'b60205',
        description: 'A service is down or degraded',
      });
    } catch (error) {
      // Another run made it first.
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
    }
  }

  return {
    async findOpen() {
      const issues = await call(
        'GET',
        `/issues?state=open&labels=${LABEL}&per_page=100&sort=created&direction=asc`,
      );
      if (!Array.isArray(issues)) throw new Error('GitHub did not answer a list of issues');
      for (const issue of issues as unknown[]) {
        if (!isRecord(issue) || 'pull_request' in issue) continue;
        const { number, body, created_at: createdAt } = issue;
        if (typeof number !== 'number' || typeof body !== 'string') continue;
        if (typeof createdAt !== 'string' || !body.includes(`<!-- ${MARKER} `)) continue;
        return { number, body, createdAt, state: readState(body) };
      }
      return null;
    },
    async open(title, body) {
      await ensureLabel();
      const created = await call('POST', '/issues', { title, body, labels: [LABEL] });
      const number = isRecord(created) ? created['number'] : undefined;
      if (typeof number !== 'number') throw new Error('GitHub did not answer an issue number');
      return number;
    },
    async comment(issue, body) {
      await call('POST', `/issues/${issue}/comments`, { body });
    },
    async update(issue, title, body) {
      await call('PATCH', `/issues/${issue}`, { title, body });
    },
    async close(issue) {
      await call('PATCH', `/issues/${issue}`, { state: 'closed', state_reason: 'completed' });
    },
  };
}

export interface RunOptions {
  readonly target: string;
  readonly fetch: typeof fetch;
  readonly tracker: IncidentTracker;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly runUrl?: string;
  readonly silenceUntil?: number;
  readonly confirmDelayMs?: number;
  readonly timeoutMs?: number;
}

export interface RunResult {
  readonly decision: Decision;
  readonly answers: readonly Assessment[];
  readonly silenced: boolean;
  /** 1 while the target is failing, so the run reads red in the Actions tab too. */
  readonly exitCode: 0 | 1;
  /** The incident opened, commented on or closed, if any. */
  readonly issue?: number;
}

export async function assess(o: RunOptions): Promise<Assessment> {
  const at = new Date(o.now()).toISOString();
  const timeout = o.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const [shallow, deep] = await Promise.all([
    ask(o.fetch, `${o.target}/healthz`, timeout),
    ask(o.fetch, `${o.target}/healthz/deep`, timeout),
  ]);
  return assessAnswers(at, shallow, deep);
}

function describe(a: Assessment): string {
  return a.health === 'ok' ? `${a.at} ok` : `${a.at} ${signature(a)}`;
}

export async function run(o: RunOptions): Promise<RunResult> {
  const silenced = o.silenceUntil !== undefined && o.now() < o.silenceUntil;
  if (silenced) {
    const only = await assess(o);
    o.log(`silenced until ${new Date(o.silenceUntil).toISOString()}: ${describe(only)}`);
    return {
      decision: { kind: 'quiet', note: 'silenced' },
      answers: [only],
      silenced,
      exitCode: 0,
    };
  }
  const incident = await o.tracker.findOpen();
  o.log(incident === null ? 'no incident open' : `incident #${incident.number} is open`);
  const first = await assess(o);
  const answers: Assessment[] = [first];
  o.log(`first check: ${describe(first)}`);
  let latest = first;
  if (needsSecondLook(incident, first)) {
    await o.sleep(o.confirmDelayMs ?? CONFIRM_DELAY_MS);
    latest = await assess(o);
    answers.push(latest);
    o.log(`second check: ${describe(latest)}`);
  }
  const decision = decide(incident, answers, o.now());
  const exitCode = latest.health === 'ok' ? 0 : 1;
  switch (decision.kind) {
    case 'quiet':
      o.log(decision.note);
      return { decision, answers, silenced, exitCode };
    case 'open': {
      const issue = await o.tracker.open(
        titleFor(o.target, decision.assessment),
        openBody(o.target, answers, o.runUrl),
      );
      o.log(`opened incident #${issue}`);
      return { decision, answers, silenced, exitCode, issue };
    }
    case 'comment': {
      const open = incident as Incident;
      await o.tracker.comment(open.number, commentBody(o.target, decision, o.runUrl));
      await o.tracker.update(
        open.number,
        titleFor(o.target, decision.assessment),
        writeState(open.body, {
          signature: signature(decision.assessment),
          noticedAt: decision.assessment.at,
        }),
      );
      o.log(`commented on incident #${open.number} (${decision.why})`);
      return { decision, answers, silenced, exitCode, issue: open.number };
    }
    case 'close': {
      const open = incident as Incident;
      await o.tracker.comment(open.number, closeBody(o.target, open, answers, o.runUrl));
      await o.tracker.close(open.number);
      o.log(`closed incident #${open.number}`);
      return { decision, answers, silenced, exitCode, issue: open.number };
    }
  }
}

export function summary(target: string, result: RunResult): string {
  const lines = [`### Uptime check of ${target}`, ''];
  for (const a of result.answers) {
    lines.push(`- ${shortTime(a.at)}: ${a.health === 'ok' ? 'ok' : signature(a)}`);
  }
  lines.push('');
  const d = result.decision;
  if (d.kind === 'quiet') lines.push(`No issue change: ${d.note}.`);
  else if (d.kind === 'open') lines.push(`Opened incident #${String(result.issue)}.`);
  else if (d.kind === 'comment') {
    lines.push(`Commented on incident #${String(result.issue)} (${d.why}).`);
  } else lines.push(`Closed incident #${String(result.issue)}.`);
  return `${lines.join('\n')}\n`;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

async function main(env: NodeJS.ProcessEnv): Promise<number> {
  const target = parseTarget(env['UPTIME_TARGET']);
  const silence = parseSilence(env['UPTIME_SILENCE_UNTIL'], Date.now());
  if (silence.note !== undefined)
    console.log(`::notice title=Uptime silence ignored::${silence.note}`);
  const repo = required(env, 'GITHUB_REPOSITORY');
  const server = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  const runId = env['GITHUB_RUN_ID'];
  const result = await run({
    target,
    fetch,
    tracker: gitHubTracker({
      api: env['GITHUB_API_URL'] ?? 'https://api.github.com',
      repo,
      token: required(env, 'GITHUB_TOKEN'),
      fetch,
    }),
    now: Date.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    log: (line) => {
      console.log(line);
    },
    ...(runId === undefined ? {} : { runUrl: `${server}/${repo}/actions/runs/${runId}` }),
    ...(silence.until === undefined ? {} : { silenceUntil: silence.until }),
  });
  const summaryFile = env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined && summaryFile !== '') {
    appendFileSync(summaryFile, summary(target, result));
  }
  const latest = result.answers.at(-1);
  if (result.exitCode === 1 && latest !== undefined) {
    console.log(`::error title=${hostOf(target)} is ${latest.health}::${signature(latest)}`);
  }
  return result.exitCode;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : 'an unknown error';
      console.log(`::error title=Uptime check failed::${message}`);
      process.exitCode = 2;
    },
  );
}
