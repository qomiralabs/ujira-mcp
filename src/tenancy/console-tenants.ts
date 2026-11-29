// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Which tenant each old console mandate belongs to, for UJIRA_STORE=postgres.
// The old console has no sign in, so a wallet that creates a mandate there
// gets a principal of its own, with a "Main" project and itself as owner, and
// finds the mandate there once it signs in. The public demo mandate's receipts
// go to a principal of their own.
//
// The tenant of a contract never changes once found, so it is remembered for
// the life of the process. Finding one is the only step that runs outside a
// tenant: every read and write after it runs in that tenant's transaction.

import {
  consoleMandates,
  consoleTenants,
  mandates,
  type AccountParser,
  type ConsoleMandateKind,
  type ConsoleMandateRef,
  type ConsoleTenantKey,
  type Database,
  type ProjectContext,
} from '../db/index.js';
import { EngineError } from '../errors.js';

export const PUBLIC_DEMO_PRINCIPAL = 'UJIRA public demo';

export interface ConsoleTenantsOptions {
  readonly db: Database;
  /** The chain adapter, which writes each address the one way the chain does. */
  readonly accounts: AccountParser;
  /** The adapter's network id, such as stellar:testnet. */
  readonly network: string;
  /** The token the console's mandates hold, at its scale on this chain. */
  readonly asset: string;
  readonly scale: number;
}

/** A mandate the console knows about, as the chain and the console describe it. */
export interface ConsoleMandate {
  readonly contract: string;
  readonly principalWallet: string;
  /** The key the mandate names as its agent: the console's shared one. */
  readonly agent: string;
  readonly createdAt?: Date;
  readonly createdTxHash?: string;
}

function keyName(key: ConsoleTenantKey): string {
  return key.kind === 'wallet' ? `wallet:${key.wallet}` : 'public_demo';
}

function principalName(key: ConsoleTenantKey): string {
  return key.kind === 'wallet' ? `Console ${key.wallet}` : PUBLIC_DEMO_PRINCIPAL;
}

export class ConsoleTenants {
  readonly network: string;
  private readonly o: ConsoleTenantsOptions;
  private readonly byKey = new Map<string, ProjectContext>();
  private readonly byContract = new Map<string, ConsoleMandateRef>();

  constructor(o: ConsoleTenantsOptions) {
    this.o = o;
    this.network = o.network;
  }

  /** Records a mandate's tenant read some other way, such as with the registry. */
  remember(contract: string, ref: ConsoleMandateRef): void {
    this.byContract.set(contract, ref);
  }

  /** The tenant of the key, made on first use. */
  async tenant(key: ConsoleTenantKey): Promise<ProjectContext> {
    const name = keyName(key);
    const known = this.byKey.get(name);
    if (known !== undefined) return known;
    const found = await this.o.db.unscoped((tx) =>
      consoleTenants.tenant(tx, { key, principalName: principalName(key) }),
    );
    this.byKey.set(name, found);
    return found;
  }

  /** The tenant of a console or public demo mandate, or undefined for any other contract. */
  async ofMandate(contract: string): Promise<ConsoleMandateRef | undefined> {
    const known = this.byContract.get(contract);
    if (known !== undefined) return known;
    const found = await this.o.db.unscoped((tx) =>
      consoleTenants.ofMandate(tx, this.o.network, contract),
    );
    if (found !== undefined) this.byContract.set(contract, found);
    return found;
  }

  /**
   * Puts a mandate under the key's tenant and marks it as the console's.
   * Doing it again changes nothing. A contract another project already holds
   * is refused, since a contract belongs to one project.
   */
  async register(
    key: ConsoleTenantKey,
    mandate: ConsoleMandate,
    kind: ConsoleMandateKind,
  ): Promise<ConsoleMandateRef> {
    // Already the console's, under this key or another: a contract has one home.
    const known = await this.ofMandate(mandate.contract);
    if (known !== undefined) return known;
    const context = await this.tenant(key);
    const mandateId = await this.o.db.tenant(context).transaction(async (tx) => {
      const existing = await mandates.findByContract(tx, this.o.network, mandate.contract);
      const row =
        existing ??
        (await mandates.create(
          tx,
          {
            name: `Mandate ${mandate.contract.slice(-4)}`,
            network: this.o.network,
            contractAddress: mandate.contract,
            asset: this.o.asset,
            scale: this.o.scale,
            agent: { address: mandate.agent },
            principalWallet: mandate.principalWallet,
            ...(mandate.createdTxHash === undefined
              ? {}
              : { createdTxHash: mandate.createdTxHash }),
            ...(mandate.createdAt === undefined ? {} : { createdAt: mandate.createdAt }),
          },
          this.o.accounts,
        ));
      await consoleMandates.register(tx, { mandateId: row.id, kind });
      return row.id;
    });
    const ref = { ...context, mandateId };
    this.byContract.set(mandate.contract, ref);
    return ref;
  }
}

/** A console time as a Date, refusing a value that is not one. */
export function consoleTime(value: string, field: string): Date {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new EngineError('input_invalid', `${field} is not a timestamp`);
  }
  return at;
}
