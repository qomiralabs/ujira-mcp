// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Builds the payout tasks the worker role runs, from the environment and the
// worker's database. This is a composition root: it picks the Stellar adapter
// and the keys, and nothing below it knows which chain it talks to.
//
// A payout is requested with the project's own agent key, opened from its
// sealed row under UJIRA_KEY_ENCRYPTION_KEY, which only the worker login can
// read. It is executed with UJIRA_EXECUTOR_SECRET or UJIRA_EXECUTOR_KEY_FILE.
// With UJIRA_CHANNELS above 0 the executes go out from channel accounts the
// channel upkeep keeps, so payouts execute side by side; the fee sponsor
// (UJIRA_FEE_SPONSOR_SECRET or UJIRA_FEE_SPONSOR_KEY_FILE) funds them.

import { CHANNEL_LEASE_MS, channelPool, type ChannelPool } from '../chain/channels.js';
import { StellarAgentAccounts } from '../chain/stellar/agent-accounts.js';
import { StellarChainAdapter } from '../chain/stellar/adapter.js';
import { StellarChannelAccounts } from '../chain/stellar/channel-accounts.js';
import { RpcGateway, TESTNET_RPC_URL } from '../chain/stellar/gateway.js';
import { signerFromEnv } from '../chain/stellar/keys.js';
import {
  StellarNetwork,
  TESTNET_FRIENDBOT_URL,
  TESTNET_HORIZON_URL,
} from '../chain/stellar/network.js';
import {
  TESTNET_FACTORY,
  TESTNET_USDC_CONTRACT,
  TESTNET_USDC_ISSUER,
} from '../chain/stellar/testnet.js';
import { accountTurns, ACCOUNT_TURN_HOLD_MS } from '../chain/turns.js';
import type { Database } from '../db/index.js';
import { EngineError } from '../errors.js';
import { createAgentKeyService } from '../keys/agent-keys.js';
import { openChannelKeys } from '../keys/channel-keys.js';
import { postgresAgentKeyStore } from '../keys/postgres-store.js';
import { requireSealer } from '../keys/settings.js';
import type { Sealer } from '../keys/sealer.js';
import { errorCode, logLine, type Log } from '../log.js';
import { loadForwardingSettings } from '../payouts/forwarding-settings.js';
import { payoutSigners } from '../payouts/signers.js';
import { PayoutWorkflow } from '../payouts/workflow.js';
import { activeChannels, postgresChannelStore } from '../worker/channel-store.js';
import {
  ChannelUpkeep,
  channelUpkeepTask,
  loadChannelSettings,
  type ChannelHealth,
} from '../worker/channel-upkeep.js';
import { forwardingTask } from '../worker/forwarding-sweep.js';
import type { PayoutTaskDefinition, ScheduledTask } from '../worker/index.js';
import { payoutTasks } from '../worker/payout-tasks.js';
import { receiptSealTask } from '../worker/receipt-seal-sweep.js';
import { receiptTask } from '../worker/receipt-task.js';
import { postgresSharedLock } from './account-turns.js';
import { receiptKeysFromEnv } from './receipt-keys.js';

type Env = Readonly<Record<string, string | undefined>>;

const NETWORK = 'stellar:testnet';

