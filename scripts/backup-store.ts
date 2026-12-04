// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The off site store the nightly database backup writes to and the restore
// reads from: one S3 compatible bucket, Cloudflare R2 in production and a
// local server in CI. It does only what those two need, with Node's built ins
// and no SDK, so the backup workflow installs nothing it would have to trust:
//
//   put <file> <key>   upload a file, then check the stored size matches
//   get <key> <file>   download to a file only this user can read
//   list               every backup object, oldest first: key, bytes, time
//   latest             the key of the newest backup
//   prune <keep-key>   delete backups older than the retention, never <keep-key>
//   delete <key>       delete one backup object
//   make-bucket        create the bucket; for the local test server only
//
// Requests are signed with AWS Signature Version 4 and addressed path style
// (endpoint/bucket/key), which R2 and every local S3 server accept. Messages
// name the call and the key, never a credential or an answer's body.
//
// Run it with `node scripts/backup-store.ts <command>`. It reads R2_ACCOUNT_ID,
// R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET; BACKUP_S3_ENDPOINT,
// for a local server instead of the account's R2 endpoint, plain http on a
// loopback host only; BACKUP_S3_REGION, by default auto, which is R2's; and
// BACKUP_S3_PREFIX, the folder the backups are in, by default postgres/.
// It runs on Node's type stripping, so only erasable syntax and node: imports.

import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

/** Where every backup lives in the bucket, unless BACKUP_S3_PREFIX names another folder. */
export const PREFIX = 'postgres/';
/** How long a backup is kept, in days. The bucket's lifecycle rule is the backstop. */
export const RETENTION_DAYS = 30;

/** A backup and its checksum file: <prefix>ujira-20261204T031700Z.dump.age(.sha256). */
export function backupKeyPattern(prefix: string = PREFIX): RegExp {
  return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}ujira-(\\d{8}T\\d{6}Z)\\.dump\\.age(\\.sha256)?$`);
}
/** An idle connection longer than this fails the call; a large transfer that keeps moving does not. */
export const IDLE_TIMEOUT_MS = 120_000;
export const ATTEMPTS = 3;

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface StoreConfig {
  readonly endpoint: URL;
  readonly region: string;
  readonly bucket: string;
  /** The folder every backup key starts with, ending in a slash. */
  readonly prefix: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** A refusal or failure. The message never carries a credential. */
export class StoreError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim() ?? '';
  if (value === '') throw new StoreError(`${name} is not set`);
  return value;
}

/** The store from the environment, refusing anything that would send a key in the clear. */
export function storeConfig(env: NodeJS.ProcessEnv): StoreConfig {
  const bucket = required(env, 'R2_BUCKET');
  // The S3 rules for a bucket name, which R2 follows too.
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new StoreError('R2_BUCKET is not a valid bucket name');
  }
  const accessKeyId = required(env, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = required(env, 'R2_SECRET_ACCESS_KEY');
  const override = env['BACKUP_S3_ENDPOINT']?.trim() ?? '';
  let endpoint: URL;
  if (override !== '') {
    try {
      endpoint = new URL(override);
    } catch {
      throw new StoreError('BACKUP_S3_ENDPOINT is not a URL');
    }
    if (endpoint.username !== '' || endpoint.password !== '') {
      throw new StoreError('BACKUP_S3_ENDPOINT must not carry credentials');
    }
    if (endpoint.pathname !== '/' || endpoint.search !== '' || endpoint.hash !== '') {
      throw new StoreError('BACKUP_S3_ENDPOINT must be an origin only, such as http://127.0.0.1:9000');
    }
    if (endpoint.protocol === 'http:') {
      if (!LOOPBACK.has(endpoint.hostname)) {
        throw new StoreError('BACKUP_S3_ENDPOINT may use plain http on a loopback host only');
      }
    } else if (endpoint.protocol !== 'https:') {
      throw new StoreError('BACKUP_S3_ENDPOINT must be an http or https URL');
    }
  } else {
    const account = required(env, 'R2_ACCOUNT_ID');
    if (!/^[0-9a-f]{32}$/.test(account)) {
      throw new StoreError('R2_ACCOUNT_ID is not a Cloudflare account id (32 hex digits)');
    }
    endpoint = new URL(`https://${account}.r2.cloudflarestorage.com/`);
  }
  const region = env['BACKUP_S3_REGION']?.trim() || 'auto';
  if (!/^[a-z0-9-]{1,32}$/.test(region)) throw new StoreError('BACKUP_S3_REGION is not a region name');
  const prefix = env['BACKUP_S3_PREFIX']?.trim() || PREFIX;
  if (!/^[a-z0-9][a-z0-9-]{0,62}\/$/.test(prefix)) {
    throw new StoreError('BACKUP_S3_PREFIX must be one folder name ending in a slash, such as postgres/');
  }
  return { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey };
}

