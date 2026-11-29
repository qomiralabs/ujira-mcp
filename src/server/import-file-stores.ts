// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// npm run db:import-files, or node dist/server/import-file-stores.js in the
// image: imports the console's JSON files into Postgres for the move to
// UJIRA_STORE=postgres. docs/runbooks/import-file-stores.md is the cutover.
//
// Each console mandate's principal is checked against the chain before it is
// written, since anyone with the volume can edit the files; see
// src/import/file-stores.ts.
//
// It reads the files and never writes them. It writes to a database on this
// machine only, unless --allow-remote-database says a remote or hosted one is
// meant. It prints counts and digests, never a record's values, and a failure
// as its message alone: a cause can quote the file it failed on.

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { createEngine, loadSettings, type Settings } from '../config.js';
import { readRegistryFile } from '../console/registry.js';
import {
  createDatabase,
  DatabaseConfigError,
  databaseTargets,
  loadDatabaseConfig,
  ResetRefusedError,
} from '../db/index.js';
import { readTestWalletFile } from '../demo/wallets.js';
import { EngineError } from '../errors.js';
import {
  dryRunReport,
  importFileStores,
  skipLines,
  skippedMandates,
  type FileStores,
  type ImportReport,
  type MandateReader,
} from '../import/file-stores.js';
import { SealError } from '../keys/sealer.js';
import { requireSealer } from '../keys/settings.js';
import { ReceiptLog } from '../receipts/log.js';
import { stellarAccounts } from './db-reset.js';
import { consoleNetwork, consoleTenantsFor } from './stores.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface ImportOutput {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export const REGISTRY_FILE = 'console-registry.json';
export const RECEIPTS_FILE = 'receipts.json';
export const TEST_WALLETS_FILE = 'test-wallets.json';

const USAGE =
  'usage: db:import-files --data-dir <dir> [--receipts <file>] [--dry-run] [--allow-skips] [--without-test-wallets] [--allow-remote-database]';

class ImportRefusedError extends Error {
  override readonly name = 'ImportRefusedError';
}

const refuse = (message: string): never => {
  throw new ImportRefusedError(message);
};

/** A failure as its own message, for the errors this command words itself; a name and code otherwise. */
function safeMessage(error: unknown): string {
  if (
    error instanceof ImportRefusedError ||
    error instanceof ResetRefusedError ||
    error instanceof DatabaseConfigError ||
    error instanceof EngineError ||
    error instanceof SealError
  ) {
    return error.message;
  }
  // A database error's detail can name the row it stopped on, so only its code.
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : 'error';
  return typeof code === 'string' ? `${name} ${code}` : name;
}

interface Options {
  readonly dataDir: string;
  readonly receipts: string;
  readonly dryRun: boolean;
  readonly allowSkips: boolean;
  readonly withoutTestWallets: boolean;
  readonly allowRemote: boolean;
}

function options(argv: readonly string[]): Options | undefined {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        'data-dir': { type: 'string' },
        receipts: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        'allow-skips': { type: 'boolean', default: false },
        'without-test-wallets': { type: 'boolean', default: false },
        'allow-remote-database': { type: 'boolean', default: false },
      },
    });
  } catch {
    return undefined;
  }
  const dataDir = parsed.values['data-dir'];
  if (dataDir === undefined || dataDir.trim() === '') return undefined;
  return {
    dataDir,
    receipts: parsed.values.receipts ?? join(dataDir, RECEIPTS_FILE),
    dryRun: parsed.values['dry-run'],
    allowSkips: parsed.values['allow-skips'],
    withoutTestWallets: parsed.values['without-test-wallets'],
    allowRemote: parsed.values['allow-remote-database'],
  };
}

/** Where the import would write, checked before anything is read or opened. */
function checkTarget(env: Env, o: Options, output: ImportOutput): void {
  // Once the server writes to Postgres, the files are stale: importing them
  // again would put older receipts back over newer ones.
  if (env['UJIRA_STORE']?.trim() === 'postgres') {
    refuse('UJIRA_STORE is postgres, so the database is already the store; the files are stale');
  }
  const targets = databaseTargets(env);
  for (const t of targets) {
    if (t.kind === 'loopback' || o.allowRemote) continue;
    refuse(
      t.kind === 'hosted'
        ? `${t.key} names a hosted database (Render, Railway or Supabase); pass --allow-remote-database to import into it on purpose`
        : `${t.key} names a host that is not this machine; pass --allow-remote-database to import into it on purpose`,
    );
  }
  const first = targets[0];
  if (first === undefined) {
    output.out('import: no database is set');
    return;
  }
  const where = targets.some((t) => t.kind !== 'loopback')
    ? 'a remote host, allowed by --allow-remote-database'
    : 'this machine';
  output.out(`import: target database ${first.database} on ${where}`);
}

