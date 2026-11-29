// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the global setup throws when the harness cannot start, such as a
// migration that fails or no docker daemon. The runner prints a global setup
// error through vite's stack trace hook, and in vite 8.3 that hook throws
// while it maps the frames: the run printed only "code.charCodeAt is not a
// function" and the reason was lost. The error made here carries the reason
// in its message, and a stack that is already a plain string, so printing it
// maps nothing.
//
// Only text about the failure is copied: the message, the fields Postgres
// sets on an error, and the migration runner's last lines. Never the error
// itself, as a cause or otherwise, since the runner would walk it, and pg
// keeps connection settings on what it throws. A password in a postgres URL
// in any of that text is replaced.

// What Postgres sets on an error, besides the message.
const SERVER_FIELDS = [
  'code',
  'detail',
  'hint',
  'position',
  'where',
  'schema',
  'table',
  'column',
  'constraint',
] as const;

const URL_PASSWORD = /(postgres(?:ql)?:\/\/[^/@\s:]+):[^/@\s]+@/g;

function withoutPasswords(text: string): string {
  return text.replace(URL_PASSWORD, '$1:[withheld]@');
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  return `a ${cause === null ? 'null' : typeof cause} was thrown`;
}

export function harnessStartupError(cause: unknown, migrationLog: readonly string[] = []): Error {
  const lines = [`the database test harness could not start: ${messageOf(cause)}`];
  if (typeof cause === 'object' && cause !== null) {
    const fields = cause as Readonly<Record<string, unknown>>;
    for (const field of SERVER_FIELDS) {
      const value = fields[field];
      if (typeof value === 'string' && value !== '') lines.push(`  ${field}: ${value}`);
    }
  }
  if (migrationLog.length > 0) {
    lines.push("the migration runner's last lines:");
    for (const entry of migrationLog) lines.push(`  ${entry.trimEnd()}`);
  }
  const message = withoutPasswords(lines.join('\n'));
  const error = new Error(message);
  // A plain value, set before anything reads it, so the stack trace hook
  // never runs for this error.
  Object.defineProperty(error, 'stack', {
    value: `Error: ${message}`,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return error;
}
