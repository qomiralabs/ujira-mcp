// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every repository method must have a cross-tenant case: one that runs it as
// one tenant against another tenant's ids and shows it finds nothing,
// returns an empty page or is refused. This compares the methods with the
// cases, so a method added without a case fails the matrix rather than
// going untested.

// Each repository by name. An object type, so a repository typed by an
// interface, such as a job queue, fits as well as an object literal.
export type Repositories = Readonly<Record<string, object>>;

export function methodNames(repositories: Repositories): string[] {
  return Object.entries(repositories)
    .flatMap(([repository, methods]) =>
      Object.entries(methods as Readonly<Record<string, unknown>>)
        .filter(([, value]) => typeof value === 'function')
        .map(([method]) => `${repository}.${method}`),
    )
    .sort();
}

export function caseProblems(repositories: Repositories, cases: readonly string[]): string[] {
  const methods = methodNames(repositories);
  const known = new Set(cases);
  const listed = new Set(methods);
  return [
    ...methods.filter((name) => !known.has(name)).map((name) => `${name} has no cross-tenant case`),
    ...cases
      .filter((name) => !listed.has(name))
      .map((name) => `${name} is not a repository method`),
  ];
}

// What a module exports, by name, as an import of it reads.
export type ModuleExports = Readonly<Record<string, unknown>>;

export interface Registry {
  // Each cross-tenant matrix and the repositories it covers.
  readonly suites: Readonly<Record<string, Repositories>>;
  // module#export of each repository that runs under no tenant, with why.
  readonly outside: Readonly<Record<string, string>>;
  // module#export of each export that is no repository, with why.
  readonly notRepositories: Readonly<Record<string, string>>;
}

function isRepository(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).some((member) => typeof member === 'function')
  );
}

// Compares the exports of the repository modules, keyed by module name, with
// the registry. A plain object with a function on it is a repository and
// must sit in exactly one matrix or be listed as outside tenancy; a function
// or a class must be listed as no repository. Data with no functions on it,
// such as constants and the lists of repositories a module hands its matrix,
// needs no entry. Entries that name nothing, and repositories a matrix lists
// that no module exports, are reported too, so the registry cannot drift.
export function registryProblems(
  modules: Readonly<Record<string, ModuleExports>>,
  registry: Registry,
): string[] {
  const problems: string[] = [];
  const suitesOf = new Map<unknown, string[]>();
  for (const [suite, repositories] of Object.entries(registry.suites)) {
    for (const repository of Object.values(repositories)) {
      suitesOf.set(repository, [...(suitesOf.get(repository) ?? []), suite]);
    }
  }
  const exported = new Set<unknown>();
  const keys = new Set<string>();
  for (const [module, exports] of Object.entries(modules)) {
    for (const [name, value] of Object.entries(exports)) {
      const key = `${module}#${name}`;
      keys.add(key);
      exported.add(value);
      const listedOutside = key in registry.outside;
      const listedNot = key in registry.notRepositories;
      if (typeof value === 'function') {
        if (!listedNot && !listedOutside) {
          problems.push(`${key} is a function no list names; list it as no repository`);
        }
        continue;
      }
      if (!isRepository(value)) continue;
      const suites = suitesOf.get(value) ?? [];
      if (suites.length === 0 && !listedOutside && !listedNot) {
        problems.push(`${key} is a repository in no cross-tenant matrix`);
      }
      if (suites.length > 1) {
        problems.push(`${key} is in more than one matrix: ${suites.join(', ')}`);
      }
      if (suites.length > 0 && (listedOutside || listedNot)) {
        problems.push(`${key} is in a matrix and listed outside tenancy as well`);
      }
    }
  }
  for (const key of [...Object.keys(registry.outside), ...Object.keys(registry.notRepositories)]) {
    if (!keys.has(key)) problems.push(`${key} is listed but not exported`);
  }
  for (const [suite, repositories] of Object.entries(registry.suites)) {
    for (const [name, repository] of Object.entries(repositories)) {
      if (!exported.has(repository)) {
        problems.push(`${suite}.${name} is not exported from any repository module`);
      }
    }
  }
  return problems.sort();
}
