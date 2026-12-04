// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The web role: the site, the console at /app, its API under /api, the
// public API under /v1, the MCP at /m/<mandate>/mcp, and /healthz, all from
// one HTTP server, with the mandate keep alive. With UJIRA_DEMO_FEATURES on it
// also serves the testnet demo: the public MCP at /mcp, the faucet and the
// recycler. Configuration comes only from the environment; see the README.
// Log lines never carry a key, a caller's address or a request body.
//
// This is a composition root, one of the few files allowed to import
// src/demo, and it builds the demo only when UJIRA_DEMO_FEATURES is on.

import { accessSync, constants, mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname } from 'node:path';

import { createV1App } from '../api/app.js';
import { nodeHandler } from '../api/node.js';
import type { V1RateLimit } from '../api/rate-limit.js';
import type { Route } from '../api/route.js';
import { loadRateLimitSettings, type RateLimitSettings } from '../auth/rate-limit.js';
import { loadSignInSettings, type SignInSettings } from '../auth/settings.js';
import type { WalletProofVerifier } from '../auth/wallet-message.js';
import type { ChainAdapter, DigestPublisher, ForwardingChain } from '../chain/adapter.js';
import type { AgentAccounts } from '../chain/agent-accounts.js';
import { createEngine, demoFeatures, loadSettings } from '../config.js';
import { consoleFromEnv, loadConsoleSettings, sessionOwners } from '../console/index.js';
import type { RegistryStore } from '../console/registry.js';
import {
  createDatabase,
  DatabaseConfigError,
  loadServiceDatabaseConfig,
  type Database,
  type RecipientLabelProtector,
} from '../db/index.js';
import { createDemo } from '../demo/index.js';
import { postgresTestWallets } from '../demo/sealed-wallets.js';
import { EngineError } from '../errors.js';
import { loadSelfSettings, type SelfSettings } from '../identity/self/config.js';
import type { AgentKeyService } from '../keys/agent-keys.js';
import {
  labelHashKeysFromEnv,
  requireRecipientLabels,
  requireSealer,
  requireSubkey,
  sealerFromEnv,
} from '../keys/settings.js';
import { createHttpServer } from '../mcp/http.js';
import { loadHttpSettings } from '../mcp/public.js';
import { loadFeeSponsorSettings } from '../payouts/fee-sponsorship.js';
import { loadForwardingSettings } from '../payouts/forwarding-settings.js';
import type { Sealer } from '../keys/sealer.js';
import { loadTenancyLimits } from '../tenancy/tenancy.js';
import type { ChannelHealth } from '../worker/channel-upkeep.js';
import type { Heartbeats } from '../worker/heartbeat.js';
import { sponsorTurns } from './account-turns.js';
import { observabilityFromEnv } from './observability.js';
import type { RoleHandle } from './run.js';
import { receiptKeysFromEnv } from './receipt-keys.js';
import { postgresStores } from './stores.js';
import { v1Routes, type SelfWiring, type V1Routes } from './v1-routes.js';

interface SignInWiring {
  readonly routes: Route[];
  readonly crossOrigin: readonly string[];
  readonly refusalOrigin: V1Routes['refusalOrigin'];
  readonly agentKeys: AgentKeyService;
  readonly rateLimit: V1RateLimit;
  readonly signIn: V1Routes['signIn'];
}

/** The database settings, read before anything opens. */
function databaseConfig(env: Env): ReturnType<typeof loadServiceDatabaseConfig> {
  try {
    return loadServiceDatabaseConfig(env);
  } catch (error) {
    // Its message names the variable that is wrong, never the value, so the
    // entry points may print it as they print any other setting error.
    if (error instanceof DatabaseConfigError) {
      throw new EngineError('config_invalid', error.message, { cause: error });
    }
    throw error;
  }
}

/** What sign in needs from the environment, read before the database opens. */
interface SignInKeys {
  readonly sealer: Sealer;
  readonly addressKey: Buffer;
  readonly rateLimits: RateLimitSettings;
  readonly self: SelfWiring | undefined;
  // Recipients are served from a session, and their labels are sealed.
  readonly recipientLabels: RecipientLabelProtector;
}

function signInKeys(env: Env, self: SelfSettings): SignInKeys {
  return {
    sealer: requireSealer(env, 'UJIRA_SIGN_IN=on'),
    addressKey: requireSubkey(env, 'rate_limit_address', 'UJIRA_SIGN_IN=on'),
    rateLimits: loadRateLimitSettings(env),
    self: self.enabled
      ? {
          config: self.config,
          webhookSecrets: self.webhookSecrets,
          nullifierKey: self.nullifierKey,
        }
      : undefined,
    recipientLabels: requireRecipientLabels(env, 'UJIRA_SIGN_IN=on'),
  };
}

