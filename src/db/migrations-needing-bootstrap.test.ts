// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// scripts/migrations-needing-bootstrap.sh reads the bootstrap marker in shell,
// before a deploy, and the runner reads it in src/db/migrate.ts during one. If
// the two ever disagree, the script passes a release whose start step then
// refuses it. So the script is run over every committed migration and must
// list exactly the files the runner would only run under the bootstrap login.

import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { migrationLogin, parseMigration } from './migrate.js';

const ROOT = join(import.meta.dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'migrations-needing-bootstrap.sh');
// Git's empty tree: every file at the other commit counts as added.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

describe('scripts/migrations-needing-bootstrap.sh', () => {
  it('lists exactly the committed migrations the runner runs under the bootstrap login', () => {
    const head = git('rev-parse', 'HEAD').trim();
    const files = git('ls-tree', '--name-only', head, 'db/migrations/')
      .split('\n')
      .filter((path) => path.endsWith('.sql'));
    const bootstrap = files.filter((path) => {
      const name = path.slice('db/migrations/'.length);
      return migrationLogin(parseMigration(name, git('show', `${head}:${path}`))) === 'bootstrap';
    });
    // Both logins have files, or the comparison below proves nothing.
    expect(bootstrap.length).toBeGreaterThan(0);
    expect(bootstrap.length).toBeLessThan(files.length);

    const run = spawnSync(SCRIPT, [EMPTY_TREE, head], { cwd: ROOT, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(1);
    const listed = run.stdout
      .split('\n')
      .filter((line) => line.startsWith('  db/migrations/'))
      .map((line) => line.trim());
    expect(listed).toEqual(bootstrap);
    expect(run.stdout).toContain(`${String(bootstrap.length)} migrations added`);
  });

  it('passes a release that adds no migration', () => {
    const run = spawnSync(SCRIPT, ['HEAD', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('no migration added');
  });
});
