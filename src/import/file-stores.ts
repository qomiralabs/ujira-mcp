// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Brings the console's JSON files into Postgres, for the move to
// UJIRA_STORE=postgres: the registry's mandates with their recipient names
// and faucet claims, every receipt, and the test wallets with their keys
// sealed under the key encryption key.
//
// Every write goes through the same tenancy and repositories the server uses
// with the Postgres store, and is an upsert on the record's natural key, so a
// second run writes nothing and a run cut short is finished by running it
// again. After writing, it reads everything back the way the server will and
// compares a digest of both sides, so a count that matches over different
// rows is still caught.
//
// The files sit on a volume anyone with a shell on the service can edit, so
// the registry's word for who owns a mandate is not taken: each mandate is
// read from the chain first, and one the chain gives to another wallet, or
// does not hold at all, is left out with its receipts rather than handed to
// whoever the file names.
//
// What it reports is counts and digests only. A record's values, addresses
// included, never reach its output, and a test wallet's key never leaves
// memory except as ciphertext.

import { createHash } from 'node:crypto';

import {
  callOptions,
  ChainError,
  DEFAULT_CALL_TIMEOUT_MS,
  type ChainAdapter,
  type ChainErrorCode,
} from '../chain/adapter.js';
import { PostgresRegistry } from '../console/postgres-registry.js';
import type { FaucetClaim, MandateEntry, RegistryData } from '../console/registry.js';
import {
  consoleMandates,
  faucetClaims,
  receiptLog,
  testWallets,
  type Database,
  type UpsertResult,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import type { Sealer } from '../keys/sealer.js';
import { receiptToJson, type Receipt } from '../receipts/log.js';
import { PostgresReceiptStore, entryToReceipt } from '../receipts/postgres-store.js';
import { consoleTime, type ConsoleTenants } from '../tenancy/console-tenants.js';

/** A test wallet as the demo's file keeps it. */
export interface TestWalletSecret {
  readonly address: string;
  readonly secret: string;
  readonly createdAt: string;
}

/** What the files hold, already read and checked against their formats. */
export interface FileStores {
  readonly registry: RegistryData;
  readonly receipts: readonly Receipt[];
  readonly testWallets: readonly TestWalletSecret[];
}

export const TABLES = [
  'principals',
  'console mandates',
  'public demo mandates',
  'recipient names',
  'receipts',
  'faucet claims',
  'test wallets',
] as const;

export type Table = (typeof TABLES)[number];

export interface TableReport {
  readonly table: Table;
  readonly files: number;
  /** What the database holds once the import is done; absent on a dry run. */
  readonly database?: number;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
}

/** Reads a mandate's configuration from the chain; a chain adapter is one. */
export type MandateReader = Pick<ChainAdapter, 'readMandate'>;

/** The console mandates the chain did not vouch for, in counts. */
export interface Skipped {
  /** The chain names another wallet as the mandate's principal than the registry does. */
  readonly otherOwner: number;
  /** The chain holds no mandate at the registry's address. */
  readonly unknown: number;
  /** The receipts of those mandates, left out with them. */
  readonly receipts: number;
}

export const NO_SKIPS: Skipped = { otherOwner: 0, unknown: 0, receipts: 0 };

export function skippedMandates(s: Skipped): number {
  return s.otherOwner + s.unknown;
}

/** The files as the chain vouches for them, and what was left out. */
export interface OwnerCheck {
  readonly files: FileStores;
  readonly skipped: Skipped;
}

export interface ImportReport {
  readonly dryRun: boolean;
  readonly tables: readonly TableReport[];
  readonly skipped: Skipped;
  /** SHA-256 of the registry, faucet claims and receipts, from each side. */
  readonly digest?: { readonly files: string; readonly database: string };
  /** Why the database does not hold exactly what the files hold, in counts. */
  readonly problems: readonly string[];
  readonly verified: boolean;
}

export interface ImportOptions {
  readonly db: Database;
  readonly tenants: ConsoleTenants;
  /** The shared agent key the old console named in every mandate it made. */
  readonly agent: string;
  /** Seals the test wallets' keys; required when there are any to import. */
  readonly sealer?: Sealer;
  /** Where each console mandate's principal is checked before it is registered. */
  readonly chain: MandateReader;
  /** Imports the rest when the chain does not vouch for some mandates; otherwise nothing is written. */
  readonly allowSkips?: boolean;
  /** How long one mandate read may take. */
  readonly chainTimeoutMs?: number;
}

// What the chain answers for an address it holds no mandate at. A missing
// contract fails its read in simulation, which the adapter reports as
// TX_FAILED; a contract that is not a mandate may refuse instead. Everything
// else, timeouts and outages included, says nothing about the mandate.
const NOT_A_MANDATE: ReadonlySet<ChainErrorCode> = new Set<ChainErrorCode>([
  'TX_FAILED',
  'CONTRACT_REFUSED',
  'INVALID_ADDRESS',
]);

/**
 * Reads every console mandate from the chain and keeps only those whose
 * principal there is the wallet the registry names. A skipped mandate takes
 * its recipient names and receipts with it: left behind, its receipts would
 * be filed under the public demo principal. The public demo mandates are not
 * read: they belong to UJIRA, not to a wallet the file could name.
 *
 * Throws, so nothing is written, when the chain does not answer: a mandate
 * that could not be read is never taken as one the chain does not know.
 */
export async function checkOwners(
  files: FileStores,
  chain: MandateReader,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): Promise<OwnerCheck> {
  const kept: MandateEntry[] = [];
  const dropped = new Set<string>();
  let otherOwner = 0;
  let unknown = 0;
  for (const m of files.registry.mandates) {
    let principal: string;
    try {
      // The correlation id reaches logs, so it names the run, not the mandate.
      const read = await chain.readMandate(m.id, callOptions('import-file-stores', timeoutMs));
      principal = read.config.principal;
    } catch (error) {
      if (error instanceof ChainError && NOT_A_MANDATE.has(error.code)) {
        unknown += 1;
        dropped.add(m.id);
        continue;
      }
      const code = error instanceof ChainError ? error.code : 'an unexpected error';
      throw new EngineError(
        'rpc_unavailable',
        `the chain did not answer a mandate read (${code}); nothing was imported, run the import again once the chain answers`,
        { cause: error },
      );
    }
    if (principal === m.principal) {
      kept.push(m);
    } else {
      otherOwner += 1;
      dropped.add(m.id);
    }
  }
  const receipts = files.receipts.filter((r) => !dropped.has(r.mandate));
  return {
    files: {
      ...files,
      registry: { ...files.registry, mandates: kept },
      receipts,
    },
    skipped: { otherOwner, unknown, receipts: files.receipts.length - receipts.length },
  };
}

/** What was skipped, in counts, one line each; empty when nothing was. */
export function skipLines(s: Skipped): string[] {
  const lines: string[] = [];
  if (s.otherOwner > 0) {
    lines.push(
      `${String(s.otherOwner)} console mandate(s) skipped: the chain names another principal than the registry`,
    );
  }
  if (s.unknown > 0) {
    lines.push(`${String(s.unknown)} console mandate(s) skipped: the chain holds no such mandate`);
  }
  if (s.receipts > 0) {
    lines.push(`${String(s.receipts)} receipt(s) of the skipped mandates left out with them`);
  }
  return lines;
}

/** What a test wallet's ciphertext is sealed to, so it opens on its own row only. */
export function testWalletSealContext(address: string): string {
  return `demo.test_wallets:${address}`;
}

/** The contracts the receipts name that the registry does not: public demo mandates. */
export function publicDemoMandates(files: FileStores): string[] {
  const registered = new Set(files.registry.mandates.map((m) => m.id));
  const seen = new Set<string>();
  for (const r of files.receipts) {
    if (!registered.has(r.mandate)) seen.add(r.mandate);
  }
  return [...seen];
}

/** How many rows each table should hold once the files are imported. */
export function fileCounts(files: FileStores): Record<Table, number> {
  const demo = publicDemoMandates(files);
  const wallets = new Set(files.registry.mandates.map((m) => m.principal));
  return {
    principals: wallets.size + (demo.length > 0 ? 1 : 0),
    'console mandates': files.registry.mandates.length,
    'public demo mandates': demo.length,
    'recipient names': files.registry.mandates.reduce((n, m) => n + m.recipients.length, 0),
    receipts: files.receipts.length,
    'faucet claims': files.registry.faucet.length,
    'test wallets': files.testWallets.length,
  };
}

function duplicates(keys: readonly string[]): number {
  return keys.length - new Set(keys).size;
}

function badTimes(values: readonly string[]): number {
  return values.filter((v) => Number.isNaN(new Date(v).getTime())).length;
}

/**
 * What would stop the files from landing as they are, in counts. The stores
 * that wrote the files keep one record per key, so any of these means a file
 * was edited by hand.
 */
export function checkFiles(files: FileStores): string[] {
  const problems: string[] = [];
  const count = (n: number, what: string) => {
    if (n > 0) problems.push(`${String(n)} ${what}`);
  };
  const { mandates, faucet } = files.registry;
  count(duplicates(mandates.map((m) => m.id)), 'mandate(s) appear twice in the registry');
  count(
    mandates.reduce((n, m) => n + duplicates(m.recipients.map((r) => r.label)), 0),
    'recipient name(s) appear twice on one mandate',
  );
  count(duplicates(faucet.map((c) => c.address)), 'faucet claim(s) appear twice');
  count(
    duplicates(files.receipts.map((r) => `${r.mandate} ${r.task_id}`)),
    'receipt(s) appear twice for one task',
  );
  count(duplicates(files.testWallets.map((w) => w.address)), 'test wallet(s) appear twice');
  count(
    badTimes([
      ...mandates.map((m) => m.createdAt),
      ...faucet.map((c) => c.at),
      ...files.receipts.flatMap((r) => [r.created_at, r.updated_at]),
      ...files.testWallets.map((w) => w.createdAt),
    ]),
    'time(s) are not timestamps',
  );
  return problems;
}

const iso = (value: string): string => new Date(value).toISOString();

// JSON with every object's keys in order, so the same records always hash the same.
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const byKey =
  <T>(key: (t: T) => string) =>
  (a: T, b: T): number => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  };

