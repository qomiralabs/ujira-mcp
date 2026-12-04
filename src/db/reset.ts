// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// `npm run db:reset` drops the development database, migrates it from empty
// and seeds it; `npm run db:seed` seeds what is there. Both write to whatever
// the URLs name, and dropping a database cannot be undone, so the target is
// checked before any connection is opened:
//
// - every URL names the same host, port and database, so the database that is
//   dropped is the one that is seeded;
// - the host is a loopback address, or the one host named in
//   UJIRA_DB_RESET_ALLOW_HOST, a deliberate opt in for a shared development
//   server;
// - a Render, Railway or Supabase host is refused even when named there,
//   because those are where the real databases live;
// - nothing runs with NODE_ENV=production or a network other than testnet;
// - the server's own databases (postgres, the templates) are never dropped.
//
// Messages name the variable that failed, never its value: a URL carries a
// password.

import pg from 'pg';

import {
  loadDatabaseConfig,
  DATABASE_ENVIRONMENT_KEYS,
  type DatabaseEnvironment,
} from './config.js';
import { createDatabase, type DatabaseKeys } from './database.js';
import {
  main as migrate,
  migrationTransport,
  type CliEnvironment,
  type CliOutput,
} from './migrate-cli.js';
import type { MigrationTls } from './migrate.js';
import type { AccountParser } from './repositories/values.js';
import { seedDevelopment, type SeedReport } from './seed.js';

export const RESET_ALLOW_HOST_KEY = 'UJIRA_DB_RESET_ALLOW_HOST';

// Every URL the reset or the seed connects with. The migrator's is required;
// the others must agree with it when set.
const URL_KEYS = [
  'UJIRA_DB_MIGRATOR_URL',
  'UJIRA_DB_BOOTSTRAP_URL',
  'UJIRA_DB_APP_URL',
  'UJIRA_DB_WORKER_URL',
  'UJIRA_DB_READER_URL',
] as const;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// Where the hosted databases live: Render (external names, and the bare
// dpg- names its private network uses), Railway (public proxies and the
// private network) and Supabase.
const HOSTED_DATABASES: readonly RegExp[] = [
  /(^|\.)render\.com$/,
  /(^|\.)onrender\.com$/,
  /^dpg-[a-z0-9-]+$/,
  /(^|\.)railway\.app$/,
  /(^|\.)railway\.internal$/,
  /(^|\.)rlwy\.net$/,
  /(^|\.)supabase\.(co|com)$/,
];

const SERVER_DATABASES: ReadonlySet<string> = new Set(['postgres', 'template0', 'template1']);

// A plain lower case identifier, so the name can be quoted into DDL safely.
const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

// Bounds on the drop and create, so a server that stops answering cannot hang
// the command.
const CONNECT_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 60_000;

export class ResetRefusedError extends Error {
  override readonly name = 'ResetRefusedError';
}

export interface ResetTarget {
  readonly host: string;
  readonly port: string;
  readonly database: string;
}