/**
 * The /v1 routes that need a database, only when UJIRA_SIGN_IN is on. Keys
 * and recipients are managed from a session, so they cannot be served
 * without one.
 */
function signInWiring(
  db: Database,
  keys: SignInKeys,
  settings: Extract<SignInSettings, { readonly enabled: true }>,
  env: Env,
  adapter: ChainAdapter & WalletProofVerifier & DigestPublisher & ForwardingChain,
  network: 'testnet' | 'pubnet',
  executor: string,
  log: (line: string) => void,
  agentAccounts: AgentAccounts,
): SignInWiring {
  const { sealer, addressKey, rateLimits, self } = keys;
  const forwarding = loadForwardingSettings(env);
  return v1Routes({
    db,
    adapter,
    origin: settings.origin,
    network,
    executor,
    feeSponsor: loadFeeSponsorSettings(env),
    tenancyLimits: loadTenancyLimits(env),
    log,
    sealer,
    agentAccounts,
    addressKey,
    rateLimits,
    ...(self === undefined ? {} : { self }),
    // Seals are checked against every receipt key and the roots on chain.
    receiptKeys: receiptKeysFromEnv(env).known,
    digests: adapter,
    ...(forwarding.enabled ? { forwarding: { chain: adapter, minimum: forwarding.minimum } } : {}),
  });
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * How long requests already in flight may run once the server stops
 * listening. A payout waits for the ledger, so this is generous, and it
 * leaves the worker the rest of the stop budget.
 */
export const WEB_GRACE_MS = 10_000;

/** How often connections that went idle during the grace are closed. */
const IDLE_SWEEP_MS = 100;

/** The server could not bind its port; `code` is the system's, such as EADDRINUSE. */
export class ListenError extends Error {
  readonly code: string;

  constructor(code: string, options?: { cause?: unknown }) {
    super(`cannot listen (${code})`, options);
    this.name = 'ListenError';
    this.code = code;
  }
}

/** Makes `dir` if it is missing and checks this process may write to it. */
function writable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The file store writes a receipt after the money moves, and the console
 * registry and the demo's test wallets as they change, so a directory it
 * cannot write to must stop the server at start, not after a payout. The
 * messages name the settings, never the paths. With UJIRA_STORE=postgres
 * none of this runs and no directory is made, read or written, so the
 * server needs no volume.
 */
function checkFileStoreWritable(receiptsPath: string, dataDir: string): void {
  const fix = 'mount a writable volume there, or set UJIRA_STORE=postgres';
  if (!writable(dirname(receiptsPath))) {
    throw new EngineError(
      'config_invalid',
      `UJIRA_STORE=file cannot write to the directory of UJIRA_RECEIPTS_FILE: ${fix}`,
    );
  }
  if (!writable(dataDir)) {
    throw new EngineError(
      'config_invalid',
      `UJIRA_STORE=file cannot write to UJIRA_DATA_DIR (by default the directory of UJIRA_RECEIPTS_FILE): ${fix}`,
    );
  }
}

/**
 * Stops taking connections at once, lets requests in flight finish for up to
 * `graceMs`, then closes whatever is left. Keep alive connections that go
 * idle in the meantime are closed as they do, so a stop never waits out the
 * keep alive timeout.
 */
export function closeServer(server: Server, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    const sweep = setInterval(() => {
      server.closeIdleConnections();
    }, IDLE_SWEEP_MS);
    const force = setTimeout(() => {
      server.closeAllConnections();
    }, graceMs);
    server.close(() => {
      clearInterval(sweep);
      clearTimeout(force);
      resolve();
    });
    server.closeIdleConnections();
  });
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => {
      reject(new ListenError(error.code ?? error.name, { cause: error }));
    };
    server.once('error', failed);
    server.listen(port, host, () => {
      server.off('error', failed);
      resolve();
    });
  });
}

/**
 * Builds everything the web role serves from `env`, listens, and resolves once
 * it does. `heartbeats` is the record the worker role beats when it runs in
 * the same process; the deep health check reads it.
 */
