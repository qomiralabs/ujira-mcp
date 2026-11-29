// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The console registry and the receipt log in Postgres, for UJIRA_STORE=postgres.
// With the files, nothing here runs and the server builds both as it always has.

import type { Settings } from '../config.js';
import { PostgresRegistry } from '../console/postgres-registry.js';
import type { RegistryStore } from '../console/registry.js';
import type { AccountParser, Database, ProjectContext } from '../db/index.js';
import type { ReceiptStore } from '../receipts/log.js';
import { PostgresReceiptStore } from '../receipts/postgres-store.js';
import { ConsoleTenants } from '../tenancy/console-tenants.js';

/** USDC's scale on Stellar, the one token the console's mandates hold. */
const STELLAR_USDC_SCALE = 7;

/** The network id the engine's adapter answers to, from the settings it is built from. */
export function consoleNetwork(settings: Pick<Settings, 'network'>): string {
  return `stellar:${settings.network}`;
}

/**
 * Who each console mandate belongs to, as the server and the import of the
 * old files both find it, so the two can never put a wallet under different
 * tenants.
 */
export function consoleTenantsFor(o: {
  readonly db: Database;
  readonly settings: Pick<Settings, 'assetCode'>;
  readonly accounts: AccountParser;
  readonly network: string;
}): ConsoleTenants {
  return new ConsoleTenants({
    db: o.db,
    accounts: o.accounts,
    network: o.network,
    asset: o.settings.assetCode,
    scale: STELLAR_USDC_SCALE,
  });
}

export interface ConsoleStores {
  /** The receipt log, built on the engine's adapter so every address is written its way. */
  receipts(adapter: AccountParser & { readonly network: string }): ReceiptStore;
  /** Reads the registry; called once the receipt log exists, so the two share one tenant cache. */
  registry(): Promise<RegistryStore>;
  /**
   * The tenant a console mandate is filed under, so its principal's members
   * can be told from strangers; undefined for any other contract.
   */
  mandateTenant(contract: string): Promise<ProjectContext | undefined>;
}

export function postgresStores(o: {
  readonly db: Database;
  readonly settings: Settings;
}): ConsoleStores {
  let tenants: ConsoleTenants | undefined;
  return {
    receipts(adapter) {
      tenants = consoleTenantsFor({
        db: o.db,
        settings: o.settings,
        accounts: adapter,
        network: adapter.network,
      });
      return new PostgresReceiptStore({
        db: o.db,
        tenants,
        publicDemo: (contract) => contract === o.settings.mandateId,
      });
    },
    async registry() {
      if (tenants === undefined) {
        throw new Error('the receipt log is built before the registry, on the engine adapter');
      }
      return PostgresRegistry.open({ db: o.db, tenants, agent: o.settings.agent.publicKey });
    },
    async mandateTenant(contract) {
      if (tenants === undefined) return undefined;
      const ref = await tenants.ofMandate(contract);
      return ref === undefined
        ? undefined
        : { principalId: ref.principalId, projectId: ref.projectId };
    },
  };
}