function refuse(message: string): never {
  throw new ResetRefusedError(message);
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

function targetOf(key: string, raw: string): ResetTarget {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    refuse(`${key} is not a URL`);
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    refuse(`${key} must start with postgresql://`);
  }
  return {
    host: url.hostname.toLowerCase(),
    port: url.port === '' ? '5432' : url.port,
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

// The database the reset and the seed may write to, or a ResetRefusedError
// saying why not.
/** Where a database URL points: this machine, a hosted provider, or some other host. */
export type DatabaseHostKind = 'loopback' | 'hosted' | 'remote';

export function databaseHostKind(host: string): DatabaseHostKind {
  if (HOSTED_DATABASES.some((pattern) => pattern.test(host))) return 'hosted';
  return LOOPBACK_HOSTS.has(host) ? 'loopback' : 'remote';
}

export interface DatabaseTarget extends ResetTarget {
  /** The setting the URL came from. */
  readonly key: string;
  readonly kind: DatabaseHostKind;
}

/**
 * Every database URL that is set, by host and database name only, so a
 * command that writes can say where it would write without repeating a
 * password. A value that is not a postgresql URL is refused.
 */
export function databaseTargets(env: CliEnvironment): DatabaseTarget[] {
  const found: DatabaseTarget[] = [];
  for (const key of URL_KEYS) {
    const raw = env[key];
    if (!isSet(raw)) continue;
    const target = targetOf(key, raw);
    found.push({ ...target, key, kind: databaseHostKind(target.host) });
  }
  return found;
}

export function resetTarget(env: CliEnvironment): ResetTarget {
  if (env['NODE_ENV'] === 'production') refuse('NODE_ENV is production');
  const network = env['UJIRA_NETWORK'];
  if (isSet(network) && network !== 'testnet') {
    refuse('UJIRA_NETWORK names a network other than testnet');
  }
  const migrator = env['UJIRA_DB_MIGRATOR_URL'];
  if (!isSet(migrator)) refuse('set UJIRA_DB_MIGRATOR_URL to the development database');
  const target = targetOf('UJIRA_DB_MIGRATOR_URL', migrator);
  const allowed = env[RESET_ALLOW_HOST_KEY]?.trim().toLowerCase() ?? '';

  for (const key of URL_KEYS) {
    const raw = env[key];
    if (!isSet(raw)) continue;
    const other = targetOf(key, raw);
    if (HOSTED_DATABASES.some((pattern) => pattern.test(other.host))) {
      refuse(`${key} names a hosted database (Render, Railway or Supabase), which is never reset`);
    }
    if (!LOOPBACK_HOSTS.has(other.host) && other.host !== allowed) {
      refuse(
        `${key} names a host that is not loopback; set ${RESET_ALLOW_HOST_KEY} to that host to reset a development server on purpose`,
      );
    }
    if (
      other.host !== target.host ||
      other.port !== target.port ||
      other.database !== target.database
    ) {
      refuse(`${key} names another database than UJIRA_DB_MIGRATOR_URL`);
    }
  }
  if (!DATABASE_NAME.test(target.database)) {
    refuse('the database name must be a plain lower case identifier');
  }
  if (SERVER_DATABASES.has(target.database)) {
    refuse(`the server database ${target.database} is never reset`);
  }
  return target;
}

// Drops the target database and creates it empty, from the server's
// maintenance database. Connections still open to it are ended first.
export async function recreateDatabase(
  migratorUrl: string,
  target: ResetTarget,
  tls: MigrationTls | undefined,
): Promise<void> {
  // Checked again here, so no caller can reach the DDL with a name the
  // target check would refuse.
  if (!DATABASE_NAME.test(target.database) || SERVER_DATABASES.has(target.database)) {
    refuse('the database name must be a plain lower case identifier, and not a server database');
  }
  const name = `"${target.database}"`;
  const maintenance = new URL(migratorUrl);
  maintenance.pathname = '/postgres';
  const client = new pg.Client({
    connectionString: maintenance.toString(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: STATEMENT_TIMEOUT_MS,
    ...(tls === undefined ? {} : { ssl: { ...tls } }),
  });
  await client.connect();
  try {
    await client.query(`drop database if exists ${name} with (force)`);
    await client.query(`create database ${name}`);
  } finally {
    await client.end();
  }
}

function databaseEnvironment(env: CliEnvironment): DatabaseEnvironment {
  return Object.fromEntries(DATABASE_ENVIRONMENT_KEYS.map((key) => [key, env[key]]));
}

async function seed(
  env: CliEnvironment,
  accounts: AccountParser,
  keys: DatabaseKeys,
): Promise<SeedReport> {
  const db = createDatabase(loadDatabaseConfig(databaseEnvironment(env)), {}, keys);
  try {
    return await seedDevelopment(db, accounts);
  } finally {
    await db.close();
  }
}

const USAGE = 'usage: npm run db:reset, or npm run db:seed';

// Runs `reset` or `seed` and returns the exit code.
export async function runDevelopmentReset(
  argv: readonly string[],
  env: CliEnvironment,
  output: CliOutput,
  accounts: AccountParser,
  // The seed writes recipients, whose labels are sealed. Read just before it,
  // so a refused run never needs them.
  keys: () => DatabaseKeys = () => ({}),
): Promise<number> {
  const [command, ...rest] = argv;
  const name = command === 'seed' ? 'db:seed' : 'db:reset';
  const fail = (message: string): number => {
    output.err(`${name}: ${message}`);
    return 1;
  };
  if ((command !== 'reset' && command !== 'seed') || rest.length > 0) return fail(USAGE);
  let target: ResetTarget;
  try {
    target = resetTarget(env);
  } catch (error) {
    if (error instanceof ResetRefusedError) return fail(`refused: ${error.message}`);
    throw error;
  }
  try {
    if (command === 'reset') {
      const transport = migrationTransport(env, URL_KEYS);
      if (!transport.ok) return fail(`refused: ${transport.message}`);
      // resetTarget has checked it is set.
      await recreateDatabase(env['UJIRA_DB_MIGRATOR_URL'] ?? '', target, transport.tls);
      output.out(`db:reset: dropped and created ${target.database}`);
      const migrated = await migrate(['up'], env, output);
      if (migrated !== 0) return migrated;
    }
    const report = await seed(env, accounts, keys());
    output.out(
      `${name}: wrote ${String(report.projectsCreated)} project(s), found ${String(report.projectsFound)} already seeded; ` +
        `the seed holds ${String(report.principals)} principals, ${String(report.projects)} projects, ` +
        `${String(report.mandates)} mandates, ${String(report.recipients)} recipients and ${String(report.payouts)} payouts`,
    );
    return 0;
  } catch (error) {
    // The message only: a driver error object can carry its connection
    // settings, and printing it whole would print them.
    return fail(error instanceof Error ? error.message : 'the run failed');
  }
}