function set(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function requireTestnet(env: Env): void {
  if ((set(env, 'UJIRA_NETWORK') ?? 'testnet') !== 'testnet') {
    throw new EngineError('config_invalid', 'only testnet is supported (UJIRA_NETWORK=testnet)');
  }
}

function networkFromEnv(env: Env): { rpcUrl: string; network: StellarNetwork } {
  const rpcUrl = set(env, 'UJIRA_RPC_URL') ?? TESTNET_RPC_URL;
  return {
    rpcUrl,
    network: new StellarNetwork({
      rpcUrl,
      horizonUrl: TESTNET_HORIZON_URL,
      friendbotUrl: TESTNET_FRIENDBOT_URL,
    }),
  };
}

/**
 * The channels the executes go out from, read from the database as the
 * worker and opened under the key encryption key. Every instance on the
 * database holds a channel only through the shared lock, so one channel is
 * used by one send at a time across all of them.
 */
function executorChannels(
  db: Database,
  sealer: Sealer,
  accounts: StellarChannelAccounts,
  log: Log,
): ChannelPool {
  return channelPool({
    load: async () =>
      openChannelKeys(sealer, accounts, await activeChannels(db, NETWORK), (id, error) => {
        log(
          logLine('channel_key_unreadable', {
            level: 'error',
            channel: id,
            error: errorCode(error),
          }),
        );
      }),
    shared: postgresSharedLock(db, CHANNEL_LEASE_MS, 'worker'),
    onLoadFailed: (error) => {
      log(logLine('channel_list_unavailable', { level: 'warn', error: errorCode(error) }));
    },
  });
}

export function payoutTasksFromEnv(
  env: Env,
  log: Log,
  db: Database,
): readonly PayoutTaskDefinition[] {
  requireTestnet(env);
  const executor = signerFromEnv(env, 'UJIRA_EXECUTOR');
  if (executor === undefined) {
    throw new EngineError(
      'config_invalid',
      'the worker executes payouts: set UJIRA_EXECUTOR_SECRET or UJIRA_EXECUTOR_KEY_FILE',
    );
  }
  const sealer = requireSealer(env, 'the worker role');
  const channelSettings = loadChannelSettings(env);
  const { rpcUrl, network } = networkFromEnv(env);
  const channels =
    channelSettings.count === 0
      ? undefined
      : executorChannels(
          db,
          sealer,
          new StellarChannelAccounts({ network: NETWORK, chain: network }),
          log,
        );
  const adapter = new StellarChainAdapter({
    gateway: new RpcGateway({ rpcUrl, readSource: executor.publicKey }),
    chain: network,
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
    ...(channels === undefined ? {} : { channels }),
  });
  const projectKeys = createAgentKeyService({
    store: postgresAgentKeyStore(db, { accounts: adapter, role: 'worker' }),
    sealer,
    accounts: new StellarAgentAccounts({ network: adapter.network, chain: network }),
    log,
  });
  const signers = payoutSigners({ executor, projectKeys });
  const { signer } = receiptKeysFromEnv(env);
  return [
    ...payoutTasks({ workflow: new PayoutWorkflow({ chain: adapter, signers, log }), log }),
    // The receipt of a payout the tasks above finished. It signs no
    // transaction; its seal is signed with the receipt key when one is set.
    receiptTask({ chain: adapter, log, ...(signer === undefined ? {} : { signer }) }),
  ];
}

/**
 * The hourly seal sweep, which batches receipt seals and publishes each
 * batch root from the receipt key's account. None without a receipt key.
 */
export function receiptSealTasksFromEnv(
  env: Env,
  log: Log,
  db: Database,
): readonly ScheduledTask[] {
  const { signer, publisher } = receiptKeysFromEnv(env);
  if (signer === undefined || publisher === undefined) return [];
  const { rpcUrl, network } = networkFromEnv(env);
  const adapter = new StellarChainAdapter({
    gateway: new RpcGateway({ rpcUrl, readSource: publisher.publicKey }),
    chain: network,
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
  });
  return [receiptSealTask(db, log, { chain: adapter, signer, publisher })];
}

/**
 * The channel upkeep, or undefined with UJIRA_CHANNELS unset or 0. Needs the
 * fee sponsor, which pays for every channel and top up, and takes its turns
 * on the sponsor's account with every other sender from it on the database.
 */
export function channelUpkeepFromEnv(
  env: Env,
  log: Log,
  db: Database,
  health?: ChannelHealth,
): ChannelUpkeep | undefined {
  requireTestnet(env);
  const settings = loadChannelSettings(env);
  if (settings.count === 0) return undefined;
  const funder = signerFromEnv(env, 'UJIRA_FEE_SPONSOR');
  if (funder === undefined) {
    throw new EngineError(
      'config_invalid',
      'UJIRA_CHANNELS funds its channels from the fee sponsor: set UJIRA_FEE_SPONSOR_SECRET or UJIRA_FEE_SPONSOR_KEY_FILE',
    );
  }
  const sealer = requireSealer(env, 'UJIRA_CHANNELS');
  const { network } = networkFromEnv(env);
  const accounts = new StellarChannelAccounts({
    network: NETWORK,
    chain: network,
    funderTurns: accountTurns({
      shared: postgresSharedLock(db, ACCOUNT_TURN_HOLD_MS, 'worker'),
    }),
    onStaleSequence: () => {
      log(logLine('fee_sponsor_sequence_retry', { reason: 'channel_funding' }));
    },
  });
  health?.expect(settings.count);
  return new ChannelUpkeep({
    settings,
    network: NETWORK,
    store: postgresChannelStore(db),
    accounts,
    sealer,
    funder,
    log,
    ...(health === undefined ? {} : { health }),
    exclusive: postgresSharedLock(db, ACCOUNT_TURN_HOLD_MS, 'worker'),
  });
}

/** The upkeep as the worker's scheduled task, when channels are on. */
export function channelTasksFromEnv(
  env: Env,
  log: Log,
  db: Database,
  health?: ChannelHealth,
): readonly ScheduledTask[] {
  const upkeep = channelUpkeepFromEnv(env, log, db, health);
  return upkeep === undefined ? [] : [channelUpkeepTask(upkeep)];
}

/**
 * The forwarding sweep, which opens forwarding accounts with the fee sponsor
 * as the payer of their reserves and reads deposits into them. None while
 * UJIRA_FORWARDING is off. It sends from the sponsor's account, so it takes
 * the sponsor's turns across every process that shares it, on the worker's
 * own pool since this process may have no app login.
 */
export function forwardingTasksFromEnv(env: Env, log: Log, db: Database): readonly ScheduledTask[] {
  const settings = loadForwardingSettings(env);
  if (!settings.enabled) return [];
  requireTestnet(env);
  const sponsor = signerFromEnv(env, 'UJIRA_FEE_SPONSOR');
  if (sponsor === undefined) {
    throw new EngineError(
      'config_invalid',
      'UJIRA_FORWARDING=on needs the fee sponsor: set UJIRA_FEE_SPONSOR_SECRET or UJIRA_FEE_SPONSOR_KEY_FILE',
    );
  }
  const { rpcUrl, network } = networkFromEnv(env);
  const adapter = new StellarChainAdapter({
    gateway: new RpcGateway({ rpcUrl, readSource: sponsor.publicKey }),
    chain: network,
    factory: TESTNET_FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: TESTNET_USDC_CONTRACT },
    feeSponsor: sponsor,
    sponsorTurns: accountTurns({
      shared: postgresSharedLock(db, ACCOUNT_TURN_HOLD_MS, 'worker'),
    }),
    log,
  });
  return [
    forwardingTask(db, log, { chain: adapter, unit: { scale: 7, minimum: settings.minimum } }),
  ];
}
