// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The parts of examples/v1-e2e.ts that need no server and no network: which
// settings are missing, a small /v1 client, waiting for a state, and the
// evidence file, which may only ever hold public ids and hashes. Kept apart
// so the unit tests can run them against fakes.

export const SESSION_COOKIE = 'ujira_session';

/** What the server needs for the run; the run itself also needs the treasury. */
export const SERVER_SECRET_NAMES = [
  'UJIRA_AGENT_SECRET',
  'UJIRA_EXECUTOR_SECRET',
  'UJIRA_FEE_SPONSOR_SECRET',
  'UJIRA_KEY_ENCRYPTION_KEY',
] as const;

export const RUN_SECRET_NAMES = ['UJIRA_TREASURY_SECRET'] as const;

export const ALL_SECRET_NAMES = [...SERVER_SECRET_NAMES, ...RUN_SECRET_NAMES] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** The names, never the values, of the settings that are unset or blank. */
export function missingSettings(env: Env, names: readonly string[]): string[] {
  return names.filter((name) => (env[name] ?? '').trim() === '');
}

/** The session cookie's value from a list of Set-Cookie lines, or undefined. */
export function sessionCookieFrom(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const [pair = ''] = line.split(';');
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === SESSION_COOKIE) {
      const value = pair.slice(at + 1).trim();
      if (value !== '') return value;
    }
  }
  return undefined;
}

export type Json = Record<string, unknown>;

/** A /v1 error answer. Only the code and status are kept; the message is fixed server side. */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly path: string,
  ) {
    super(`${code} (HTTP ${String(status)}) from ${path}`);
    this.name = 'ApiFailure';
  }
}

export interface Credentials {
  /** A dashboard session: sends the cookie, the app Origin and the project header. */
  readonly session?: { readonly cookie: string; readonly project?: string };
  /** A project API key, sent as a Bearer token with no Origin, as a platform's server would. */
  readonly key?: string;
}

export interface CallOptions extends Credentials {
  readonly body?: unknown;
  readonly idempotencyKey?: string;
}

export interface Answer {
  readonly status: number;
  readonly json: Json;
  readonly cookies: string[];
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/** A read answered 503 is tried this many times in all, waiting longer each time. */
export const READ_ATTEMPTS = 4;
export const READ_RETRY_MS = 5_000;

/** A small /v1 client. The base URL is also the origin the server was told it is served from. */
export class V1Client {
  readonly origin: string;

  constructor(
    base: string,
    private readonly fetcher: Fetch = (url, init) => fetch(url, init),
    private readonly timeoutMs = 180_000,
    private readonly clock: Clock = realClock,
  ) {
    this.origin = new URL(base).origin;
  }

  async raw(method: string, path: string, o: CallOptions = {}): Promise<Answer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    if (o.session !== undefined) {
      headers['origin'] = this.origin;
      headers['cookie'] = `${SESSION_COOKIE}=${o.session.cookie}`;
      if (o.session.project !== undefined) headers['ujira-project'] = o.session.project;
    }
    if (o.key !== undefined) headers['authorization'] = `Bearer ${o.key}`;
    if (o.idempotencyKey !== undefined) headers['idempotency-key'] = o.idempotencyKey;
    // Sign in posts carry the Origin too, since starting a session is a write.
    if (o.session === undefined && o.key === undefined) headers['origin'] = this.origin;
    const res = await this.fetcher(`${this.origin}${path}`, {
      method,
      headers,
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: Json = {};
    if (text !== '') {
      try {
        json = JSON.parse(text) as Json;
      } catch {
        json = {};
      }
    }
    return { status: res.status, json, cookies: res.headers.getSetCookie() };
  }

  /**
   * Throws ApiFailure on any answer outside 2xx. A read answered 503, when
   * the chain or the database did not answer in time, is asked again a few
   * times first; a write never is, since it may have happened.
   */
  async call(method: string, path: string, o: CallOptions = {}): Promise<Json> {
    let answer = await this.raw(method, path, o);
    for (let attempt = 1; attempt < READ_ATTEMPTS; attempt++) {
      if (method.toUpperCase() !== 'GET' || answer.status !== 503) break;
      await this.clock.sleep(READ_RETRY_MS * attempt);
      answer = await this.raw(method, path, o);
    }
    if (answer.status < 200 || answer.status > 299) {
      const error = answer.json['error'] as { code?: unknown } | undefined;
      const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
      throw new ApiFailure(
        answer.status,
        code,
        `${method.toUpperCase()} ${path.split('?')[0] ?? path}`,
      );
    }
    return answer.json;
  }
}

export class WaitTimeout extends Error {
  constructor(what: string, last: string) {
    super(`timed out waiting for ${what}; last seen: ${last}`);
    this.name = 'WaitTimeout';
  }
}

export class WaitStopped extends Error {
  constructor(what: string, last: string) {
    super(`stopped waiting for ${what}: ${last}`);
    this.name = 'WaitStopped';
  }
}

export interface WaitOptions<T> {
  readonly what: string;
  readonly read: () => Promise<T>;
  /** done ends the wait with the value; stop ends it with an error. */
  readonly judge: (value: T) => 'done' | 'stop' | 'wait';
  /** A short public description of a value, for the error. */
  readonly describe: (value: T) => string;
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly clock?: Clock;
}

/** Reads until judge says done, stop or the time is up, sleeping between reads. */
export async function waitFor<T>(o: WaitOptions<T>): Promise<T> {
  const clock = o.clock ?? realClock;
  const deadline = clock.now() + o.timeoutMs;
  for (;;) {
    const value = await o.read();
    const verdict = o.judge(value);
    if (verdict === 'done') return value;
    if (verdict === 'stop') throw new WaitStopped(o.what, o.describe(value));
    if (clock.now() >= deadline) throw new WaitTimeout(o.what, o.describe(value));
    await clock.sleep(o.intervalMs);
  }
}

/**
 * A request that got no answer at all: a dropped connection, a name that did
 * not resolve, a time out. An HTTP answer, even an error, is never one.
 */
export function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('response' in error && (error as { response?: unknown }).response !== undefined) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return (
    (error instanceof TypeError && error.message === 'fetch failed') ||
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    (typeof code === 'string' &&
      /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH)$/.test(code))
  );
}

