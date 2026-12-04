// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Where the database lives and how hard this process may lean on it. Four
// roles, each with its own pool: the app writes through the transaction
// pooler, the worker listens on a session connection, the reader reads, and
// the migrator runs migrations. The reader has no URL of its own unless one
// is given: it logs in as the app, which reads under the same policies, so a
// deployment needs only the three logins it already has. The web and worker
// roles load the first three only: the migrator's login stays with the
// migration step and the commands, never in a process that takes traffic.
//
// TLS is pinned by default: the server is verified against the roots in
// tls.ts, and a URL may not carry an ssl parameter, because pg would let one
// replace or disable that. `UJIRA_DB_TLS=off` exists for a local Postgres and
// is refused for any host that is not loopback.
//
// The database is Render Postgres. Its pooler is PgBouncer in transaction
// mode on port 6432, which delivers no LISTEN notification and cannot hold
// the migration tool's session scoped advisory lock, so the worker and the
// migrator connect to the server directly on 5432. The connection budget is
// the plan's, measured on the instance (docs/spikes/render-postgres.md). The
// statement and lock limits stay under 8 s, the bound the first pooler had
// and the roles migration still assumes. The defaults are deliberately
// small; the deploy tunes them against real traffic.

import { ConnectionUrl } from './connection-url.js';
import { DatabaseConfigError } from './errors.js';
import { PINNED_TLS } from './tls.js';

export type TlsMode = 'pinned' | 'off';

export interface DatabaseEnvironment {
  UJIRA_DB_TLS?: string | undefined;
  UJIRA_DB_APP_URL?: string | undefined;
  UJIRA_DB_WORKER_URL?: string | undefined;
  UJIRA_DB_MIGRATOR_URL?: string | undefined;
  UJIRA_DB_READER_URL?: string | undefined;
  UJIRA_DB_POOL_SIZE?: string | undefined;
  UJIRA_DB_ACQUIRE_TIMEOUT_MS?: string | undefined;
  UJIRA_DB_STATEMENT_TIMEOUT_MS?: string | undefined;
  UJIRA_DB_LOCK_TIMEOUT_MS?: string | undefined;
}

// Every variable above, as a value rather than a type, so a test can
// compare the set with db/.env.example. The object is written as a map and
// checked against the interface, which makes it exhaustive in both
// directions: a field added to DatabaseEnvironment and not named here
// fails typecheck for a missing property, and a name here the interface
// does not declare fails for an unknown one. The template test closes the
// third direction, that a variable named in both is actually read.
const ENVIRONMENT_KEY_MAP = {
  UJIRA_DB_TLS: true,
  UJIRA_DB_APP_URL: true,
  UJIRA_DB_WORKER_URL: true,
  UJIRA_DB_MIGRATOR_URL: true,
  UJIRA_DB_READER_URL: true,
  UJIRA_DB_POOL_SIZE: true,
  UJIRA_DB_ACQUIRE_TIMEOUT_MS: true,
  UJIRA_DB_STATEMENT_TIMEOUT_MS: true,
  UJIRA_DB_LOCK_TIMEOUT_MS: true,
} satisfies Record<keyof DatabaseEnvironment, true>;

export const DATABASE_ENVIRONMENT_KEYS: readonly (keyof DatabaseEnvironment)[] = Object.freeze(
  Object.keys(ENVIRONMENT_KEY_MAP) as (keyof DatabaseEnvironment)[],
);

export interface RoleConnection {
  // Held rather than a string, so printing the configuration, or an error
  // that carries it, prints a placeholder instead of the password.
  readonly url: ConnectionUrl;
  readonly poolSize: number;
}

export interface DatabaseConfig {
  // `pinned` verifies the server against the certificate in tls.ts.
  // `off` is accepted only for a loopback host, which is how a local
  // container or a developer's own Postgres is reached; it is refused for
  // any other host, so it cannot be used to drop TLS to a real server.
  readonly tls: TlsMode;
  readonly tlsOptions: typeof PINNED_TLS | undefined;
  readonly app: RoleConnection;
  readonly worker: RoleConnection;
  readonly reader: RoleConnection;
  // Absent in the services. The migrator owns the schema and is not bound by
  // row level security, so a process that faces the internet never holds it.
  readonly migration: RoleConnection | undefined;
  readonly acquireTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
}

