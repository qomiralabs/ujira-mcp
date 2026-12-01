// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The site draws every dropdown, date picker and dialog in the brand, as the
// dashboard and the widget do; their lint configs refuse the browser's own
// versions, and this check does the same for the site's static pages. A
// fixture that breaks it once per line proves each part fires.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The wallet library bundle, kept as published. Its only popup is an alert
// for a web+stellar link of a kind it does not know, and the site has no
// web+stellar links.
const VENDORED = new Set(['site/assets/wallets.js']);

const MARKUP: readonly RegExp[] = [
  /<(select|datalist|dialog)[\s>]/i,
  /<input\b[^>]*\btype\s*=\s*["']?(date|time|datetime-local|month|week)\b/i,
  /<input\b[^>]*\slist\s*=/i,
];

const SCRIPT: readonly RegExp[] = [
  /(^|[^\w.$])(alert|confirm|prompt)\s*\(/,
  /\b(window|globalThis|self)\s*\.\s*(alert|confirm|prompt)\b/,
  /\.(showModal|showPicker)\s*\(/,
  /createElement\(\s*["'](select|datalist|dialog)["']/i,
  /\.type\s*=\s*["'](date|time|datetime-local|month|week)["']/i,
];

/** The 1-based lines of `text` that hold a native control or popup dialog. */
function nativeControlLines(text: string, kind: 'html' | 'js'): number[] {
  const lines = text.split('\n');
  let inScript = kind === 'js';
  const found: number[] = [];
  lines.forEach((line, i) => {
    if (kind === 'html' && /<script\b/i.test(line)) inScript = true;
    const markup = MARKUP.some((re) => re.test(line));
    const script = inScript && SCRIPT.some((re) => re.test(line));
    if (markup || script) found.push(i + 1);
    if (kind === 'html' && /<\/script>/i.test(line)) inScript = false;
  });
  return found;
}

function siteFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return siteFiles(path);
    return /\.(html|js)$/.test(e.name) ? [path] : [];
  });
}

describe('the native control check for the site', () => {
  it('finds every native control and popup dialog in the fixture', () => {
    const fixture = readFileSync(join(root, 'test/fixtures/lint/native-controls.html'), 'utf8');
    expect(nativeControlLines(fixture, 'html')).toEqual([5, 6, 7, 8, 9, 10, 13, 14, 15, 16, 17]);
  });

  it('finds none in the site', () => {
    const files = siteFiles(join(root, 'site'))
      .map((f) => relative(root, f).split('\\').join('/'))
      .filter((f) => !VENDORED.has(f));
    expect(files).toContain('site/index.html');
    const found = files.flatMap((f) => {
      const text = readFileSync(join(root, f), 'utf8');
      return nativeControlLines(text, f.endsWith('.js') ? 'js' : 'html').map((n) => `${f}:${n}`);
    });
    expect(found).toEqual([]);
  });
});
