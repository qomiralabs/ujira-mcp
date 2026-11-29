// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The example page at /embed/v1/example.html: a plain page a platform copies
// to put the onboarding widget on its own site. It ships with the widget's
// build, so it always matches the widget beside it.
//
// It is a document, unlike the script, so it gets a policy of its own: its
// one inline script and style by their hashes, the widget from this origin or
// ujira.co, and the widget's calls back to the same. The hashes are taken
// from the file as served, so an edit to the page cannot leave it blocked.

import { createHash } from 'node:crypto';

export const EXAMPLE_NAME = 'example.html';

/** Where the copied page loads the widget from, and so where the widget calls. */
const WIDGET_ORIGIN = 'https://ujira.co';

function sha256(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

/** The hashes of every inline block of one kind: scripts without a src, or styles. */
export function inlineHashes(html: string, tag: 'script' | 'style'): string[] {
  const blocks = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  return [...html.matchAll(blocks)]
    .filter((match) => !/\bsrc\s*=/i.test(match[1] ?? ''))
    .map((match) => sha256(match[2] ?? ''));
}

export function exampleCsp(html: string): string {
  const scripts = inlineHashes(html, 'script');
  const styles = inlineHashes(html, 'style');
  return [
    "default-src 'none'",
    ["script-src 'self'", WIDGET_ORIGIN, ...scripts].join(' '),
    styles.length === 0 ? "style-src 'none'" : `style-src ${styles.join(' ')}`,
    `connect-src 'self' ${WIDGET_ORIGIN}`,
    "img-src 'self' data:",
    `font-src 'self' ${WIDGET_ORIGIN}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function exampleHeaders(html: string): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': exampleCsp(html),
    // A token in the fragment is never sent, but nor is the page's address.
    'referrer-policy': 'no-referrer',
  };
}