function readFiles(o: Options, output: ImportOutput): FileStores {
  const isDir = (() => {
    try {
      return statSync(o.dataDir).isDirectory();
    } catch {
      return false;
    }
  })();
  if (!isDir) refuse('the data directory does not exist or is not a directory');
  const registryPath = join(o.dataDir, REGISTRY_FILE);
  const walletsPath = join(o.dataDir, TEST_WALLETS_FILE);
  const present = (path: string) => (existsSync(path) ? 'found' : 'absent');
  output.out(
    `import: ${REGISTRY_FILE} ${present(registryPath)}, receipts ${present(o.receipts)}, ` +
      `${TEST_WALLETS_FILE} ${o.withoutTestWallets ? 'left out' : present(walletsPath)}`,
  );
  if (!existsSync(registryPath) && !existsSync(o.receipts) && !existsSync(walletsPath)) {
    refuse('none of the files is in the data directory; is it the right one?');
  }
  return {
    registry: readRegistryFile(registryPath),
    receipts: [],
    testWallets: o.withoutTestWallets ? [] : readTestWalletFile(walletsPath),
  };
}

function print(report: ImportReport, allowSkips: boolean, output: ImportOutput): void {
  const header = ['table', 'files', 'database', 'inserted', 'updated', 'unchanged'];
  const rows = report.tables.map((t) => [
    t.table,
    String(t.files),
    t.database === undefined ? '-' : String(t.database),
    String(t.inserted),
    String(t.updated),
    String(t.unchanged),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]) =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join('  ');
  output.out(line(header));
  for (const r of rows) output.out(line(r));
  if (report.digest !== undefined) {
    output.out(`import: digest of the files    ${report.digest.files}`);
    output.out(`import: digest of the database ${report.digest.database}`);
  }
  // Skips someone allowed belong to a good run; any other skip stops it.
  const skipped = allowSkips ? output.out : output.err;
  for (const s of skipLines(report.skipped)) skipped(`import: ${s}`);
  for (const p of report.problems) output.err(`import: ${p}`);
}

/** What the command reaches beyond the files and the database; tests stand in for the chain. */
export interface ImportDeps {
  readonly chain?: (settings: Settings) => MandateReader;
}

// The adapter the server reads mandates with, over the same RPC and read source.
const serverChain = (settings: Settings): MandateReader => createEngine(settings).adapter;

export async function runImport(
  argv: readonly string[],
  env: Env,
  output: ImportOutput,
  deps: ImportDeps = {},
): Promise<number> {
  const o = options(argv);
  if (o === undefined) {
    output.err(USAGE);
    return 2;
  }
  try {
    checkTarget(env, o, output);
    // The same settings the server runs on: the shared agent key, the asset
    // and the network every imported mandate is written with.
    const settings = loadSettings(env);
    const read = readFiles(o, output);
    const files: FileStores = { ...read, receipts: await new ReceiptLog(o.receipts).all() };
    const sealer =
      files.testWallets.length > 0 ? requireSealer(env, 'importing test wallets') : undefined;

    const chain = (deps.chain ?? serverChain)(settings);

    if (o.dryRun) {
      const report = await dryRunReport(files, chain);
      print(report, o.allowSkips, output);
      if (report.problems.length > 0) return 1;
      if (skippedMandates(report.skipped) > 0 && !o.allowSkips) {
        output.err(
          'import: the import would skip mandates and write nothing; pass --allow-skips to import the rest',
        );
        return 1;
      }
      output.out('import: dry run, nothing was written');
      return 0;
    }

    const db = createDatabase(loadDatabaseConfig(env));
    try {
      const tenants = consoleTenantsFor({
        db,
        settings,
        accounts: stellarAccounts,
        network: consoleNetwork(settings),
      });
      const report = await importFileStores(files, {
        db,
        tenants,
        agent: settings.agent.publicKey,
        chain,
        allowSkips: o.allowSkips,
        ...(sealer === undefined ? {} : { sealer }),
      });
      print(report, o.allowSkips, output);
      if (!report.verified) {
        output.err('import: the database does not hold exactly what the files hold');
        return 1;
      }
      output.out('import: verified, the database holds exactly what the files hold');
      return 0;
    } finally {
      await db.close();
    }
  } catch (error) {
    output.err(`import: ${safeMessage(error)}`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runImport(process.argv.slice(2), process.env, {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}