/**
 * SHA-256 of the registry, faucet claims and receipts, independent of the
 * order they are held in and of how each time is written. The test wallets
 * are left out: they are checked by opening each one, and a digest of keys is
 * still a value derived from keys.
 */
export function storesDigest(
  mandates: readonly MandateEntry[],
  faucet: readonly FaucetClaim[],
  receipts: readonly Receipt[],
): string {
  const canonical = {
    mandates: [...mandates]
      .sort(byKey((m) => m.id))
      .map((m) => ({ ...m, createdAt: iso(m.createdAt) })),
    faucet: [...faucet].sort(byKey((c) => c.address)).map((c) => ({ ...c, at: iso(c.at) })),
    receipts: [...receipts].sort(byKey((r) => `${r.mandate} ${r.task_id}`)).map((r) => ({
      ...receiptToJson(r),
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    })),
  };
  return createHash('sha256').update(stable(canonical)).digest('hex');
}

interface Tally {
  inserted: number;
  updated: number;
  unchanged: number;
}

const emptyTally = (): Tally => ({ inserted: 0, updated: 0, unchanged: 0 });

function tallied(t: Tally, result: UpsertResult, n = 1): void {
  t[result] += n;
}

/**
 * The report of a dry run: what the files hold once the chain has vouched for
 * each console mandate, with nothing written or read back. It reads the chain
 * as the import does, so a skip or an outage shows here first.
 */