/** The tools that migrate, reset or measure every login: all four of them. */
export interface FullDatabaseConfig extends DatabaseConfig {
  readonly migration: RoleConnection;
}

// The Render basic_256mb plan allows 100 client connections; the server
// reports max_connections 103, the rest kept for Render's own roles.
// `reservedForUs` is what one process may hold as server backends: its
// direct pools and the job runner's. Pools behind the transaction pooler
// are not counted, since PgBouncer multiplexes them over a server pool of
// its own. The rest leaves room for Render's monitoring and PgBouncer's
// own server connections, a second instance during a deploy, a migration
// running beside the services and a person with psql.
export const CONNECTION_BUDGET = Object.freeze({
  maxConnections: 100,
  reservedForUs: 30,
});

// One process. UJIRA_DB_POOL_SIZE sizes the two pools that carry traffic,
// the app's and the worker's; the reader and the migrator stay small. A
// deployment that runs several instances divides the budget by the
// instance count rather than raising these.
export const POOL_DEFAULTS = Object.freeze({
  app: 5,
  worker: 5,
  reader: 2,
  migration: 1,
});

// Under 8 s. Render's PgBouncer sets no query limit of its own; the bound
// is kept because the app role's server side limits in the roles migration
// are sized under it, and a client limit above those is never the one that
// fires.
const TIMEOUT_DEFAULTS = Object.freeze({
  acquireTimeoutMs: 5_000,
  statementTimeoutMs: 5_000,
  lockTimeoutMs: 3_000,
});
const TIMEOUT_CEILING_MS = 8_000;

// Transaction poolers: 6432 is PgBouncer, which is where Render runs it, and
// 6543 is Supavisor, refused too so a URL copied from the earlier host
// cannot slip through. The worker cannot use one, because it delivers no
// LISTEN notification, and nor can the migrator, whose advisory lock is held
// in the session. Both are measured in docs/spikes/render-postgres.md. The
// rule is written as a refusal of these ports rather than a demand for
// 5432, so a local Postgres on any other port still works.
const TRANSACTION_POOLER_PORTS: ReadonlySet<string> = new Set(['6432', '6543']);

type Role = keyof typeof POOL_DEFAULTS;

const URL_KEYS: Readonly<Record<Role, keyof DatabaseEnvironment>> = {
  app: 'UJIRA_DB_APP_URL',
  worker: 'UJIRA_DB_WORKER_URL',
  reader: 'UJIRA_DB_READER_URL',
  migration: 'UJIRA_DB_MIGRATOR_URL',
};

// A role whose URL may be left out, and the role whose URL it then uses.
const URL_FALLBACKS: Readonly<Partial<Record<Role, Role>>> = { reader: 'app' };

// The roles UJIRA_DB_POOL_SIZE sizes.
const SIZED_BY_POOL_SIZE: ReadonlySet<Role> = new Set<Role>(['app', 'worker']);

// The only query parameters a database URL may carry. `options` is
// deliberately absent: it reaches the server as a startup parameter and can
// set session level state.
const ALLOWED_URL_PARAMETERS: ReadonlySet<string> = new Set([
  'application_name',
  'connect_timeout',
]);

// Hosts for which TLS may be turned off: a local Postgres or a test
// container, never anything reachable over a network.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// Roles that need a session connection, never a transaction pooler.
const SESSION_ONLY: readonly Role[] = ['worker', 'migration'];

function fail(message: string): never {
  throw new DatabaseConfigError(message);
}

function isBlank(value: string | undefined): value is undefined {
  return value === undefined || value.trim() === '';
}

