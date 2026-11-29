// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { afterEach, describe, expect, it } from 'vitest';

import { harnessStartupError } from './startup-error.js';

// Built at run time, so the value under test is not a literal in the source
// a failure's code frame could show.
const PROBE = ['leak', 'probe', String(process.pid)].join('-');

function serverError(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

// Whatever hook the runner installed, put back after each test.
const originalHook: unknown = Reflect.get(Error, 'prepareStackTrace');

afterEach(() => {
  Reflect.set(Error, 'prepareStackTrace', originalHook);
});

describe('the error the global setup throws when the harness cannot start', () => {
  it('carries the reason and the fields Postgres set', () => {
    const cause = serverError('column "no_such_column" does not exist', {
      code: '42703',
      position: '61',
      hint: '',
      severity: 'ERROR',
    });
    const error = harnessStartupError(cause);
    expect(error.message).toBe(
      'the database test harness could not start: column "no_such_column" does not exist\n' +
        '  code: 42703\n' +
        '  position: 61',
    );
  });

  it("ends with the migration runner's last lines", () => {
    const error = harnessStartupError(new Error('syntax error'), [
      '### MIGRATION 1800000000099_broken (UP) ###',
      'Error executing:\n',
    ]);
    expect(error.message.split('\n')).toEqual([
      'the database test harness could not start: syntax error',
      "the migration runner's last lines:",
      '  ### MIGRATION 1800000000099_broken (UP) ###',
      '  Error executing:',
    ]);
  });

  it('has a stack the stack trace hook never has to map', () => {
    Error.prepareStackTrace = () => {
      throw new TypeError('code.charCodeAt is not a function');
    };
    const cause = new Error('connect ECONNREFUSED');
    Object.defineProperty(cause, 'stack', {
      get() {
        throw new TypeError('code.charCodeAt is not a function');
      },
    });
    const error = harnessStartupError(cause);
    expect(error.stack).toBe(`Error: ${error.message}`);
  });

  it('keeps nothing of what was thrown but text', () => {
    const cause = serverError('password authentication failed', {
      client: { password: PROBE },
      code: '28P01',
    });
    const error = harnessStartupError(cause);
    expect(error.cause).toBeUndefined();
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'stack']);
    expect(JSON.stringify(Object.getOwnPropertyDescriptors(error))).not.toContain(PROBE);
  });

  it('withholds a password in a postgres URL wherever the text came from', () => {
    const url = `postgresql://ujira_app:${PROBE}@127.0.0.1:5432/app`;
    const short = `postgres://ujira_worker:${PROBE}@db/app`;
    const error = harnessStartupError(serverError(`cannot reach ${url}`, { detail: short }), [
      `connecting to ${url}`,
    ]);
    expect(error.message).not.toContain(PROBE);
    expect(error.stack).not.toContain(PROBE);
    expect(error.message).toContain('postgresql://ujira_app:[withheld]@127.0.0.1:5432/app');
    expect(error.message).toContain('postgres://ujira_worker:[withheld]@db/app');
  });

  it('says what was thrown when it was not an error', () => {
    expect(harnessStartupError('no docker').message).toBe(
      'the database test harness could not start: no docker',
    );
    expect(harnessStartupError(null).message).toBe(
      'the database test harness could not start: a null was thrown',
    );
    expect(harnessStartupError(42).message).toBe(
      'the database test harness could not start: a number was thrown',
    );
  });
});
