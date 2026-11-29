// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the console remembers that the chain does not tell it: which mandates
// it created and for whom, the names people gave their recipients, and when
// each address last took from the faucet.
//
// Two stores keep it, picked by UJIRA_STORE: one JSON file in the data
// directory (ConsoleRegistry), or Postgres (PostgresRegistry). Both hold the
// whole registry in memory, read once at start, and change memory only once a
// write has landed, so the console reads it without waiting and a failed write
// leaves nothing half applied. The file is rewritten whole on each change,
// through a temporary file and a rename so a crash never leaves half a file.
//
// Everything here is public on chain anyway except the labels, which the
// mandate's owner typed and which only ever go back to whoever asks about
// that mandate.

import { mkdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { z } from 'zod';

import { EngineError } from '../errors.js';
import { accountAddress, contractAddress, hex32 } from '../ids.js';

/** Bounds that keep the file small whatever a flood of callers does. */
export const MAX_MANDATES = 50_000;
export const MAX_RECIPIENTS = 50;
export const MAX_FAUCET_CLAIMS = 20_000;

const txHash = z.string().regex(/^[0-9a-f]{64}$/);

export const recipientSchema = z.object({
  label: z.string().min(1).max(64),
  address: accountAddress,
  recipientRef: hex32,
});

export const mandateSchema = z.object({
  id: contractAddress,
  principal: accountAddress,
  createdAt: z.string(),
  createTx: txHash,
  recipients: z.array(recipientSchema),
});

export const claimSchema = z.object({ address: accountAddress, hash: txHash, at: z.string() });

const fileSchema = z.object({
  version: z.literal(1),
  mandates: z.array(mandateSchema),
  faucet: z.array(claimSchema),
});

export type RecipientEntry = z.infer<typeof recipientSchema>;
export type MandateEntry = z.infer<typeof mandateSchema>;
export type FaucetClaim = z.infer<typeof claimSchema>;
export type RegistryData = z.infer<typeof fileSchema>;

/**
 * The registry as the console uses it. Reads are synchronous because both
 * stores hold the registry in memory; writes resolve once they have landed.
 */
export interface RegistryStore {
  mandate(id: string): MandateEntry | undefined;
  /** Every mandate, oldest first, so a round robin over them keeps its place as new ones arrive. */
  all(): readonly MandateEntry[];
  /** A principal's mandates, newest first. */
  mandatesOf(principal: string): MandateEntry[];
  addMandate(entry: Omit<MandateEntry, 'recipients'>): Promise<void>;
  /**
   * Adds recipients to a mandate, or renames ones it has. A label belongs to
   * one address per mandate, so an agent naming it always means one wallet.
   */
  upsertRecipients(id: string, entries: readonly RecipientEntry[]): Promise<void>;
  faucetClaim(address: string): FaucetClaim | undefined;
  /** Keeps only the latest top up per address, which is all the cooldown needs. */
  recordFaucet(claim: FaucetClaim): Promise<void>;
}

/** What one write changed, for a store that saves changes rather than the whole registry. */
export type RegistryChange =
  | { readonly kind: 'mandate'; readonly entry: MandateEntry }
  | {
      readonly kind: 'recipients';
      readonly id: string;
      readonly recipients: readonly RecipientEntry[];
    }
  | {
      readonly kind: 'faucet';
      readonly claim: FaucetClaim;
      /** Addresses whose claims fell past the cap and are forgotten. */
      readonly forgotten: readonly string[];
    };

/** Smaller caps, for tests that need to reach them. */
export interface RegistryLimits {
  readonly mandates?: number;
  readonly faucetClaims?: number;
}

export function emptyRegistry(): RegistryData {
  return { version: 1, mandates: [], faucet: [] };
}

/** Reads a registry file, or an empty registry when there is none yet. */
export function readRegistryFile(path: string): RegistryData {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return emptyRegistry();
    }
    throw new EngineError('config_invalid', 'the console registry cannot be read', {
      cause: error,
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new EngineError('config_invalid', 'the console registry is not valid JSON', {
      cause: error,
    });
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    throw new EngineError('config_invalid', 'the console registry is not in the expected format');
  }
  return parsed.data;
}

/** The registry in memory, with the rules every store shares; a store says how a change is saved. */
export abstract class MemoryRegistry implements RegistryStore {
  private data: RegistryData;
  private readonly maxMandates: number;
  private readonly maxFaucetClaims: number;
  private readonly byId = new Map<string, MandateEntry>();
  private readonly claims = new Map<string, FaucetClaim>();
  private queue: Promise<unknown> = Promise.resolve();

  protected constructor(data: RegistryData, limits: RegistryLimits = {}) {
    this.data = data;
    this.maxMandates = limits.mandates ?? MAX_MANDATES;
    this.maxFaucetClaims = limits.faucetClaims ?? MAX_FAUCET_CLAIMS;
    this.index();
  }

  /**
   * Saves a change. `draft` is the whole registry after it; `change` says what
   * moved, and is undefined when the write changed nothing.
   */
  protected abstract persist(
    draft: RegistryData,
    change: RegistryChange | undefined,
  ): Promise<void>;

  private index() {
    this.byId.clear();
    this.claims.clear();
    for (const m of this.data.mandates) this.byId.set(m.id, m);
    for (const c of this.data.faucet) this.claims.set(c.address, c);
  }

  /** Applies a change and saves it; memory changes only once the save landed. */
  private change(apply: (draft: RegistryData) => RegistryChange | undefined): Promise<void> {
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.data);
      const change = apply(draft);
      await this.persist(draft, change);
      this.data = draft;
      this.index();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  mandate(id: string): MandateEntry | undefined {
    return this.byId.get(id);
  }

  all(): readonly MandateEntry[] {
    return this.data.mandates;
  }

  mandatesOf(principal: string): MandateEntry[] {
    return this.data.mandates
      .filter((m) => m.principal === principal)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  addMandate(entry: Omit<MandateEntry, 'recipients'>): Promise<void> {
    return this.change((draft) => {
      if (draft.mandates.some((m) => m.id === entry.id)) return undefined;
      if (draft.mandates.length >= this.maxMandates) {
        throw new EngineError('config_invalid', 'the console registry is full');
      }
      const added = { ...entry, recipients: [] };
      draft.mandates.push(added);
      return { kind: 'mandate', entry: added };
    });
  }

  upsertRecipients(id: string, entries: readonly RecipientEntry[]): Promise<void> {
    return this.change((draft) => {
      const m = draft.mandates.find((x) => x.id === id);
      if (m === undefined) throw new EngineError('input_invalid', 'no such mandate');
      const before = JSON.stringify(m.recipients);
      for (const e of entries) {
        m.recipients = m.recipients.filter((r) => r.label !== e.label || r.address === e.address);
        const at = m.recipients.findIndex((r) => r.address === e.address);
        if (at === -1) {
          if (m.recipients.length >= MAX_RECIPIENTS) continue;
          m.recipients.push(e);
        } else {
          m.recipients[at] = e;
        }
      }
      if (JSON.stringify(m.recipients) === before) return undefined;
      return { kind: 'recipients', id, recipients: m.recipients };
    });
  }

  faucetClaim(address: string): FaucetClaim | undefined {
    return this.claims.get(address);
  }

  /** Past the cap the oldest go first; by then their cooldown is long over. */
  recordFaucet(claim: FaucetClaim): Promise<void> {
    return this.change((draft) => {
      draft.faucet = draft.faucet.filter((c) => c.address !== claim.address);
      draft.faucet.push(claim);
      let forgotten: string[] = [];
      if (draft.faucet.length > this.maxFaucetClaims) {
        forgotten = draft.faucet
          .splice(0, draft.faucet.length - this.maxFaucetClaims)
          .map((c) => c.address);
      }
      return { kind: 'faucet', claim, forgotten };
    });
  }
}

/** The registry in one JSON file, the store the console has always used. */
export class ConsoleRegistry extends MemoryRegistry {
  readonly path: string;

  private constructor(path: string, data: RegistryData, limits?: RegistryLimits) {
    super(data, limits);
    this.path = path;
  }

  /** Reads the registry, or starts an empty one; fails at start if the directory cannot be made. */
  static open(path: string, limits?: RegistryLimits): ConsoleRegistry {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (error) {
      throw new EngineError('config_invalid', 'the console data directory cannot be created', {
        cause: error,
      });
    }
    return new ConsoleRegistry(path, readRegistryFile(path), limits);
  }

  /** Every write rewrites the whole file, even one that changed nothing, as it always has. */
  protected async persist(draft: RegistryData): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${String(process.pid)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

/** The label a recipient gets when its owner gave none. */
export function defaultLabel(existing: readonly RecipientEntry[], address: string): string {
  return existing.find((r) => r.address === address)?.label ?? `recipient-${address.slice(0, 6)}`;
}