export async function dryRunReport(
  files: FileStores,
  chain: MandateReader,
  timeoutMs?: number,
): Promise<ImportReport> {
  const problems = checkFiles(files);
  const checked = await checkOwners(files, chain, timeoutMs);
  const counts = fileCounts(checked.files);
  return {
    dryRun: true,
    tables: TABLES.map((table) => ({ table, files: counts[table], ...emptyTally() })),
    skipped: checked.skipped,
    problems,
    verified: false,
  };
}

/**
 * Imports the files, then reads everything back and compares. Refuses before
 * writing anything when the files do not check out, when there are test
 * wallets and no key to seal them with, when the chain does not answer, or
 * when it does not vouch for a console mandate and skips were not allowed.
 */
export async function importFileStores(
  original: FileStores,
  o: ImportOptions,
): Promise<ImportReport> {
  const problems = checkFiles(original);
  if (problems.length > 0) {
    throw new EngineError(
      'input_invalid',
      `the files do not check out, nothing was imported: ${problems.join('; ')}`,
    );
  }
  if (original.testWallets.length > 0 && o.sealer === undefined) {
    throw new EngineError(
      'config_invalid',
      'there are test wallets to import and no key encryption key to seal them with',
    );
  }
  // Every mandate is read before the first write, so an outage partway
  // through leaves the database as it was.
  const { files, skipped } = await checkOwners(original, o.chain, o.chainTimeoutMs);
  if (skippedMandates(skipped) > 0 && o.allowSkips !== true) {
    throw new EngineError(
      'input_invalid',
      `${skipLines(skipped).join('; ')}; nothing was imported, pass --allow-skips to import the rest`,
    );
  }
  const { db, tenants } = o;
  const tallies = Object.fromEntries(TABLES.map((t) => [t, emptyTally()])) as Record<Table, Tally>;

  // The registry first, in the order the file keeps it, which is the order the
  // console lists and the keep alive pass walks.
  for (const m of files.registry.mandates) {
    const known = await tenants.ofMandate(m.id);
    const ref =
      known ??
      (await tenants.register(
        { kind: 'wallet', wallet: m.principal },
        {
          contract: m.id,
          principalWallet: m.principal,
          agent: o.agent,
          createdAt: consoleTime(m.createdAt, 'createdAt'),
          createdTxHash: m.createTx,
        },
        'registry',
      ));
    tallied(tallies['console mandates'], known === undefined ? 'inserted' : 'unchanged');
    const changed = await db
      .tenant(ref)
      .transaction((tx) => consoleMandates.setRecipients(tx, ref.mandateId, m.recipients));
    tallied(
      tallies['recipient names'],
      !changed ? 'unchanged' : known === undefined ? 'inserted' : 'updated',
      m.recipients.length,
    );
  }

  for (const claim of files.registry.faucet) {
    // Claims belong to no tenant, so they need no tenant context.
    const result = await db.unscoped((tx) =>
      faucetClaims.record(tx, {
        address: claim.address,
        txHash: claim.hash,
        claimedAt: consoleTime(claim.at, 'at'),
      }),
    );
    tallied(tallies['faucet claims'], result);
  }

  // Every contract the registry does not hold is a public demo mandate: the
  // server only ever wrote receipts for the registry's mandates and its own.
  const demo = publicDemoMandates(files);
  const demoKnown = new Set<string>();
  for (const contract of demo) {
    if ((await tenants.ofMandate(contract)) !== undefined) demoKnown.add(contract);
  }
  const receipts = new PostgresReceiptStore({ db, tenants, publicDemo: () => true });
  for (const r of files.receipts) tallied(tallies.receipts, await receipts.write(r));
  for (const contract of demo) {
    tallied(tallies['public demo mandates'], demoKnown.has(contract) ? 'unchanged' : 'inserted');
  }

  if (o.sealer !== undefined) {
    for (const w of files.testWallets) {
      const plain = Buffer.from(w.secret, 'utf8');
      const sealed = o.sealer.seal(plain, testWalletSealContext(w.address));
      plain.fill(0);
      const result = await db.unscoped((tx) =>
        testWallets.add(tx, {
          address: w.address,
          ciphertext: sealed.ciphertext,
          nonce: sealed.nonce,
          createdAt: consoleTime(w.createdAt, 'createdAt'),
        }),
      );
      tallied(tallies['test wallets'], result);
    }
  }

  const readBack = await readDatabase(files, o);
  const counts = fileCounts(files);
  const fileDigest = storesDigest(files.registry.mandates, files.registry.faucet, files.receipts);
  const found: string[] = [...readBack.problems];
  for (const table of TABLES) {
    if (readBack.counts[table] !== counts[table]) {
      found.push(
        `${table}: the files hold ${String(counts[table])}, the database ${String(readBack.counts[table])}`,
      );
    }
  }
  if (readBack.digest !== fileDigest)
    found.push('the digests of the files and the database differ');
  return {
    dryRun: false,
    skipped,
    tables: TABLES.map((table) => ({
      table,
      files: counts[table],
      database: readBack.counts[table],
      ...tallies[table],
    })),
    digest: { files: fileDigest, database: readBack.digest },
    problems: found,
    verified: found.length === 0,
  };
}

