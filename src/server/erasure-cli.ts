// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// npm run recipients:erasure, or node dist/server/erasure-cli.js in the image:
// the operator's side of recipient erasure. docs/runbooks/recipient-erasure.md
// says when each command is used.
//
//   erase  --principal <id> --project <id> --recipient <id>
//          Erases one recipient, as an operator, for a request that reached
//          UJIRA directly rather than through the principal.
//   export [--after-time <iso> --after-id <id>]
//          Prints the erasure ledger of every tenant, one JSON line each.
//   replay --file <path>
//          Applies every erasure in a ledger export or a log file again, to a
//          database restored from before them.
//
// It connects with the service logins, never the migrator: erase and replay
// run as the app under each tenant's own context, and export as the worker
// through the one function that reads the ledger. It prints ids and counts,
// never a recipient's details, and a failure as its message alone.

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import {
  createDatabase,
  DatabaseConfigError,
  loadServiceDatabaseConfig,
  MAX_LEDGER_PAGE,
  type LedgerCursor,
  type ProjectContext,
} from '../db/index.js';
import {
  createRecipientErasureService,
  ErasureError,
  ledgerLine,
  parseReplayLines,
  ReplayInputError,
  type ParsedReplay,
  type RecipientErasureService,
} from '../identity/erasure.js';
import { jsonLog } from '../log.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface ErasureOutput {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** What the command opens; a test hands in its own. */
export interface ErasureDeps {
  readonly open?: (
    env: Env,
    output: ErasureOutput,
  ) => {
    readonly service: RecipientErasureService;
    readonly close: () => Promise<void>;
  };
  readonly readText?: (path: string) => Promise<string>;
}

export const USAGE = [
  'usage: recipients:erasure erase --principal <id> --project <id> --recipient <id>',
  '       recipients:erasure export [--after-time <iso time> --after-id <id>]',
  '       recipients:erasure replay --file <path>',
].join('\n');

const uuid = z.uuid();

class UsageError extends Error {
  override readonly name = 'UsageError';
}

function required(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== 'string' || !uuid.safeParse(value).success) {
    throw new UsageError(`--${name} must be an id`);
  }
  return value;
}

function cursorOf(values: Record<string, unknown>): LedgerCursor | undefined {
  const time = values['after-time'];
  const id = values['after-id'];
  if (time === undefined && id === undefined) return undefined;
  if (typeof time !== 'string' || typeof id !== 'string') {
    throw new UsageError('--after-time and --after-id go together');
  }
  const erasedAt = new Date(time);
  if (Number.isNaN(erasedAt.getTime())) throw new UsageError('--after-time must be an ISO time');
  if (!uuid.safeParse(id).success) throw new UsageError('--after-id must be an id');
  return { erasedAt, erasureId: id };
}

function safeMessage(error: unknown): string {
  if (
    error instanceof UsageError ||
    error instanceof ErasureError ||
    error instanceof ReplayInputError ||
    error instanceof DatabaseConfigError
  ) {
    return error.message;
  }
  // A database error's detail can quote a row, so only its code.
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : 'error';
  return typeof code === 'string' ? `${name} ${code}` : name;
}

type Plan =
  | {
      readonly command: 'erase';
      readonly context: ProjectContext;
      readonly recipientId: string;
    }
  | { readonly command: 'export'; readonly after: LedgerCursor | undefined }
  | { readonly command: 'replay'; readonly input: ParsedReplay };

async function planOf(
  command: Plan['command'],
  values: Record<string, unknown>,
  deps: ErasureDeps,
): Promise<Plan> {
  if (command === 'erase') {
    return {
      command,
      context: {
        principalId: required(values, 'principal'),
        projectId: required(values, 'project'),
      },
      recipientId: required(values, 'recipient'),
    };
  }
  if (command === 'export') return { command, after: cursorOf(values) };
  const file = values['file'];
  if (typeof file !== 'string' || file === '') {
    throw new UsageError('--file names the ledger export or log file to replay');
  }
  const read = deps.readText ?? ((path: string) => readFile(path, 'utf8'));
  return { command, input: parseReplayLines(await read(file)) };
}

const realOpen: NonNullable<ErasureDeps['open']> = (env, output) => {
  const db = createDatabase(loadServiceDatabaseConfig(env));
  // The service's own lines go to stderr as JSON, through the same sink the
  // server uses, so stdout holds only what the command answers.
  const log = jsonLog({ write: output.err, service: 'ujira-erasure' });
  return { service: createRecipientErasureService({ db, log }), close: () => db.close() };
};

export async function runErasure(
  argv: readonly string[],
  env: Env,
  output: ErasureOutput,
  deps: ErasureDeps = {},
): Promise<number> {
  const [command, ...rest] = argv;
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        principal: { type: 'string' },
        project: { type: 'string' },
        recipient: { type: 'string' },
        file: { type: 'string' },
        'after-time': { type: 'string' },
        'after-id': { type: 'string' },
      },
    }).values;
  } catch {
    output.err(USAGE);
    return 2;
  }
  if (command !== 'erase' && command !== 'export' && command !== 'replay') {
    output.err(USAGE);
    return 2;
  }
  const correlationId = `erasure-cli-${String(Date.now())}`;
  try {
    // Arguments, and the file to replay, are checked before anything is opened.
    const plan = await planOf(command, values, deps);

    const { service, close } = (deps.open ?? realOpen)(env, output);
    try {
      if (plan.command === 'erase') {
        const result = await service.erase(
          plan.context,
          { recipientId: plan.recipientId, actor: { kind: 'system' }, requestedBy: 'operator' },
          correlationId,
        );
        output.out(
          JSON.stringify({
            erasureId: result.erasure.id,
            recipientId: result.erasure.recipientId,
            erasedAt: result.erasure.erasedAt.toISOString(),
            alreadyErased: result.alreadyErased,
            removed: result.removed,
          }),
        );
        return 0;
      }
      if (plan.command === 'export') {
        let after = plan.after;
        let count = 0;
        for (;;) {
          const page = await service.ledger(after, MAX_LEDGER_PAGE);
          for (const entry of page) output.out(ledgerLine(entry));
          count += page.length;
          const last = page.at(-1);
          if (page.length < MAX_LEDGER_PAGE || last === undefined) break;
          after = { erasedAt: last.erasedAt, erasureId: last.erasureId };
        }
        output.err(`erasure: exported ${String(count)} erasures`);
        return 0;
      }
      const report = await service.replay(plan.input.records, correlationId);
      output.out(
        JSON.stringify({
          ...report,
          records: plan.input.records.length,
          skipped: plan.input.skipped,
        }),
      );
      return 0;
    } finally {
      await close();
    }
  } catch (error) {
    output.err(`erasure: ${safeMessage(error)}`);
    return error instanceof UsageError ? 2 : 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runErasure(process.argv.slice(2), process.env, {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}