// A URL is never quoted back, because it carries the password.
function readUrl(env: DatabaseEnvironment, role: Role): string {
  const fallback = URL_FALLBACKS[role];
  const key =
    isBlank(env[URL_KEYS[role]]) && fallback !== undefined ? URL_KEYS[fallback] : URL_KEYS[role];
  const raw = env[key];
  if (isBlank(raw)) fail(`${key} is required`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${key} is not a URL`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    fail(`${key} must start with postgresql://`);
  }
  if (parsed.hostname === '') fail(`${key} has no host`);
  if (parsed.pathname.replace(/^\//, '') === '') fail(`${key} has no database name`);
  // An allowlist, not a denylist. A denylist of one prefix let `options`
  // through, and pg forwards it as a startup parameter, which can set a
  // session level tenant key on a pooled connection before any statement
  // exists for the guard to see. Anything not named here is refused, so the
  // next parameter nobody thought of is refused by default.
  for (const name of parsed.searchParams.keys()) {
    const lower = name.toLowerCase();
    if (lower.startsWith('ssl')) {
      fail(
        `${key} must not set ${name}: TLS trust is pinned in src/db/tls.ts, and an ssl parameter would replace or disable it`,
      );
    }
    if (!ALLOWED_URL_PARAMETERS.has(lower)) {
      fail(
        `${key} must not set ${name}: only ${[...ALLOWED_URL_PARAMETERS].sort().join(', ')} are allowed in a database URL`,
      );
    }
  }
  if (SESSION_ONLY.includes(role) && TRANSACTION_POOLER_PORTS.has(parsed.port)) {
    fail(
      `${key} must not use the transaction pooler port ${parsed.port}: it delivers no LISTEN notification and breaks the migration lock, so this role needs a direct connection on 5432`,
    );
  }
  return raw;
}

// Integers only, written plainly. A value with spaces or a decimal point is
// a typo worth stopping on rather than rounding.
function readInt(
  env: DatabaseEnvironment,
  key: keyof DatabaseEnvironment,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    fail(`${key} must be a whole number of at least 1`);
  }
  return Number.parseInt(raw, 10);
}

function readTlsMode(env: DatabaseEnvironment): TlsMode {
  const raw = env.UJIRA_DB_TLS;
  if (raw === undefined || raw === '') return 'pinned';
  if (raw !== 'pinned' && raw !== 'off') {
    fail("UJIRA_DB_TLS must be 'pinned' or 'off'");
  }
  return raw;
}

function checkTlsOff(tls: TlsMode, role: Role, url: string): void {
  if (tls === 'off' && !LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase())) {
    fail(
      `UJIRA_DB_TLS=off is only allowed for a loopback host, and ${URL_KEYS[role]} names another host; a connection to it would send tenant identifiers in the clear`,
    );
  }
}

/** What installing the job queue needs: the worker login alone, under the same rules. */
export type QueueInstallConfig = Pick<DatabaseConfig, 'worker' | 'tlsOptions' | 'acquireTimeoutMs'>;

/**
 * Reads only the worker's URL, so the migration step can install the queue
 * without the app's settings. The rules are the full loader's: the session
 * pooler, pinned TLS unless the host is loopback, no extra URL parameters.
 */
export function loadQueueInstallConfig(env: DatabaseEnvironment): QueueInstallConfig {
  const tls = readTlsMode(env);
  const url = readUrl(env, 'worker');
  checkTlsOff(tls, 'worker', url);
  return Object.freeze({
    // One connection runs the library's migrations; the second is its own
    // floor for any pool it is handed.
    worker: Object.freeze({ url: new ConnectionUrl(url), poolSize: 2 }),
    tlsOptions: tls === 'pinned' ? PINNED_TLS : undefined,
    acquireTimeoutMs: readInt(
      env,
      'UJIRA_DB_ACQUIRE_TIMEOUT_MS',
      TIMEOUT_DEFAULTS.acquireTimeoutMs,
    ),
  });
}

/**
 * Every login, the migrator's included. For the migration, reset, import and
 * spike commands and the tests; a service uses loadServiceDatabaseConfig.
 */
export function loadDatabaseConfig(env: DatabaseEnvironment): FullDatabaseConfig {
  return load(env, (connect) => connect('migration'));
}

/**
 * The web and worker roles: the app, worker and reader logins, under the
 * same rules. UJIRA_DB_MIGRATOR_URL is never read, so the process neither
 * needs it nor opens a pool on it, whatever its environment holds.
 */
export function loadServiceDatabaseConfig(env: DatabaseEnvironment): DatabaseConfig {
  return load(env, () => undefined);
}

/**
 * The server backends one pool can hold: none behind the transaction pooler,
 * which shares a server pool of its own between clients, else its size.
 */
export function serverBackends(connection: RoleConnection): number {
  const port = new URL(connection.url.reveal()).port;
  return TRANSACTION_POOLER_PORTS.has(port) ? 0 : connection.poolSize;
}

/** True for a Postgres on this machine: a test container or a developer's own. */
export function onLoopback(connection: RoleConnection): boolean {
  return LOOPBACK_HOSTS.has(new URL(connection.url.reveal()).hostname.toLowerCase());
}