interface ReadBack {
  readonly counts: Record<Table, number>;
  readonly digest: string;
  readonly problems: readonly string[];
}

/** Everything the import wrote, read the way the server reads it with UJIRA_STORE=postgres. */
async function readDatabase(files: FileStores, o: ImportOptions): Promise<ReadBack> {
  const { db, tenants } = o;
  const problems: string[] = [];
  const registry = await PostgresRegistry.open({ db, tenants, agent: o.agent });
  const mandates = registry.all();

  const claims = await db.unscoped((tx) => faucetClaims.all(tx));
  const faucet: FaucetClaim[] = claims.map((c) => ({
    address: c.address,
    hash: c.txHash,
    at: c.claimedAt.toISOString(),
  }));

  // Every mandate either side knows of, so a receipt the files do not hold
  // shows up as a difference too.
  const principals = new Set<string>();
  const contracts = new Set<string>([
    ...mandates.map((m) => m.id),
    ...files.registry.mandates.map((m) => m.id),
    ...files.receipts.map((r) => r.mandate),
  ]);
  const receipts: Receipt[] = [];
  let demoMandates = 0;
  for (const contract of contracts) {
    const ref = await tenants.ofMandate(contract);
    if (ref === undefined) continue;
    principals.add(ref.principalId);
    if (!mandates.some((m) => m.id === contract)) demoMandates += 1;
    const entries = await db.tenant(ref).transaction((tx) => receiptLog.list(tx, ref.mandateId));
    receipts.push(...entries.map((e) => entryToReceipt(contract, e)));
  }

  let wallets: number;
  if (o.sealer !== undefined) {
    const rows = await db.unscoped((tx) => testWallets.all(tx));
    wallets = rows.length;
    const held = new Map(rows.map((r) => [r.address, r]));
    let unopened = 0;
    for (const w of files.testWallets) {
      const row = held.get(w.address);
      if (row === undefined) continue;
      let opened: Buffer | undefined;
      try {
        opened = o.sealer.open(
          { ciphertext: row.ciphertext, nonce: row.nonce },
          testWalletSealContext(w.address),
        );
        if (opened.toString('utf8') !== w.secret) unopened += 1;
      } catch {
        // The cause says only that it did not open, which the count says too.
        unopened += 1;
      } finally {
        opened?.fill(0);
      }
    }
    if (unopened > 0) {
      problems.push(`${String(unopened)} test wallet(s) do not open to the key the file holds`);
    }
  } else {
    wallets = await db.unscoped((tx) => testWallets.count(tx));
  }

  return {
    counts: {
      principals: principals.size,
      'console mandates': mandates.length,
      'public demo mandates': demoMandates,
      'recipient names': mandates.reduce((n, m) => n + m.recipients.length, 0),
      receipts: receipts.length,
      'faucet claims': faucet.length,
      'test wallets': wallets,
    },
    digest: storesDigest(mandates, faucet, receipts),
    problems,
  };
}
