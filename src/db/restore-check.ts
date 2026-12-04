// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The database half of a restore from an off site backup (scripts/db-restore.sh):
// where a restore may go, the roles and the empty database it goes into, and
// the checks run on what was restored.
//
// A restore never goes to the live database: a Render, Railway or Supabase
// host is refused, so is the host of any database URL in the environment, and
// so is any host but this machine unless RESTORE_ALLOW_REMOTE_HOST names it.
// Messages name the setting that failed, never a URL.
//
// The checks reuse the tenant catalog rules the database suites hold every
// migration to (testing/catalog.ts), so a restored database is judged by the
// same rules as the schema it came from.

import pg from 'pg';

import { MIGRATIONS_TABLE } from './migrate.js';
import { databaseHostKind } from './reset.js';
import {
  CATALOG_EXCEPTIONS,
  catalogProblems,
  SEALED_TABLES,
  tenantColumnsOf,
} from './testing/catalog.js';

/** Settings whose database is never a restore target. */
export const LIVE_DATABASE_KEYS = [
  'BACKUP_DATABASE_URL',
  'UJIRA_DB_APP_URL',
  'UJIRA_DB_WORKER_URL',
  'UJIRA_DB_READER_URL',
  'UJIRA_DB_MIGRATOR_URL',
  'UJIRA_DB_BOOTSTRAP_URL',
] as const;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
/** Every restored database is named so; nothing else is ever created or dropped. */
export const RESTORE_DATABASE_NAME = /^ujira_restore_[a-z0-9_]{1,40}$/;

export class RestoreRefusedError extends Error {
  override readonly name = 'RestoreRefusedError';
}

