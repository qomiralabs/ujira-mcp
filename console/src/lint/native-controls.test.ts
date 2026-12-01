// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Proves the lint rule that keeps the browser's own select, date inputs,
// datalist, dialog element and alert, confirm and prompt out of the
// dashboard. The console's own config decides which rules apply at a path;
// the fixture, which breaks the rule once per line, is linted with them.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = readFileSync(join(root, 'src/lint/native-controls.fixture.tsx'), 'utf8');
const RULES = ['no-restricted-syntax', 'no-restricted-globals', 'no-restricted-properties'];

async function rulesAt(path: string): Promise<Linter.RulesRecord> {
  const config = (await new ESLint({ cwd: root }).calculateConfigForFile(join(root, path))) as {
    rules?: Linter.RulesRecord;
  };
  const rules: Linter.RulesRecord = {};
  for (const name of RULES) {
    const setting = config.rules?.[name];
    if (setting !== undefined) rules[name] = setting;
  }
  return rules;
}

async function errorsAt(path: string): Promise<string[]> {
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: {
      files: ['**/*.tsx'],
      languageOptions: {
        parser: tseslint.parser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
      rules: await rulesAt(path),
    },
  });
  const [result] = await eslint.lintText(fixture, { filePath: join(root, path) });
  return (result?.messages ?? []).map((m) => `${String(m.line)}:${m.ruleId ?? m.message}`);
}

const SYNTAX = 'no-restricted-syntax';

describe('the native control lint rule', () => {
  it('refuses every native control and popup dialog in console source', async () => {
    expect(await errorsAt('src/screens/fixture.tsx')).toEqual([
      '8:no-restricted-properties',
      '9:no-restricted-globals',
      '10:no-restricted-globals',
      `11:${SYNTAX}`,
      `12:${SYNTAX}`,
      `14:${SYNTAX}`,
      `15:${SYNTAX}`,
      `18:${SYNTAX}`,
      `21:${SYNTAX}`,
      `22:${SYNTAX}`,
      `23:${SYNTAX}`,
      `24:${SYNTAX}`,
      `25:${SYNTAX}`,
      `26:${SYNTAX}`,
      `27:${SYNTAX}`,
      `28:${SYNTAX}`,
    ]);
  });

  it('lets a test name a native control in a query string, and nothing else', async () => {
    const errors = await errorsAt('src/screens/fixture.test.tsx');
    expect(errors).not.toContain(`15:${SYNTAX}`);
    expect(errors).toContain(`18:${SYNTAX}`);
    expect(errors).toContain('9:no-restricted-globals');
  });

  it('applies to the shared controls too, so none of them falls back on a native one', async () => {
    expect(await rulesAt('src/components/controls/Select.tsx')).toEqual(
      await rulesAt('src/screens/fixture.tsx'),
    );
  });
});