/** A short public reason for an error: its message and, for a network failure, its code. */
export function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'failed';
  const cause = error.cause as { code?: unknown } | undefined;
  const code = typeof cause?.code === 'string' ? ` (${cause.code})` : '';
  return `${error.message}${code}`;
}

/** Runs `work` again after a network failure, up to `attempts` times in all. */
export async function retryNetwork<T>(
  work: () => Promise<T>,
  attempts = 4,
  clock: Clock = realClock,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!isNetworkFailure(error) || attempt >= attempts) throw error;
      await clock.sleep(3_000 * attempt);
    }
  }
}

/** Payout statuses that never change again but are not paid. */
const UNPAID_ENDINGS: ReadonlySet<string> = new Set([
  'blocked',
  'rejected',
  'cancelled',
  'failed',
  'needs_attention',
]);

/** Judges a payout status while waiting for `target`. */
export function payoutVerdict(status: string, target: string): 'done' | 'stop' | 'wait' {
  if (status === target) return 'done';
  return UNPAID_ENDINGS.has(status) ? 'stop' : 'wait';
}

// Every string the evidence file may hold matches one of these: a transaction
// hash, a uuid, a Stellar account or contract address, a timestamp, a whole
// number of minor units, or a short lower case word such as a step name or a
// status. Anything else, a secret seed, an API key, a cookie or a URL, fails.
const PUBLIC_STRINGS: readonly RegExp[] = [
  /^[0-9a-f]{64}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  /^[GC][A-Z2-7]{55}$/,
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/,
  /^(?:0|[1-9][0-9]{0,38})$/,
  /^[a-z][a-z0-9_:.-]{0,63}$/,
];

export class EvidenceRefused extends Error {
  constructor(where: string) {
    super(`evidence refused: ${where} is not a public id, hash or word`);
    this.name = 'EvidenceRefused';
  }
}

/** Throws unless every leaf is a number, a boolean, null or a string of a public shape. */
export function assertPublicOnly(value: unknown, where = '$'): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new EvidenceRefused(where);
    return;
  }
  if (typeof value === 'string') {
    // The value is never put in the message: it might be the very thing refused.
    if (!PUBLIC_STRINGS.some((re) => re.test(value))) throw new EvidenceRefused(where);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      assertPublicOnly(item, `${where}[${String(i)}]`);
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) throw new EvidenceRefused(`${where} key`);
      assertPublicOnly(item, `${where}.${key}`);
    }
    return;
  }
  throw new EvidenceRefused(where);
}

/** The evidence file's text: checked first, so a run never writes anything else. */
export function evidenceText(evidence: Json): string {
  assertPublicOnly(evidence);
  return `${JSON.stringify(evidence, null, 2)}\n`;
}

/** USDC on Stellar has seven decimals; amounts here are whole minor units. */
export const USDC_UNIT = 10_000_000n;

/** A Horizon balance such as "2.5000000" as minor units, without a float. */
export function horizonMinor(balance: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(balance);
  if (match === null) throw new Error('not a Horizon balance');
  const [, whole = '0', fraction = ''] = match;
  return BigInt(whole) * USDC_UNIT + BigInt(fraction.padEnd(7, '0'));
}

/** Minor units as the decimal string a Horizon payment takes. */
export function horizonAmount(minor: bigint): string {
  if (minor < 0n) throw new RangeError('negative amount');
  const whole = minor / USDC_UNIT;
  const fraction = (minor % USDC_UNIT).toString().padStart(7, '0');
  return `${whole.toString()}.${fraction}`;
}