export async function startWeb(
  env: Env,
  log: (line: string) => void,
  graceMs: number = WEB_GRACE_MS,
  heartbeats?: Heartbeats,
  channels?: ChannelHealth,
): Promise<RoleHandle> {
  // First, so a demo asked for on another network stops the server before anything else.
  const withDemo = demoFeatures(env);
  // A malformed key encryption key refuses to start even while nothing uses
  // it yet, so it is found when it is set, not when it is first needed.
  sealerFromEnv(env);
  labelHashKeysFromEnv(env);
  const settings = loadSettings(env);
  const http = loadHttpSettings(env);
  const signInSettings = loadSignInSettings(env);
  // Read even while sign in is off, so a bad limit is found when it is set.
  loadRateLimitSettings(env);
  loadForwardingSettings(env);
  const selfSettings = loadSelfSettings(env, settings.network);
  const postgresStore = settings.store === 'postgres';
  if (!postgresStore) {
    checkFileStoreWritable(settings.receiptsPath, loadConsoleSettings(env).dataDir);
  }
  // Sign in and the Postgres store share one database, opened only when either
  // needs it; with both off the web role needs no database at all, as before.
  // Every setting is read first, so a missing one stops the server with
  // nothing open.
  const dbConfig = signInSettings.enabled || postgresStore ? databaseConfig(env) : undefined;
  const keys = signInSettings.enabled ? signInKeys(env, selfSettings) : undefined;
  const db =
    dbConfig === undefined
      ? undefined
      : createDatabase(
          dbConfig,
          {},
          keys === undefined ? {} : { recipientLabels: keys.recipientLabels },
        );
  const stores = postgresStore && db !== undefined ? postgresStores({ db, settings }) : undefined;
  // With the Postgres store the demo's test wallets are sealed rows, and
  // test-wallets.json is neither read nor written.
  const demo = withDemo
    ? createDemo({
        base: settings,
        env,
        log,
        ...(stores === undefined || db === undefined
          ? {}
          : {
              testWallets: () =>
                postgresTestWallets({
                  db,
                  sealer: requireSealer(env, 'UJIRA_STORE=postgres with UJIRA_TREASURY_SECRET'),
                }),
            }),
      })
    : undefined;
  const wiring = createEngine(settings, {
    log,
    sponsorTurns: sponsorTurns(db),
    ...(demo === undefined ? {} : { extraRails: (mandate) => demo.rails(mandate) }),
    ...(stores === undefined ? {} : { receipts: (adapter) => stores.receipts(adapter) }),
  });
  let registry: RegistryStore | undefined;
  try {
    registry = await stores?.registry();
  } catch (error) {
    await db?.close();
    throw error;
  }
  const observe = observabilityFromEnv({
    env,
    settings,
    wiring,
    log,
    ...(heartbeats === undefined ? {} : { heartbeats }),
    ...(channels === undefined ? {} : { channels }),
  });
  // Before the console, which checks a mandate owner's session with the same
  // sign in service /v1 uses.
  const signIn =
    db === undefined || keys === undefined || !signInSettings.enabled
      ? undefined
      : signInWiring(
          db,
          keys,
          signInSettings,
          env,
          wiring.adapter,
          settings.network,
          settings.executor.publicKey,
          log,
          wiring.agentAccounts,
        );
  const owners =
    signIn === undefined || !signInSettings.enabled
      ? undefined
      : sessionOwners({
          signIn: signIn.signIn,
          origin: signInSettings.origin,
          ...(stores === undefined
            ? {}
            : { tenantOf: (contract: string) => stores.mandateTenant(contract) }),
        });
  const { routes, keepAlive } = consoleFromEnv({
    base: settings,
    wiring,
    http,
    log,
    env,
    ...(registry === undefined ? {} : { registry }),
    ...(demo === undefined
      ? {}
      : { extend: (parts) => demo.console(parts), publicDemo: settings.mandateId }),
    ...(owners === undefined ? {} : { owners }),
  });
  const server = createHttpServer({
    settings: http,
    log,
    extra: routes,
    // With sign in off, /v1 serves only the ping and the OpenAPI document,
    // which need no database, and there is none to keep buckets in.
    v1: nodeHandler(
      createV1App({
        log,
        routes: signIn?.routes ?? [],
        crossOrigin: signIn?.crossOrigin ?? [],
        ...(signIn === undefined
          ? {}
          : { rateLimit: signIn.rateLimit, refusalOrigin: signIn.refusalOrigin }),
      }).app,
    ),
    deepHealth: observe.deepHealth,
    ...(demo === undefined ? {} : { publicMcp: demo.publicMcp(wiring.engine, http) }),
  });
  const stopTimers = async () => {
    demo?.stop();
    keepAlive?.stop();
    await observe.stop();
  };
  log(demo === undefined ? 'demo off' : demo.summary());
  log(`sign in: ${signIn === undefined ? 'off' : 'on'}`);
  log(`self verification: ${keys?.self === undefined ? 'off' : 'on'}`);
  log(`store: ${postgresStore ? 'postgres' : 'file'}`);
  demo?.start();
  log(`keep alive: ${keepAlive === undefined ? 'off' : 'on'}`);
  keepAlive?.start();
  observe.start();
  try {
    await listen(server, http.port, http.host);
  } catch (error) {
    await stopTimers();
    await db?.close();
    throw error;
  }
  log(
    `ready on testnet at ${http.host}:${http.port}, mandate ${settings.mandateId}, agent ${settings.agent.publicKey}`,
  );
  return {
    role: 'web',
    async stop() {
      const closed = closeServer(server, graceMs);
      const timers = stopTimers();
      await closed;
      await timers;
      // After the server, so a request still in its grace can finish its query.
      await db?.close();
    },
  };
}
