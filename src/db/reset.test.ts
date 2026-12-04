// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// `npm run db:reset` and `npm run db:seed`, run in process against a real
// server: the reset drops whatever the database held, migrates it from empty
// and seeds it, the seed after it finds everything already there, and a
// target that is not a development database is refused before any
// connection.

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { isAccountAddress } from '../chain/stellar/addresses.js';
import type { CliEnvironment, CliOutput } from './migrate-cli.js';
import { recreateDatabase, ResetRefusedError, runDevelopmentReset } from './reset.js';
import type { AccountParser } from './repositories/values.js';
import { testRecipientLabels } from './testing/databases.js';
import { createTestDatabase, roleUrl, type TestDatabase } from './testing/harness.js';

// The seed writes recipients, whose labels are sealed.
const testKeys = () => ({ recipientLabels: testRecipientLabels });

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const stellarAccounts: AccountParser = {
  parseAccount: (raw) => {
    const value = raw.trim();
    if (!isAccountAddress(value)) throw new Error('not an account address');
    return value;
  },
};

interface Captured extends CliOutput {
  readonly lines: string[];
  readonly errors: string[];
}

function capture(): Captured {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    out: (line) => {
      lines.push(line);
    },
    err: (line) => {
      errors.push(line);
    },
  };
}

let database: TestDatabase;
let env: CliEnvironment;

async function countOf(sql: string): Promise<number> {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    const result = await client.query<{ count: string }>(sql);
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  // A clone of the migrated template, with rows in it that a reset must
  // remove.
  database = await createTestDatabase(adminUrl, import.meta.url);
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    await client.query(
      `select * from ujira.create_principal('Left over', 'Old project', 'G${'A'.repeat(55)}')`,
    );
  } finally {
    await client.end();
  }
  env = {
    UJIRA_DB_TLS: 'off',
    UJIRA_DB_MIGRATOR_URL: database.url,
    UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
    UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
    UJIRA_DB_POOL_SIZE: '2',
  };
  // The container answers on a loopback name; if a runner ever maps it
  // elsewhere, these tests say so rather than pass by opting in.
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(new URL(database.url).hostname);
});

afterAll(async () => {
  await database.drop();
});

describe('db:reset', () => {
  it('drops the database, migrates it from empty and seeds it', async () => {
    const output = capture();
    expect(await runDevelopmentReset(['reset'], env, output, stellarAccounts, testKeys)).toBe(0);
    expect(output.errors).toEqual([]);
    expect(output.lines[0]).toBe(`db:reset: dropped and created ${database.name}`);
    expect(output.lines).toContain(
      'db:reset: wrote 3 project(s), found 0 already seeded; the seed holds 2 principals, 3 projects, 4 mandates, 8 recipients and 21 payouts',
    );
    expect(output.lines.some((line) => line.includes('the job queue'))).toBe(true);
    expect(await countOf(`select count(*) from ujira.principals where name = 'Left over'`)).toBe(0);
    expect(await countOf('select count(*) from ujira.principals')).toBe(2);
    expect(await countOf('select count(*) from ujira.payouts')).toBe(21);
  });

  it('starts over when run again', async () => {
    const output = capture();
    expect(await runDevelopmentReset(['reset'], env, output, stellarAccounts, testKeys)).toBe(0);
    expect(await countOf('select count(*) from ujira.principals')).toBe(2);
    expect(await countOf('select count(*) from ujira.payouts')).toBe(21);
  });

  it('prints no URL or password', async () => {
    const output = capture();
    await runDevelopmentReset(['reset'], env, output, stellarAccounts, testKeys);
    for (const line of [...output.lines, ...output.errors]) {
      expect(line).not.toMatch(/postgres(ql)?:\/\//);
      expect(line).not.toContain(new URL(database.url).password);
    }
  });
});

describe('db:seed', () => {
  it('finds every project already seeded and writes nothing', async () => {
    const output = capture();
    expect(await runDevelopmentReset(['seed'], env, output, stellarAccounts, testKeys)).toBe(0);
    expect(output.lines).toEqual([
      'db:seed: wrote 0 project(s), found 3 already seeded; the seed holds 2 principals, 3 projects, 4 mandates, 8 recipients and 21 payouts',
    ]);
    expect(await countOf('select count(*) from ujira.principals')).toBe(2);
  });

  it('reports a seed that fails, with the message only', async () => {
    const output = capture();
    const refusing: AccountParser = {
      parseAccount: () => {
        throw new Error('refused by the parser');
      },
    };
    const fresh = await createTestDatabase(adminUrl, `${import.meta.url}#refusing`);
    try {
      const code = await runDevelopmentReset(
        ['seed'],
        {
          ...env,
          UJIRA_DB_MIGRATOR_URL: fresh.url,
          UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', fresh.name),
          UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', fresh.name),
        },
        output,
        refusing,
        testKeys,
      );
      expect(code).toBe(1);
      expect(output.errors).toEqual(['db:seed: refused by the parser']);
    } finally {
      await fresh.drop();
    }
  });
});

describe('refusals', () => {
  it('refuses a hosted database before connecting', async () => {
    const output = capture();
    const hosted = {
      ...env,
      UJIRA_DB_MIGRATOR_URL:
        'postgresql://ujira_migrator:not-a-password@dpg-example-a.virginia-postgres.render.com:5432/ujira',
    };
    expect(await runDevelopmentReset(['reset'], hosted, output, stellarAccounts, testKeys)).toBe(1);
    expect(output.errors).toEqual([
      'db:reset: refused: UJIRA_DB_MIGRATOR_URL names a hosted database (Render, Railway or Supabase), which is never reset',
    ]);
  });

  it('refuses a seed aimed at another database than the migrator', async () => {
    const output = capture();
    const split = { ...env, UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', 'ujira_other') };
    expect(await runDevelopmentReset(['seed'], split, output, stellarAccounts, testKeys)).toBe(1);
    expect(output.errors).toEqual([
      'db:seed: refused: UJIRA_DB_APP_URL names another database than UJIRA_DB_MIGRATOR_URL',
    ]);
  });

  it('refuses a pooler port for the reset', async () => {
    const output = capture();
    const url = new URL(database.url);
    url.port = '6432';
    const pooled = {
      UJIRA_DB_TLS: 'off',
      UJIRA_DB_MIGRATOR_URL: url.toString(),
    };
    expect(await runDevelopmentReset(['reset'], pooled, output, stellarAccounts, testKeys)).toBe(1);
    expect(output.errors[0]).toMatch(/^db:reset: refused: UJIRA_DB_MIGRATOR_URL must not use/);
  });

  it('prints the usage for anything else', async () => {
    for (const argv of [[], ['drop'], ['reset', 'now']]) {
      const output = capture();
      expect(await runDevelopmentReset(argv, env, output, stellarAccounts, testKeys)).toBe(1);
      expect(output.errors).toEqual(['db:reset: usage: npm run db:reset, or npm run db:seed']);
    }
  });

  it('never drops a server database, whoever calls it', async () => {
    await expect(
      recreateDatabase(
        adminUrl,
        { host: 'localhost', port: '5432', database: 'postgres' },
        undefined,
      ),
    ).rejects.toBeInstanceOf(ResetRefusedError);
  });
});
