// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import { nativeControlRules } from '../eslint/native-controls.js';

// A *.fixture.tsx file breaks a rule on purpose; the lint tests lint it
// explicitly to prove the rule fires.
export default defineConfig(
  {
    ignores: [
      'dist/',
      'coverage/',
      'node_modules/',
      'e2e/results/',
      'e2e/screenshots/',
      '**/*.fixture.tsx',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  // Every dropdown, date picker and dialog is the branded one in
  // src/components/controls, never the browser's own.
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: nativeControlRules(),
  },
  {
    files: ['src/**/*.test.{ts,tsx}', 'src/test/**'],
    rules: nativeControlRules({ test: true }),
  },
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { globals: globals.node },
  },
);
