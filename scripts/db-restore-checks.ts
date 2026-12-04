// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The command line behind scripts/db-restore.sh for everything that touches
// the database; the rules and checks themselves are in src/db/restore-check.ts.
// Run it with tsx:
//
//   target            check RESTORE_TARGET_ADMIN_URL and print its host, port,
//                     login, password and whether it is remote, NUL separated,
//                     for libpq's environment
//   prepare <db>      read pg_restore's schema SQL on stdin, create every role
//                     it names that the server lacks (no login), and create
//                     the empty database <db>
//   strip-column-options
//                     copy pg_restore's schema SQL from stdin to stdout,
//                     leaving out column options a standard Postgres does not
//                     know (Render's pg_attver), and name each on stderr
//   check <db>        the checks on the restored database, and the report;
//                     exit 0 only when every check passes
//   drop <db>         drop the restored database
//   counts            the row count of every table at RESTORE_COUNTS_URL, as
//                     JSON, for a test to compare a restore with its source
//
// The check reads RESTORE_KEY, RESTORE_BYTES, RESTORE_TIMINGS (phase=ms,...)
// and RESTORE_STARTED_US for the report, RESTORE_EXPECT_COUNTS (a JSON file
// from `counts`) and RESTORE_REPORT (where to write the report as JSON).

import { once } from 'node:events';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import {
  checkRestore,
  dropRestore,
  MIGRATIONS_DIR,
  prepareRestore,
  RestoreRefusedError,
  restoreReport,
  restoreTarget,
  rowCountsAt,
  stripColumnOptions,
} from '../src/db/index.js';

type Env = Readonly<Record<string, string | undefined>>;

// Read as a stream: readFileSync(0) fails with EAGAIN when the pipe it is
// given is non-blocking, as docker leaves it.
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function timingsOf(raw: string | undefined): [string, number][] {
  const timings: [string, number][] = [];
  for (const part of (raw ?? '').split(',')) {
    const [phase, ms] = part.split('=');
    if (phase !== undefined && phase !== '' && ms !== undefined && /^\d+$/.test(ms)) {
      timings.push([phase, Number.parseInt(ms, 10)]);
    }
  }
  return timings;
}

async function main(argv: readonly string[], env: Env): Promise<number> {
  const [command, database, ...rest] = argv;
  if (rest.length > 0) throw new RestoreRefusedError('too many arguments');
  switch (command) {
    case 'target': {
      const target = restoreTarget(env);
      const fields = [target.host, target.port, target.user, target.password];
      fields.push(target.remote ? 'remote' : 'local');
      process.stdout.write(fields.map((field) => `${field}\0`).join(''));
      return 0;
    }
    case 'prepare': {
      const sql = await readStdin();
      const done = await prepareRestore(restoreTarget(env), database ?? '', sql);
      process.stdout.write(`db-restore: ${done}\n`);
      return 0;
    }
    case 'strip-column-options': {
      if (database !== undefined) throw new RestoreRefusedError('too many arguments');
      // Line by line, so a schema of any size streams through.
      const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of lines) {
        const result = stripColumnOptions(line);
        for (const option of result.leftOut) {
          process.stderr.write(
            `db-restore: left out column option ${option}, which a standard Postgres does not know\n`,
          );
        }
        if (result.line !== null && !process.stdout.write(`${result.line}\n`)) {
          await once(process.stdout, 'drain');
        }
      }
      return 0;
    }
    case 'drop': {
      await dropRestore(restoreTarget(env), database ?? '');
      return 0;
    }
    case 'check': {
      const started = Date.now();
      const expectedFile = env['RESTORE_EXPECT_COUNTS']?.trim() ?? '';
      const expected =
        expectedFile === ''
          ? undefined
          : (JSON.parse(readFileSync(expectedFile, 'utf8')) as Record<string, number>);
      const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql'));
      const checks = await checkRestore(restoreTarget(env), database ?? '', files, expected);
      // The phases before this one come from the script; this one and the
      // total are measured here, so the total covers the checks too.
      const timings = timingsOf(env['RESTORE_TIMINGS']);
      timings.push(['checks', Date.now() - started]);
      const startedUs = env['RESTORE_STARTED_US'] ?? '';
      if (/^\d+$/.test(startedUs)) {
        timings.push(['total', Date.now() - Math.trunc(Number.parseInt(startedUs, 10) / 1000)]);
      }
      const result = restoreReport({
        key: env['RESTORE_KEY'] ?? 'unknown',
        bytes: env['RESTORE_BYTES'] ?? 'unknown',
        database: database ?? '',
        timings,
        checks,
      });
      process.stdout.write(result.text);
      const reportFile = env['RESTORE_REPORT']?.trim() ?? '';
      if (reportFile !== '') {
        const json = {
          key: env['RESTORE_KEY'],
          at: new Date().toISOString(),
          pass: result.pass,
          timingsMs: Object.fromEntries(timings),
          checks,
        };
        writeFileSync(reportFile, `${JSON.stringify(json, null, 2)}\n`);
      }
      return result.pass ? 0 : 1;
    }
    case 'counts': {
      const url = env['RESTORE_COUNTS_URL']?.trim() ?? '';
      if (url === '') throw new RestoreRefusedError('RESTORE_COUNTS_URL is not set');
      process.stdout.write(`${JSON.stringify(await rowCountsAt(url), null, 2)}\n`);
      return 0;
    }
    default:
      throw new RestoreRefusedError(
        'usage: db-restore-checks.ts target | prepare <db> | strip-column-options | check <db> | drop <db> | counts',
      );
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      // A refusal says why. Anything else is named by its kind and code only:
      // a driver error can carry its connection settings.
      let message: string;
      if (error instanceof RestoreRefusedError) {
        message = `refused: ${error.message}`;
      } else {
        const code = (error as { code?: unknown }).code;
        const name = error instanceof Error ? error.name : 'error';
        message = `failed: ${name}${typeof code === 'string' ? ` ${code}` : ''}`;
      }
      process.stderr.write(`db-restore: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
