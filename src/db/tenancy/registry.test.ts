// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every module in src/db/repositories, imported as it is on disk, against the
// registry: a repository added anywhere in the folder fails here until it is
// in a cross-tenant matrix or listed outside tenancy with a reason. Each
// matrix the registry names must exist and take its list from the registry,
// so registering a repository is what makes its matrix ask for its cases.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { type ModuleExports, registryProblems } from '../testing/cross-tenant.js';
import { CROSS_TENANT_SUITES, NOT_REPOSITORIES, OUTSIDE_TENANCY } from './registry.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPOSITORIES_DIR = fileURLToPath(new URL('../repositories', import.meta.url));

function repositoryModules(): string[] {
  return readdirSync(REPOSITORIES_DIR)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.d.ts'))
    .map((file) => file.replace(/\.ts$/, ''))
    .sort();
}

async function importAll(): Promise<Record<string, ModuleExports>> {
  const modules: Record<string, ModuleExports> = {};
  for (const name of repositoryModules()) {
    const loaded = (await import(
      pathToFileURL(join(REPOSITORIES_DIR, `${name}.ts`)).href
    )) as ModuleExports;
    modules[name] = loaded;
  }
  return modules;
}

describe('the repository registry', () => {
  it('finds the repository modules on disk', () => {
    // A sanity floor, so a wrong folder cannot make the check below pass on
    // nothing.
    expect(repositoryModules()).toEqual(expect.arrayContaining(['payouts', 'tenancy', 'audit']));
  });

  it('accounts for every export of every repository module', async () => {
    expect(
      registryProblems(await importAll(), {
        suites: CROSS_TENANT_SUITES,
        outside: OUTSIDE_TENANCY,
        notRepositories: NOT_REPOSITORIES,
      }),
    ).toEqual([]);
  });

  it('gives every repository outside tenancy, and every other export, a reason', () => {
    for (const reason of [...Object.values(OUTSIDE_TENANCY), ...Object.values(NOT_REPOSITORIES)]) {
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it.each(Object.keys(CROSS_TENANT_SUITES))(
    'runs the %s matrix from its own file, with its list from the registry',
    (suite) => {
      const source = readFileSync(join(HERE, `${suite}.test.ts`), 'utf8');
      expect(source).toContain(`CROSS_TENANT_SUITES.${suite}`);
      expect(source).toMatch(/caseProblems\(\s*REPOSITORIES,/);
    },
  );
});
