// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exampleCsp, exampleHeaders, inlineHashes } from './embed-example.js';

function hash(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

const PAGE = readFileSync(
  join(import.meta.dirname, '..', '..', 'embed', 'public', 'example.html'),
  'utf8',
);

describe('the example page policy', () => {
  it('hashes inline scripts and styles, and skips a script loaded by src', () => {
    const html =
      '<style>a{}</style><script type="module" src="/x.js"></script><script>go()</script>';
    expect(inlineHashes(html, 'script')).toEqual([hash('go()')]);
    expect(inlineHashes(html, 'style')).toEqual([hash('a{}')]);
    expect(inlineHashes('<p>none</p>', 'script')).toEqual([]);
  });

  it('allows the widget from this origin or ujira.co, and nothing unsafe', () => {
    const csp = exampleCsp('<style>a{}</style><script>go()</script>');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src 'self' https://ujira.co ${hash('go()')}`);
    expect(csp).toContain(`style-src ${hash('a{}')}`);
    expect(csp).toContain("connect-src 'self' https://ujira.co");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe');
    expect(exampleCsp('<p></p>')).toContain("style-src 'none'");
  });

  it('covers the real page: one inline script and one style, both allowed', () => {
    const headers = exampleHeaders(PAGE);
    expect(inlineHashes(PAGE, 'script')).toHaveLength(1);
    expect(inlineHashes(PAGE, 'style')).toHaveLength(1);
    for (const allowed of [...inlineHashes(PAGE, 'script'), ...inlineHashes(PAGE, 'style')]) {
      expect(headers['content-security-policy']).toContain(allowed);
    }
    expect(headers['content-type']).toBe('text/html; charset=utf-8');
    expect(headers['referrer-policy']).toBe('no-referrer');
  });

  it('is a page a platform can copy: the widget from ujira.co and no key in sight', () => {
    expect(PAGE).toContain('<script type="module" src="https://ujira.co/embed/v1/ujira-embed.js">');
    expect(PAGE).toContain('<ujira-onboarding');
    expect(PAGE).toContain('ujira-onboarding-complete');
    expect(PAGE).not.toMatch(/ujk_(?:live|test)_[a-z2-7]{8,}/);
    expect(PAGE).not.toMatch(/ujes_(?:live|test)_[a-z2-7]{8,}/);
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    expect(PAGE).not.toMatch(dashes);
  });
});
