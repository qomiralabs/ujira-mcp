// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The image's entrypoint, run with a stand in for node on the PATH that
// records how it was called and what its environment held, including its
// /proc environ, which deleting a variable from process.env does not change.
// The real image runs the same script in scripts/check-image.sh.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const ENTRYPOINT = join(import.meta.dirname, '..', 'docker', 'entrypoint.sh');
const MIGRATOR = 'postgresql://ujira_migrator:not-real-5e1b@db.example.test:5432/ujira';
const BOOTSTRAP = 'postgresql://owner:not-real-5e1b@db.example.test:5432/ujira';
const APP = 'postgresql://ujira_app:not-real-5e1b@db.example.test:6432/ujira';

// One record per call: the arguments, each variable it saw, and whether its
// starting environment, the one /proc shows, carried the migrator URL.
const FAKE_NODE = `#!/bin/sh
{
  echo "args=$*"
  echo "migrator=\${UJIRA_DB_MIGRATOR_URL-unset}"
  echo "bootstrap=\${UJIRA_DB_BOOTSTRAP_URL-unset}"
  echo "marker=\${UJIRA_MIGRATIONS_RAN_BEFORE_START-unset}"
  echo "app=\${UJIRA_DB_APP_URL-unset}"
  if tr '\\000' '\\n' < /proc/$$/environ | grep -q '^UJIRA_DB_MIGRATOR_URL='; then
    echo "environ=has-migrator"
  else
    echo "environ=clean"
  fi
  echo "--"
} >> "$CALLS"
if [ "$1" = dist/server/migrate-main.js ]; then exit "\${FAKE_MIGRATE_EXIT:-0}"; fi
exit 0
`;

type Call = Readonly<Record<string, string>>;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(
  args: readonly string[],
  env: Record<string, string>,
): { status: number | null; calls: Call[] } {
  const dir = mkdtempSync(join(tmpdir(), 'ujira-entrypoint-'));
  dirs.push(dir);
  const fake = join(dir, 'node');
  writeFileSync(fake, FAKE_NODE);
  chmodSync(fake, 0o755);
  const calls = join(dir, 'calls');
  const result = spawnSync('sh', [ENTRYPOINT, ...args], {
    env: { PATH: `${dir}:/usr/bin:/bin`, CALLS: calls, ...env },
    encoding: 'utf8',
  });
  const text = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  const records = text
    .split('--\n')
    .filter((chunk) => chunk.trim() !== '')
    .map((chunk): Call =>
      Object.fromEntries(
        chunk
          .trim()
          .split('\n')
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      ),
    );
  return { status: result.status, calls: records };
}

const SERVER = ['node', 'dist/server/main.js'];

// The root path drops to the node user with setpriv, which only the image has;
// these runs take the path a host that starts the container as a user takes.
const asRoot = process.getuid?.() === 0;

describe.skipIf(asRoot || process.platform !== 'linux')('docker/entrypoint.sh', () => {
  it('migrates in a process of its own, then starts the server without either login', () => {
    const { status, calls } = run(SERVER, {
      UJIRA_DB_MIGRATOR_URL: MIGRATOR,
      UJIRA_DB_BOOTSTRAP_URL: BOOTSTRAP,
      UJIRA_DB_APP_URL: APP,
    });
    expect(status).toBe(0);
    expect(calls).toEqual([
      {
        args: 'dist/server/migrate-main.js',
        migrator: MIGRATOR,
        bootstrap: BOOTSTRAP,
        marker: 'unset',
        app: APP,
        environ: 'has-migrator',
      },
      {
        args: 'dist/server/main.js',
        migrator: 'unset',
        bootstrap: 'unset',
        marker: '1',
        app: APP,
        environ: 'clean',
      },
    ]);
  });

  it('runs the step for a bootstrap URL alone, so its refusal still stops the deploy', () => {
    const { status, calls } = run(SERVER, {
      UJIRA_DB_BOOTSTRAP_URL: BOOTSTRAP,
      FAKE_MIGRATE_EXIT: '1',
    });
    expect(status).toBe(1);
    expect(calls.map((call) => call['args'])).toEqual(['dist/server/migrate-main.js']);
  });

  it('never starts the server when the migrations fail, and exits with their code', () => {
    const { status, calls } = run(SERVER, {
      UJIRA_DB_MIGRATOR_URL: MIGRATOR,
      FAKE_MIGRATE_EXIT: '1',
    });
    expect(status).toBe(1);
    expect(calls.map((call) => call['args'])).toEqual(['dist/server/migrate-main.js']);
  });

  it('starts the server as before when no database is configured', () => {
    const { status, calls } = run(SERVER, { UJIRA_DB_MIGRATOR_URL: '' });
    expect(status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ args: 'dist/server/main.js', marker: 'unset' });
  });

  it('leaves any other command its logins, so the migration command still works', () => {
    const { status, calls } = run(['node', 'dist/db/migrate-cli.js', 'up'], {
      UJIRA_DB_MIGRATOR_URL: MIGRATOR,
    });
    expect(status).toBe(0);
    expect(calls).toEqual([
      expect.objectContaining({
        args: 'dist/db/migrate-cli.js up',
        migrator: MIGRATOR,
        marker: 'unset',
      }),
    ]);
  });
});