/** The server backends one database from createDatabase can hold: its app, worker and reader pools. */
export function databaseServerBackends(config: DatabaseConfig): number {
  return serverBackends(config.app) + serverBackends(config.worker) + serverBackends(config.reader);
}

/** What one part of a process can hold, named the way an operator reads it. */
export interface ConnectionShare {
  readonly openedBy: string;
  readonly backends: number;
}

/**
 * Refuses a process whose parts can hold more server backends than the
 * budget, naming each part's share so the message says where they go.
 */
export function checkConnectionBudget(shares: readonly ConnectionShare[]): void {
  const total = shares.reduce((sum, share) => sum + share.backends, 0);
  if (total <= CONNECTION_BUDGET.reservedForUs) return;
  const parts = shares.map((share) => `${share.openedBy} ${String(share.backends)}`).join(', ');
  fail(
    `this process can hold ${String(total)} direct database connections (${parts}), over the ${String(CONNECTION_BUDGET.reservedForUs)} it may use of the database's ${String(CONNECTION_BUDGET.maxConnections)}; lower UJIRA_DB_POOL_SIZE or UJIRA_WORKER_CONCURRENCY`,
  );
}

/**
 * The migration step's share, counted even in a process that holds no
 * migrator login: the step runs in the same deploy, beside a second
 * instance, so the budget is the same either way.
 */
export const MIGRATION_STEP_SHARE: ConnectionShare = Object.freeze({
  openedBy: 'migration step',
  backends: POOL_DEFAULTS.migration,
});

function poolSizeOf(env: DatabaseEnvironment, role: Role): number {
  return SIZED_BY_POOL_SIZE.has(role)
    ? readInt(env, 'UJIRA_DB_POOL_SIZE', POOL_DEFAULTS[role])
    : POOL_DEFAULTS[role];
}

function load<M extends RoleConnection | undefined>(
  env: DatabaseEnvironment,
  migrator: (connect: (role: Role) => RoleConnection) => M,
): DatabaseConfig & { readonly migration: M } {
  const tls = readTlsMode(env);
  const connect = (role: Role): RoleConnection => {
    const poolSize = poolSizeOf(env, role);
    const url = readUrl(env, role);
    checkTlsOff(tls, role, url);
    return Object.freeze({ url: new ConnectionUrl(url), poolSize });
  };
  const app = connect('app');
  const worker = connect('worker');
  const reader = connect('reader');
  const migration = migrator(connect);
  // One database and the migration step: what a command holds. A service
  // opens more than one database and the job runner as well, which
  // src/server/connection-budget.ts counts before any role starts.
  checkConnectionBudget([
    {
      openedBy: 'one database',
      backends: serverBackends(app) + serverBackends(worker) + serverBackends(reader),
    },
    MIGRATION_STEP_SHARE,
  ]);

  const acquireTimeoutMs = readInt(
    env,
    'UJIRA_DB_ACQUIRE_TIMEOUT_MS',
    TIMEOUT_DEFAULTS.acquireTimeoutMs,
  );
  const statementTimeoutMs = readInt(
    env,
    'UJIRA_DB_STATEMENT_TIMEOUT_MS',
    TIMEOUT_DEFAULTS.statementTimeoutMs,
  );
  const lockTimeoutMs = readInt(env, 'UJIRA_DB_LOCK_TIMEOUT_MS', TIMEOUT_DEFAULTS.lockTimeoutMs);
  for (const [key, value] of [
    ['UJIRA_DB_STATEMENT_TIMEOUT_MS', statementTimeoutMs],
    ['UJIRA_DB_LOCK_TIMEOUT_MS', lockTimeoutMs],
  ] as const) {
    if (value >= TIMEOUT_CEILING_MS) {
      fail(
        `${key} must stay under ${String(TIMEOUT_CEILING_MS)} ms, the bound the app role's server side limits are sized under`,
      );
    }
  }

  return Object.freeze({
    tls,
    // The object the driver is given. Undefined, not false: pg reads any
    // value here, and false would mean a connection with no TLS at all.
    tlsOptions: tls === 'pinned' ? PINNED_TLS : undefined,
    app,
    worker,
    reader,
    migration,
    acquireTimeoutMs,
    statementTimeoutMs,
    lockTimeoutMs,
  });
}