export interface RestoreTarget {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
  readonly remote: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

function hostOf(raw: string): string | undefined {
  try {
    return new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** The scratch server a restore may write to, or a RestoreRefusedError saying why not. */
export function restoreTarget(env: Env): RestoreTarget {
  const raw = env['RESTORE_TARGET_ADMIN_URL']?.trim() ?? '';
  if (raw === '') throw new RestoreRefusedError('RESTORE_TARGET_ADMIN_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RestoreRefusedError('RESTORE_TARGET_ADMIN_URL is not a URL');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new RestoreRefusedError('RESTORE_TARGET_ADMIN_URL must start with postgresql://');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new RestoreRefusedError('RESTORE_TARGET_ADMIN_URL must carry no query');
  }
  if (url.username === '' || url.password === '') {
    throw new RestoreRefusedError('RESTORE_TARGET_ADMIN_URL must name a login and its password');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (databaseHostKind(host) === 'hosted') {
    throw new RestoreRefusedError(
      'RESTORE_TARGET_ADMIN_URL names a hosted database (Render, Railway or Supabase); restore into a scratch server only',
    );
  }
  for (const key of LIVE_DATABASE_KEYS) {
    const live = env[key]?.trim() ?? '';
    if (live !== '' && hostOf(live) === host) {
      throw new RestoreRefusedError(
        `RESTORE_TARGET_ADMIN_URL names the same host as ${key}; restore into a scratch server only`,
      );
    }
  }
  const remote = !LOOPBACK.has(host);
  if (remote && (env['RESTORE_ALLOW_REMOTE_HOST']?.trim().toLowerCase() ?? '') !== host) {
    throw new RestoreRefusedError(
      'RESTORE_TARGET_ADMIN_URL names a host that is not this machine; set RESTORE_ALLOW_REMOTE_HOST to that host to use a scratch server on purpose',
    );
  }
  return {
    host,
    port: url.port === '' ? '5432' : url.port,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    remote,
  };
}

function unquote(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).replace(/""/g, '"')
    : trimmed;
}

const NOT_ROLES = new Set(['PUBLIC', 'CURRENT_USER', 'SESSION_USER', 'CURRENT_ROLE']);

/**
 * Every role the schema of a dump names: owners, grantees, policy roles and
 * the roles of default privileges. Roles belong to the server, not the
 * database, so a dump does not carry them; the restore makes them first.
 */
export function rolesInSchemaSql(sql: string): string[] {
  const found = new Set<string>();
  const add = (list: string): void => {
    for (const name of list.split(',')) {
      const role = unquote(name);
      if (role !== '' && !NOT_ROLES.has(role.toUpperCase()) && !role.startsWith('pg_')) {
        found.add(role);
      }
    }
  };
  for (const match of sql.matchAll(/ OWNER TO ("(?:[^"]|"")+"|[^\s;]+);/g)) add(match[1] ?? '');
  for (const match of sql.matchAll(/^ALTER DEFAULT PRIVILEGES FOR ROLE ("(?:[^"]|"")+"|\S+)/gm)) {
    add(match[1] ?? '');
  }
  for (const match of sql.matchAll(
    /^(?:ALTER DEFAULT PRIVILEGES .*?)?(?:GRANT|REVOKE) .*? (?:TO|FROM) (.+?)(?: WITH GRANT OPTION)?(?: GRANTED BY .+?)?;$/gm,
  )) {
    add(match[1] ?? '');
  }
  for (const match of sql.matchAll(
    /^CREATE POLICY .*? TO (.+?)(?: USING \(| WITH CHECK \(|;$)/gm,
  )) {
    add(match[1] ?? '');
  }
  return [...found].sort();
}

/**
 * The column options a standard Postgres takes. A hosted server can keep its
 * own beside them: Render's sets pg_attver on the job queue's columns, and
 * pg_dump writes it into the dump like any other, where a standard Postgres
 * refuses it and the restore stops.
 */
export const STANDARD_COLUMN_OPTIONS: ReadonlySet<string> = new Set([
  'n_distinct',
  'n_distinct_inherited',
]);

// The one statement pg_dump writes for a column's options, on a line of its
// own, and one option in it: a name, and a plain or single quoted value.
const COLUMN_OPTIONS = /^ALTER TABLE ONLY (.+) ALTER COLUMN (.+) SET \((.+)\);$/;
const COLUMN_OPTION = /^[a-z_][a-z0-9_]*=(?:'(?:[^']|'')*'|[^',\s][^',]*)$/;

// Splits on the commas outside quotes. Undefined when a quote is left open.
function splitOptions(text: string): string[] | undefined {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of text) {
    if (ch === "'") quoted = !quoted;
    if (ch === ',' && !quoted) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (quoted) return undefined;
  parts.push(current.trim());
  return parts;
}

export interface StrippedLine {
  /** The line to restore, or null when nothing of it is left. */
  readonly line: string | null;
  /** Each option left out, with the column it was on. */
  readonly leftOut: readonly string[];
}

/**
 * One line of a schema restore, with the column options a standard Postgres
 * does not know taken out of it. Only the exact statement pg_dump writes for
 * column options is read; every other line, and any such statement that is
 * not quite that shape, passes through untouched, so the server still stops
 * the restore at anything else it refuses.
 */
export function stripColumnOptions(line: string): StrippedLine {
  const unchanged = { line, leftOut: [] };
  const match = COLUMN_OPTIONS.exec(line);
  if (match === null) return unchanged;
  const [, table, column, list] = match;
  const options = splitOptions(list ?? '');
  if (options === undefined || !options.every((option) => COLUMN_OPTION.test(option))) {
    return unchanged;
  }
  const name = (option: string): string => option.slice(0, option.indexOf('='));
  const kept = options.filter((option) => STANDARD_COLUMN_OPTIONS.has(name(option)));
  if (kept.length === options.length) return unchanged;
  const leftOut = options
    .filter((option) => !STANDARD_COLUMN_OPTIONS.has(name(option)))
    .map((option) => `${option} of ${table ?? ''}.${column ?? ''}`);
  return {
    line:
      kept.length === 0
        ? null
        : `ALTER TABLE ONLY ${table ?? ''} ALTER COLUMN ${column ?? ''} SET (${kept.join(', ')});`,
    leftOut,
  };
}

export interface MigrationStatus {
  readonly latest: string | undefined;
  readonly applied: number;
  /** In this checkout and not in the backup: the backup predates them. */
  readonly pending: readonly string[];
  /** In the backup and not in this checkout: it was made by a newer release. */
  readonly unknown: readonly string[];
}

export function migrationStatus(
  applied: readonly string[],
  files: readonly string[],
): MigrationStatus {
  const strip = (name: string): string => name.replace(/\.sql$/, '');
  const known = new Set(files.map(strip));
  const done = applied.map(strip);
  const doneSet = new Set(done);
  return {
    latest: done.at(-1),
    applied: done.length,
    pending: [...known].filter((name) => !doneSet.has(name)).sort(),
    unknown: done.filter((name) => !known.has(name)),
  };
}

/** The queue's job tables, whose rows a backup does not carry. */
export function isQueueJobTable(table: string): boolean {
  return table.startsWith('graphile_worker.') && table !== 'graphile_worker.migrations';
}

/**
 * The record of stored backups, which the backup job writes after its dump,
 * so the source always holds the backup being restored and the copy does not.
 */
export const BACKUP_RECORD_TABLE = 'ops.backup_completions';

export function compareCounts(
  expected: Readonly<Record<string, number>>,
  actual: Readonly<Record<string, number>>,
): string[] {
  const differences: string[] = [];
  const tables = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const shown = (n: number | undefined): string => (n === undefined ? 'absent' : String(n));
  for (const table of [...tables].sort()) {
    if (isQueueJobTable(table) || table === BACKUP_RECORD_TABLE) continue;
    const want = expected[table];
    const got = actual[table];
    if (want !== got) {
      differences.push(`${table}: ${shown(want)} in the source, ${shown(got)} restored`);
    }
  }
  return differences;
}

/** The row count of every table outside the system schemas. */
export async function rowCounts(client: pg.ClientBase): Promise<Record<string, number>> {
  const tables = await client.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p')
        and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
      order by 1`,
  );
  const counts: Record<string, number> = {};
  for (const { name } of tables.rows) {
    // The name is quoted by format('%I'), so it can go into the statement.
    const result = await client.query<{ n: string }>(`select count(*)::text as n from ${name}`);
    counts[name] = Number.parseInt(result.rows[0]?.n ?? '0', 10);
  }
  return counts;
}

/** Tenant rows that do not belong to a project of their own principal, per table. */
async function strayTenantRows(
  client: pg.ClientBase,
): Promise<{ tables: number; stray: string[] }> {
  const sealed = Object.keys(SEALED_TABLES);
  const tables = await client.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'ujira' and c.relkind in ('r', 'p')
      order by 1`,
  );
  const stray: string[] = [];
  let checked = 0;
  for (const { name } of tables.rows) {
    if (CATALOG_EXCEPTIONS.includes(name) || sealed.includes(name) || name === 'ujira.principals') {
      continue;
    }
    const columns = tenantColumnsOf(name);
    const principal = client.escapeIdentifier(columns.principal);
    let sql: string;
    if (name === 'ujira.projects' || columns.project === null) {
      sql = `select count(*)::text as n from ${name} as r
              where not exists (select from ujira.principals as p where p.id = r.${principal})`;
    } else {
      const project = client.escapeIdentifier(columns.project);
      sql = `select count(*)::text as n from ${name} as r
              where not exists (
                select from ujira.projects as p
                 where p.id = r.${project} and p.principal_id = r.${principal})`;
    }
    checked += 1;
    try {
      const result = await client.query<{ n: string }>(sql);
      const n = Number.parseInt(result.rows[0]?.n ?? '0', 10);
      if (n !== 0) stray.push(`${name}: ${String(n)} row(s)`);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      stray.push(`${name}: could not be checked (${typeof code === 'string' ? code : 'error'})`);
    }
  }
  return { tables: checked, stray };
}

export interface RestoreCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
  readonly lines?: readonly string[];
}

/**
 * The checks on a restored database: the migrations against the files of
 * this checkout, the tenant catalog rules, tenant rows outside their tenant,
 * the rows of every table, and, given the source's counts, that they match.
 */
export async function runRestoreChecks(
  client: pg.ClientBase,
  files: readonly string[],
  expected: Readonly<Record<string, number>> | undefined,
): Promise<{ checks: RestoreCheck[]; counts: Record<string, number> }> {
  const checks: RestoreCheck[] = [];

  const ledger = await client.query<{ name: string }>(
    `select name from public.${MIGRATIONS_TABLE} order by run_on, id`,
  );
  const status = migrationStatus(
    ledger.rows.map((row) => row.name),
    files,
  );
  checks.push({
    name: 'migrations',
    pass: status.applied > 0 && status.unknown.length === 0,
    detail:
      `${String(status.applied)} applied, latest ${status.latest ?? 'none'}; ` +
      `${String(status.pending.length)} in this checkout not in the backup, ` +
      `${String(status.unknown.length)} in the backup not in this checkout`,
    lines: [
      ...status.unknown.map(
        (name) => `in the backup only (check out the release that made it): ${name}`,
      ),
      ...status.pending.map((name) => `not in the backup (newer than it): ${name}`),
    ],
  });

  const problems = await catalogProblems(client);
  checks.push({
    name: 'tenant catalog',
    pass: problems.length === 0,
    detail: `${String(problems.length)} problem(s) with the tenant rules`,
    lines: problems,
  });

  const integrity = await strayTenantRows(client);
  checks.push({
    name: 'tenant integrity',
    pass: integrity.stray.length === 0,
    detail: `${String(integrity.tables)} tenant tables, ${String(integrity.stray.length)} with rows outside a project of their principal`,
    lines: integrity.stray,
  });

  const counts = await rowCounts(client);
  const tables = Object.keys(counts);
  const rows = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const principals = counts['ujira.principals'] ?? 0;
  checks.push({
    name: 'row counts',
    pass: tables.length > 0 && principals > 0,
    detail: `${String(tables.length)} tables, ${String(rows)} rows, ${String(principals)} principal(s)`,
    lines: Object.entries(counts).map(([table, n]) => `${table} ${String(n)}`),
  });

  if (expected !== undefined) {
    const differences = compareCounts(expected, counts);
    checks.push({
      name: 'counts match the source',
      pass: differences.length === 0,
      detail: `${String(differences.length)} table(s) differ; the queue's job tables and the backup record are not compared`,
      lines: differences,
    });
  }
  return { checks, counts };
}

export function restoreReport(o: {
  readonly key: string;
  readonly bytes: string;
  readonly database: string;
  readonly timings: readonly (readonly [string, number])[];
  readonly checks: readonly RestoreCheck[];
}): { text: string; pass: boolean } {
  const pass = o.checks.length > 0 && o.checks.every((check) => check.pass);
  const pad = (text: string, width: number): string => text.padEnd(width);
  const counts = o.checks.find((check) => check.name === 'row counts')?.lines ?? [];
  const lines = [
    'restore report',
    `  backup    ${o.key} (${o.bytes} bytes)`,
    `  restored  into ${o.database}`,
    '',
    '  phase       ms',
    ...o.timings.map(([phase, ms]) => `  ${pad(phase, 10)}  ${String(ms)}`),
    '',
    '  check                     result  detail',
    ...o.checks.flatMap((check) => [
      `  ${pad(check.name, 24)}  ${check.pass ? 'PASS' : 'FAIL'}    ${check.detail}`,
      ...(check.name === 'row counts' ? [] : (check.lines ?? []).map((line) => `      ${line}`)),
    ]),
    '',
    '  rows per table',
    ...counts.map((line) => `      ${line}`),
    '',
    `RESULT: ${pass ? 'PASS' : 'FAIL'}`,
  ];
  return { text: `${lines.join('\n')}\n`, pass };
}

/** A client for the scratch server. One elsewhere must offer TLS, checked against the system roots. */
export function restoreClient(target: RestoreTarget, database: string): pg.Client {
  return new pg.Client({
    host: target.host,
    port: Number.parseInt(target.port, 10),
    user: target.user,
    password: target.password,
    database,
    connectionTimeoutMillis: 20_000,
    ...(target.remote ? { ssl: { rejectUnauthorized: true } } : {}),
  });
}

function restoreDatabase(name: string | undefined): string {
  if (name === undefined || !RESTORE_DATABASE_NAME.test(name)) {
    throw new RestoreRefusedError(
      'the database must be named ujira_restore_<letters, digits or _>',
    );
  }
  return name;
}

/**
 * Makes the roles the dump names that the server lacks, without login, and
 * the empty database. Refused unless the login is a superuser, which a
 * restore needs to give every object its owner, grants and policies back,
 * and refused if the database exists.
 */
export async function prepareRestore(
  target: RestoreTarget,
  database: string,
  schemaSql: string,
): Promise<string> {
  const name = restoreDatabase(database);
  const client = restoreClient(target, 'postgres');
  await client.connect();
  try {
    const me = await client.query<{ rolsuper: boolean }>(
      'select rolsuper from pg_roles where rolname = current_user',
    );
    if (me.rows[0]?.rolsuper !== true) {
      throw new RestoreRefusedError(
        'the target login must be a superuser of the scratch server, to restore owners, grants and policies as they were',
      );
    }
    const exists = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (exists.rowCount !== 0) throw new RestoreRefusedError(`the database ${name} exists already`);
    const roles = rolesInSchemaSql(schemaSql);
    let created = 0;
    for (const role of roles) {
      const found = await client.query('select 1 from pg_roles where rolname = $1', [role]);
      if (found.rowCount !== 0) continue;
      await client.query(`create role ${client.escapeIdentifier(role)} nologin`);
      created += 1;
    }
    await client.query(`create database ${client.escapeIdentifier(name)}`);
    return `the dump names ${String(roles.length)} role(s), ${String(created)} created without login; database ${name} created`;
  } finally {
    await client.end();
  }
}

export async function dropRestore(target: RestoreTarget, database: string): Promise<void> {
  const name = restoreDatabase(database);
  const client = restoreClient(target, 'postgres');
  await client.connect();
  try {
    await client.query(`drop database if exists ${client.escapeIdentifier(name)} with (force)`);
  } finally {
    await client.end();
  }
}

/** The checks on a restored database, over its own connection. */
export async function checkRestore(
  target: RestoreTarget,
  database: string,
  files: readonly string[],
  expected: Readonly<Record<string, number>> | undefined,
): Promise<RestoreCheck[]> {
  const client = restoreClient(target, restoreDatabase(database));
  await client.connect();
  try {
    return (await runRestoreChecks(client, files, expected)).checks;
  } finally {
    await client.end();
  }
}

/** The row counts of the database at a URL, for a test to compare a restore with its source. */
export async function rowCountsAt(url: string): Promise<Record<string, number>> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 20_000 });
  await client.connect();
  try {
    return await rowCounts(client);
  } finally {
    await client.end();
  }
}
