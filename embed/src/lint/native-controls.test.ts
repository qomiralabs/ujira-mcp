// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Proves the lint rule that keeps the browser's own select, date inputs,
// datalist, dialog element and alert, confirm and prompt out of the widget,
// in Lit templates as well as in script. The widget's own config decides
// which rules apply; the fixture, which breaks the rule once per line, is
// linted with them.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = readFileSync(join(root, 'src/lint/native-controls.fixture.ts'), 'utf8');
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
      files: ['**/*.ts'],
      languageOptions: { parser: tseslint.parser },
      rules: await rulesAt(path),
    },
  });
  const [result] = await eslint.lintText(fixture, { filePath: join(root, path) });
  return (result?.messages ?? []).map((m) => `${String(m.line)}:${m.ruleId ?? m.message}`);
}

const SYNTAX = 'no-restricted-syntax';

describe('the native control lint rule', () => {
  it('refuses every native control and popup dialog in the widget', async () => {
    expect(await errorsAt('src/views/fixture.ts')).toEqual([
      '10:no-restricted-properties',
      '11:no-restricted-globals',
      '12:no-restricted-globals',
      `13:${SYNTAX}`,
      `14:${SYNTAX}`,
      `16:${SYNTAX}`,
      `17:${SYNTAX}`,
      `18:${SYNTAX}`,
      `19:${SYNTAX}`,
    ]);
  });

  it('lets a test name a native control in a template, and nothing else', async () => {
    const errors = await errorsAt('src/views/fixture.test.ts');
    expect(errors).not.toContain(`17:${SYNTAX}`);
    expect(errors).toContain(`13:${SYNTAX}`);
    expect(errors).toContain('10:no-restricted-properties');
  });
});
