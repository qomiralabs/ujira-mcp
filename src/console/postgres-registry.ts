// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The console registry in Postgres, for UJIRA_STORE=postgres. It reads the
// whole registry once at start, as the file store reads its file, and saves
// each change as the rows it touches: a new mandate under its owner's tenant,
// a mandate's recipient names, or a faucet claim.
//
// Memory is the copy the console reads, so one process must own the registry,
// as one process owns the file today. A second web process would not see the
// first one's new mandates until it restarted.

import { consoleMandates, consoleTenants, faucetClaims, type Database } from '../db/index.js';
import { EngineError } from '../errors.js';
import { consoleTime, type ConsoleTenants } from '../tenancy/console-tenants.js';
import {
  claimSchema,
  mandateSchema,
  MemoryRegistry,
  type MandateEntry,
  type RegistryChange,
  type RegistryData,
  type RegistryLimits,
} from './registry.js';

export interface PostgresRegistryOptions {
  readonly db: Database;
  readonly tenants: ConsoleTenants;
  /** The shared agent key the console names in every mandate it makes. */
  readonly agent: string;
  readonly limits?: RegistryLimits;
}

export class PostgresRegistry extends MemoryRegistry {
  private readonly o: PostgresRegistryOptions;

  private constructor(o: PostgresRegistryOptions, data: RegistryData) {
    super(data, o.limits);
    this.o = o;
  }

  /** Reads the registry from the database; a row the console cannot read stops the start. */
  static async open(o: PostgresRegistryOptions): Promise<PostgresRegistry> {
    const rows = await o.db.unscoped((tx) => consoleTenants.registry(tx, o.tenants.network));
    const mandates: MandateEntry[] = rows.map((row) => {
      const parsed = mandateSchema.safeParse({
        id: row.contractAddress,
        principal: row.principalWallet,
        createdAt: row.createdAt.toISOString(),
        createTx: row.createdTxHash,
        recipients: row.recipients,
      });
      if (!parsed.success) {
        throw new EngineError(
          'config_invalid',
          'a console mandate row is not in the expected format',
        );
      }
      o.tenants.remember(row.contractAddress, {
        principalId: row.principalId,
        projectId: row.projectId,
        mandateId: row.mandateId,
      });
      return parsed.data;
    });
    const claims = await o.db.unscoped((tx) => faucetClaims.all(tx));
    const faucet = claims.map((c) => {
      const parsed = claimSchema.safeParse({
        address: c.address,
        hash: c.txHash,
        at: c.claimedAt.toISOString(),
      });
      if (!parsed.success) {
        throw new EngineError('config_invalid', 'a faucet claim row is not in the expected format');
      }
      return parsed.data;
    });
    return new PostgresRegistry(o, { version: 1, mandates, faucet });
  }

  protected async persist(_draft: RegistryData, change: RegistryChange | undefined): Promise<void> {
    if (change === undefined) return;
    const { db, tenants } = this.o;
    switch (change.kind) {
      case 'mandate': {
        const { entry } = change;
        await tenants.register(
          { kind: 'wallet', wallet: entry.principal },
          {
            contract: entry.id,
            principalWallet: entry.principal,
            agent: this.o.agent,
            createdAt: consoleTime(entry.createdAt, 'createdAt'),
            createdTxHash: entry.createTx,
          },
          'registry',
        );
        return;
      }
      case 'recipients': {
        const ref = await tenants.ofMandate(change.id);
        if (ref === undefined) throw new EngineError('input_invalid', 'no such mandate');
        await db
          .tenant(ref)
          .transaction((tx) => consoleMandates.setRecipients(tx, ref.mandateId, change.recipients));
        return;
      }
      case 'faucet': {
        const { claim, forgotten } = change;
        // Claims belong to no tenant, so they need no tenant context.
        await db.unscoped((tx) =>
          faucetClaims.record(
            tx,
            { address: claim.address, txHash: claim.hash, claimedAt: consoleTime(claim.at, 'at') },
            forgotten,
          ),
        );
        return;
      }
    }
  }
}
