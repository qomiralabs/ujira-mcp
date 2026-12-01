// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import { nativeControlRules } from '../eslint/native-controls.js';

export default defineConfig(
  // A *.fixture.ts file breaks a rule on purpose; the lint test lints it
  // explicitly to prove the rule fires.
  {
    ignores: [
      'dist/',
      'coverage/',
      'node_modules/',
      'playwright-report/',
      'test-results/',
      '**/*.fixture.ts',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  // The widget draws its own controls in the integrator's theme, never the
  // browser's select, date picker or dialogs.
  {
    files: ['src/**/*.ts'],
    rules: nativeControlRules(),
  },
  {
    files: ['src/**/*.test.ts'],
    rules: nativeControlRules({ test: true }),
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { globals: globals.node },
  },
);
