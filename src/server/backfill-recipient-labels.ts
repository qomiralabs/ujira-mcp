// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// npm run db:backfill-recipient-labels, or
// node dist/server/backfill-recipient-labels.js in the image: seals the label
// of every recipient written before labels were sealed, and rehashes every
// label hashed under an earlier hash key. docs/runbooks/recipient-labels.md
// says when to run it.
//
// It runs as the schema owner through UJIRA_DB_MIGRATOR_URL, with the same
// UJIRA_KEY_ENCRYPTION_KEY and UJIRA_LABEL_HASH_KEY the server has. It is safe
// while the server serves traffic and safe to run again: it picks up whatever
// is left. --verify reads every row and changes nothing.
//
// It prints counts and recipient ids, never a label, and a failure as its
// message alone.

import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  DatabaseConfigError,
  LABEL_BACKFILL_MAX_BATCH,
  LabelBackfillError,
  loadDatabaseConfig,
  runLabelBackfill,
  verifyLabels,
  type FullDatabaseConfig,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import { requireRecipientLabels } from '../keys/settings.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface BackfillOutput {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE =
  'usage: db:backfill-recipient-labels [--dry-run | --verify] [--batch-size <n>] [--max-batches <n>] [--pause-ms <n>]';

interface Options {
  readonly mode: 'run' | 'dry-run' | 'verify';
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly pauseMs?: number;
}

function whole(raw: string | undefined, max: number): number | undefined | null {
  if (raw === undefined) return undefined;
  if (!/^[0-9]{1,7}$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return value >= 1 && value <= max ? value : null;
}

export function backfillOptions(argv: readonly string[]): Options | undefined {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        'dry-run': { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        'batch-size': { type: 'string' },
        'max-batches': { type: 'string' },
        'pause-ms': { type: 'string' },
      },
    });
  } catch {
    return undefined;
  }
  const { values } = parsed;
  if (values['dry-run'] && values.verify) return undefined;
  const batchSize = whole(values['batch-size'], LABEL_BACKFILL_MAX_BATCH);
  const maxBatches = whole(values['max-batches'], 1_000_000);
  const pauseMs = whole(values['pause-ms'], 60_000);
  if (batchSize === null || maxBatches === null || pauseMs === null) return undefined;
  return {
    mode: values.verify ? 'verify' : values['dry-run'] ? 'dry-run' : 'run',
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(maxBatches === undefined ? {} : { maxBatches }),
    ...(pauseMs === undefined ? {} : { pauseMs }),
  };
}

/** A failure as its own message, for the errors worded here; a name and code otherwise. */
function safeMessage(error: unknown): string {
  if (
    error instanceof EngineError ||
    error instanceof DatabaseConfigError ||
    error instanceof LabelBackfillError
  ) {
    return error.message;
  }
  // A database error's detail can quote the row it stopped on.
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : 'error';
  return typeof code === 'string' ? `${name} ${code}` : name;
}

export interface BackfillDeps {
  readonly config?: (env: Env) => FullDatabaseConfig;
}

export async function runBackfillCommand(
  argv: readonly string[],
  env: Env,
  output: BackfillOutput,
  deps: BackfillDeps = {},
): Promise<number> {
  const o = backfillOptions(argv);
  if (o === undefined) {
    output.err(USAGE);
    return 2;
  }
  try {
    const labels = requireRecipientLabels(env, 'the label backfill');
    const config = (deps.config ?? loadDatabaseConfig)(env);
    const log = output.out;
    if (o.mode === 'verify') {
      const report = await verifyLabels(config, {
        labels,
        log,
        ...(o.batchSize === undefined ? {} : { batchSize: o.batchSize }),
      });
      const clean = report.plain === 0 && report.stale === 0 && report.failed === 0;
      (clean ? output.out : output.err)(
        clean
          ? 'label verify: every recipient label is sealed, hashed under the current key, and checks out'
          : 'label verify: not done; run the backfill, then verify again',
      );
      return clean ? 0 : 1;
    }
    const report = await runLabelBackfill(config, {
      labels,
      log,
      dryRun: o.mode === 'dry-run',
      ...(o.batchSize === undefined ? {} : { batchSize: o.batchSize }),
      ...(o.maxBatches === undefined ? {} : { maxBatches: o.maxBatches }),
      ...(o.pauseMs === undefined ? {} : { pauseMs: o.pauseMs }),
    });
    if (o.mode === 'dry-run') return 0;
    if (report.remaining > 0) {
      output.err(
        `label backfill: ${String(report.remaining)} recipients still to do; run it again, and resolve any conflict or unreadable row it named`,
      );
      return 1;
    }
    output.out('label backfill: done, every recipient label is sealed');
    return 0;
  } catch (error) {
    output.err(`label backfill: ${safeMessage(error)}`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runBackfillCommand(process.argv.slice(2), process.env, {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}