/** RFC 3986 encoding, as Signature Version 4 wants it: everything but A-Z a-z 0-9 - . _ ~. */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The path of an object, or of the bucket when the key is empty, each segment encoded once. */
export function objectPath(bucket: string, key: string): string {
  const segments = key === '' ? [bucket] : [bucket, ...key.split('/')];
  return `/${segments.map(encodeRfc3986).join('/')}`;
}

export interface SignInput {
  readonly method: string;
  /** Already encoded, as sent. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  /** Lower case names. host, x-amz-date and x-amz-content-sha256 must be among them. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadHash: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** YYYYMMDDTHHMMSSZ, the same as the x-amz-date header. */
  readonly amzDate: string;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

export function canonicalQuery(query: Readonly<Record<string, string>>): string {
  return Object.entries(query)
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/** The Authorization header for a request, per AWS Signature Version 4 for S3. */
export function authorization(input: SignInput): string {
  const names = Object.keys(input.headers)
    .map((name) => name.toLowerCase())
    .sort();
  const lowered = Object.fromEntries(
    Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const canonicalHeaders = names
    .map((name) => `${name}:${(lowered[name] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method,
    input.path,
    canonicalQuery(input.query),
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256Hex(canonicalRequest)].join(
    '\n',
  );
  const dateKey = hmac(`AWS4${input.secretAccessKey}`, day);
  const regionKey = hmac(dateKey, input.region);
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export function amzDate(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export interface StoredObject {
  readonly key: string;
  readonly bytes: number;
  readonly lastModified: string;
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&amp;/g, '&');
}

function tag(xml: string, name: string): string | undefined {
  const found = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1];
  return found === undefined ? undefined : decodeXml(found);
}

/** One page of a ListObjectsV2 answer. */
export function parseListPage(xml: string): {
  objects: StoredObject[];
  next: string | undefined;
} {
  const objects: StoredObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const entry = match[1] ?? '';
    const key = tag(entry, 'Key');
    const size = tag(entry, 'Size');
    const lastModified = tag(entry, 'LastModified') ?? '';
    if (key === undefined || size === undefined || !/^\d+$/.test(size)) {
      throw new StoreError('the list answer has an entry without a key or a size');
    }
    objects.push({ key, bytes: Number.parseInt(size, 10), lastModified });
  }
  const truncated = tag(xml, 'IsTruncated') === 'true';
  const next = truncated ? tag(xml, 'NextContinuationToken') : undefined;
  if (truncated && next === undefined) {
    throw new StoreError('the list answer is truncated with no continuation token');
  }
  return { objects, next };
}

/** The S3 error code of an answer's body, if it is a short word. */
function errorCodeOf(body: string): string {
  const code = tag(body, 'Code');
  return code !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : 'no error code';
}

/** When a backup was taken, from its key, or undefined for a key that is not a backup's. */
export function backupTime(key: string, prefix: string = PREFIX): number | undefined {
  const stamp = backupKeyPattern(prefix).exec(key)?.[1];
  if (stamp === undefined) return undefined;
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : at;
}

export interface PrunePlan {
  readonly remove: readonly string[];
  readonly keep: readonly string[];
  /** Objects under the prefix whose name is not a backup's, left alone. */
  readonly foreign: readonly string[];
}

/**
 * What to delete: every backup and checksum file taken more than `days` ago.
 * Refused unless `keepKey` names a backup in the list taken within the
 * retention, so a prune can never leave the bucket without a recent backup,
 * and that backup and its checksum are never deleted.
 */
export function planPrune(
  objects: readonly StoredObject[],
  nowMs: number,
  keepKey: string,
  days: number = RETENTION_DAYS,
  prefix: string = PREFIX,
): PrunePlan {
  const keepAt = backupTime(keepKey, prefix);
  if (keepAt === undefined || keepKey.endsWith('.sha256')) {
    throw new StoreError(`refusing to prune: ${keepKey} is not a backup key`);
  }
  if (!objects.some((object) => object.key === keepKey)) {
    throw new StoreError(`refusing to prune: ${keepKey} is not in the bucket`);
  }
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  if (keepAt < cutoff) {
    throw new StoreError(`refusing to prune: ${keepKey} is itself older than ${days} days`);
  }
  const protectedKeys = new Set([keepKey, `${keepKey}.sha256`]);
  const remove: string[] = [];
  const keep: string[] = [];
  const foreign: string[] = [];
  for (const object of objects) {
    const at = backupTime(object.key, prefix);
    if (at === undefined) foreign.push(object.key);
    else if (at < cutoff && !protectedKeys.has(object.key)) remove.push(object.key);
    else keep.push(object.key);
  }
  return { remove, keep, foreign };
}

/** The newest backup that has its checksum file beside it. */
export function latestBackup(
  objects: readonly StoredObject[],
  prefix: string = PREFIX,
): string | undefined {
  const keys = new Set(objects.map((object) => object.key));
  return objects
    .map((object) => object.key)
    .filter((key) => !key.endsWith('.sha256') && backupTime(key, prefix) !== undefined)
    .filter((key) => keys.has(`${key}.sha256`))
    .sort()
    .at(-1);
}

interface Answer {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface CallOptions {
  readonly method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  readonly key: string;
  readonly query?: Readonly<Record<string, string>>;
  /** A file to send as the body, with its SHA-256 and size. */
  readonly upload?: { readonly file: string; readonly sha256: string; readonly bytes: number };
  /** Where a 200 answer's body goes, instead of into memory. */
  readonly download?: string;
}

export class Store {
  private readonly config: StoreConfig;

  constructor(config: StoreConfig) {
    this.config = config;
  }

  private once(o: CallOptions): Promise<Answer> {
    const { endpoint, bucket, region, accessKeyId, secretAccessKey } = this.config;
    const path = objectPath(bucket, o.key);
    const query = o.query ?? {};
    const payloadHash = o.upload?.sha256 ?? EMPTY_SHA256;
    const date = amzDate(new Date());
    const signed: Record<string, string> = {
      host: endpoint.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': date,
    };
    const headers: Record<string, string> = {
      ...signed,
      authorization: authorization({
        method: o.method,
        path,
        query,
        headers: signed,
        payloadHash,
        region,
        accessKeyId,
        secretAccessKey,
        amzDate: date,
      }),
      'user-agent': 'ujira-backup-store',
    };
    if (o.upload !== undefined) {
      headers['content-length'] = String(o.upload.bytes);
      headers['content-type'] = 'application/octet-stream';
    }
    const search = canonicalQuery(query);
    const transport = endpoint.protocol === 'https:' ? https : http;
    return new Promise<Answer>((resolve, reject) => {
      const request = transport.request(
        {
          protocol: endpoint.protocol,
          hostname: endpoint.hostname.replace(/^\[|\]$/g, ''),
          port: endpoint.port === '' ? undefined : Number.parseInt(endpoint.port, 10),
          method: o.method,
          path: search === '' ? path : `${path}?${search}`,
          headers,
          timeout: IDLE_TIMEOUT_MS,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (o.download !== undefined && status === 200) {
            const part = `${o.download}.part`;
            pipeline(response, createWriteStream(part, { mode: 0o600 }))
              .then(async () => {
                await rename(part, o.download as string);
                resolve({ status, headers: response.headers, body: '' });
              })
              .catch(async (error: unknown) => {
                await rm(part, { force: true });
                reject(error instanceof Error ? error : new Error('the download failed'));
              });
            return;
          }
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            resolve({ status, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') });
          });
          response.on('error', reject);
        },
      );
      request.on('timeout', () => {
        request.destroy(new StoreError(`${o.method} ${o.key || '(bucket)'} stalled`));
      });
      request.on('error', reject);
      if (o.upload === undefined) {
        request.end();
      } else {
        pipeline(createReadStream(o.upload.file), request).catch(reject);
      }
    });
  }

  /** One call, tried again on a dropped connection or a 5xx answer. */
  private async call(o: CallOptions, ok: readonly number[]): Promise<Answer> {
    const what = `${o.method} ${o.key === '' ? '(bucket)' : o.key}`;
    let last = 'no answer';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      try {
        const answer = await this.once(o);
        if (ok.includes(answer.status)) return answer;
        last = `${answer.status} (${errorCodeOf(answer.body)})`;
        if (answer.status < 500) throw new StoreError(`the store answered ${last} to ${what}`, answer.status);
      } catch (error) {
        if (error instanceof StoreError && error.status !== undefined) throw error;
        const code = (error as { code?: unknown }).code;
        last = typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'a network error';
      }
      if (attempt < ATTEMPTS) {
        await new Promise((resolve) => {
          setTimeout(resolve, 2_000 * attempt);
        });
      }
    }
    throw new StoreError(`the store answered ${last} to ${what}, after ${ATTEMPTS} attempts`);
  }

  async makeBucket(): Promise<void> {
    await this.call({ method: 'PUT', key: '' }, [200]);
  }

  async put(file: string, key: string): Promise<{ bytes: number; sha256: string }> {
    const { size } = await stat(file);
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    const sha256 = hash.digest('hex');
    await this.call({ method: 'PUT', key, upload: { file, sha256, bytes: size } }, [200]);
    const head = await this.call({ method: 'HEAD', key }, [200]);
    const stored = Number.parseInt(head.headers['content-length'] ?? '', 10);
    if (stored !== size) {
      throw new StoreError(`${key} was stored with ${String(stored)} bytes, not ${String(size)}`);
    }
    return { bytes: size, sha256 };
  }

  async get(key: string, file: string): Promise<number> {
    await this.call({ method: 'GET', key, download: file }, [200]);
    await chmod(file, 0o600);
    return (await stat(file)).size;
  }

  async list(): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = { 'list-type': '2', prefix: this.prefix };
      if (token !== undefined) query['continuation-token'] = token;
      const answer = await this.call({ method: 'GET', key: '', query }, [200]);
      const page = parseListPage(answer.body);
      objects.push(...page.objects);
      token = page.next;
    } while (token !== undefined);
    return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  get prefix(): string {
    return this.config.prefix;
  }

  async delete(key: string): Promise<void> {
    await this.call({ method: 'DELETE', key }, [200, 204]);
  }
}

const USAGE =
  'usage: node scripts/backup-store.ts put <file> <key> | get <key> <file> | list | latest | prune <keep-key> | delete <key> | make-bucket';

function checkKey(key: string | undefined, prefix: string): string {
  if (key === undefined || !backupKeyPattern(prefix).test(key)) {
    throw new StoreError(
      `not a backup key: ${key ?? '(none)'}; expected ${prefix}ujira-YYYYMMDDTHHMMSSZ.dump.age`,
    );
  }
  return key;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  now: () => number = Date.now,
): Promise<number> {
  const [command, ...args] = argv;
  const store = new Store(storeConfig(env));
  switch (command) {
    case 'put': {
      const [file, key] = args;
      if (file === undefined || args.length !== 2) throw new StoreError(USAGE);
      const put = await store.put(file, checkKey(key, store.prefix));
      out(`put ${checkKey(key, store.prefix)} ${String(put.bytes)} ${put.sha256}`);
      return 0;
    }
    case 'get': {
      const [key, file] = args;
      if (file === undefined || args.length !== 2) throw new StoreError(USAGE);
      const bytes = await store.get(checkKey(key, store.prefix), file);
      out(`got ${checkKey(key, store.prefix)} ${String(bytes)}`);
      return 0;
    }
    case 'list': {
      for (const object of await store.list()) {
        out(`${object.key}\t${String(object.bytes)}\t${object.lastModified}`);
      }
      return 0;
    }
    case 'latest': {
      const latest = latestBackup(await store.list(), store.prefix);
      if (latest === undefined) {
        throw new StoreError(`no backup with a checksum file under ${store.prefix}`);
      }
      out(latest);
      return 0;
    }
    case 'prune': {
      const [keep] = args;
      if (keep === undefined || args.length !== 1) throw new StoreError(USAGE);
      const plan = planPrune(await store.list(), now(), keep, RETENTION_DAYS, store.prefix);
      for (const key of plan.remove) {
        await store.delete(key);
        out(`deleted ${key}`);
      }
      for (const key of plan.foreign) out(`left alone, not a backup name: ${key}`);
      out(
        `pruned ${String(plan.remove.length)} object(s) older than ${String(RETENTION_DAYS)} days; ${String(plan.keep.length)} kept`,
      );
      return 0;
    }
    case 'delete': {
      const [key] = args;
      if (args.length !== 1) throw new StoreError(USAGE);
      await store.delete(checkKey(key, store.prefix));
      out(`deleted ${checkKey(key, store.prefix)}`);
      return 0;
    }
    case 'make-bucket': {
      if (args.length !== 0) throw new StoreError(USAGE);
      await store.makeBucket();
      out('bucket created');
      return 0;
    }
    default:
      throw new StoreError(USAGE);
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2), process.env, (line) => {
    process.stdout.write(`${line}\n`);
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      // A StoreError's message is safe to print; anything else is named only.
      const message =
        error instanceof StoreError
          ? error.message
          : `an unexpected ${error instanceof Error ? error.name : 'error'}`;
      process.stderr.write(`backup-store: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
