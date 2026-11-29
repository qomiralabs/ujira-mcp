// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The import of the console's JSON files, as far as it goes without a
// database: reading and checking the files, the digest, the dry run, and every
// refusal that comes before anything is opened. The import itself runs on a
// database in import-file-stores.db.test.ts.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createEngine, loadSettings } from '../src/config.js';
import { readRegistryFile } from '../src/console/registry.js';
import { readTestWalletFile } from '../src/demo/wallets.js';
import {
  checkFiles,
  dryRunReport,
  fileCounts,
  storesDigest,
  type FileStores,
} from '../src/import/file-stores.js';
import { ReceiptLog } from '../src/receipts/log.js';
import { runImport } from '../src/server/import-file-stores.js';
import { consoleNetwork } from '../src/server/stores.js';
import { keypair } from './console-helpers.js';
import { MANDATE } from './fake-rpc.js';
import { writeFixture, type Fixture } from './import-fixtures.js';

const fixtures: Fixture[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const f of fixtures.splice(0)) f.remove();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function fixture(): Promise<Fixture> {
  const f = await writeFixture();
  fixtures.push(f);
  return f;
}

async function filesOf(f: Fixture): Promise<FileStores> {
  return {
    registry: readRegistryFile(join(f.dir, 'console-registry.json')),
    receipts: await new ReceiptLog(join(f.dir, 'receipts.json')).all(),
    testWallets: readTestWalletFile(join(f.dir, 'test-wallets.json')),
  };
}

const ENV = {
  UJIRA_MANDATE_ID: MANDATE,
  UJIRA_AGENT_SECRET: keypair('import-agent').secret(),
  UJIRA_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
};

function withoutKey(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'UJIRA_KEY_ENCRYPTION_KEY'));
}

async function run(argv: readonly string[], env: Record<string, string> = ENV) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runImport(argv, env, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out, err, all: [...out, ...err].join('\n') };
}

describe('reading the files', () => {
  it('counts what each table should hold, the public demo principal included', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    expect(fileCounts(files)).toEqual({
      principals: f.counts.principals,
      'console mandates': f.counts.consoleMandates,
      'public demo mandates': f.counts.publicDemoMandates,
      'recipient names': f.counts.recipientNames,
      receipts: f.counts.receipts,
      'faucet claims': f.counts.faucetClaims,
      'test wallets': f.counts.testWallets,
    });
    expect(checkFiles(files)).toEqual([]);
  });

  it('reads every file without writing to it or changing its mode', async () => {
    const f = await fixture();
    const paths = ['console-registry.json', 'receipts.json', 'test-wallets.json'].map((n) =>
      join(f.dir, n),
    );
    const before = paths.map((p) => [
      readFileSync(p, 'utf8'),
      statSync(p).mode,
      statSync(p).mtimeMs,
    ]);
    await filesOf(f);
    await run(['--data-dir', f.dir, '--dry-run']);
    expect(
      paths.map((p) => [readFileSync(p, 'utf8'), statSync(p).mode, statSync(p).mtimeMs]),
    ).toEqual(before);
  });

  it('names, in counts, every record a hand edit could have doubled or broken', async () => {
    const files = await filesOf(await fixture());
    const [m] = files.registry.mandates;
    const [r] = files.receipts;
    const [w] = files.testWallets;
    const [c] = files.registry.faucet;
    if (m === undefined || r === undefined || w === undefined || c === undefined) {
      throw new Error('the fixture is missing records');
    }
    const doubled: FileStores = {
      registry: {
        ...files.registry,
        mandates: [...files.registry.mandates, m, { ...m, id: `${m.id}x`, createdAt: 'soon' }],
        faucet: [...files.registry.faucet, c],
      },
      receipts: [...files.receipts, r],
      testWallets: [...files.testWallets, w],
    };
    expect(checkFiles(doubled)).toEqual([
      '1 mandate(s) appear twice in the registry',
      '1 faucet claim(s) appear twice',
      '1 receipt(s) appear twice for one task',
      '1 test wallet(s) appear twice',
      '1 time(s) are not timestamps',
    ]);
    expect(dryRunReport(doubled).problems).toHaveLength(5);
  });
});

describe('the digest', () => {
  it('does not depend on the order records are held in, or on how a time is written', async () => {
    const files = await filesOf(await fixture());
    const { mandates, faucet } = files.registry;
    const a = storesDigest(mandates, faucet, files.receipts);
    const b = storesDigest(
      [...mandates]
        .reverse()
        .map((m) => ({ ...m, createdAt: new Date(m.createdAt).toUTCString() })),
      [...faucet].reverse(),
      [...files.receipts].reverse(),
    );
    expect(b).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with any value: a recipient name, a claim, a receipt amount', async () => {
    const files = await filesOf(await fixture());
    const { mandates, faucet } = files.registry;
    const base = storesDigest(mandates, faucet, files.receipts);
    const renamed = mandates.map((m, i) =>
      i === 0 ? { ...m, recipients: m.recipients.map((r) => ({ ...r, label: `${r.label}!` })) } : m,
    );
    expect(storesDigest(renamed, faucet, files.receipts)).not.toBe(base);
    expect(storesDigest(mandates, faucet.slice(1), files.receipts)).not.toBe(base);
    const moved = files.receipts.map((r, i) => (i === 0 ? { ...r, amount: r.amount + 1n } : r));
    expect(storesDigest(mandates, faucet, moved)).not.toBe(base);
  });
});

describe('the command, before any database', () => {
  it('answers a wrong call with its usage', async () => {
    for (const argv of [[], ['--data-dir'], ['--data-dir', 'x', '--force'], ['x']]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
      expect(r.err[0]).toMatch(/^usage: db:import-files --data-dir/);
    }
  });

  it('dry runs the files: counts per table, nothing written, no value printed', async () => {
    const f = await fixture();
    const r = await run(['--data-dir', f.dir, '--dry-run']);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('import: no database is set');
    expect(r.out).toContain(
      'import: console-registry.json found, receipts found, test-wallets.json found',
    );
    expect(r.out.find((l) => l.startsWith('receipts '))).toMatch(/^receipts\s+5\s+-\s+0\s+0\s+0$/);
    expect(r.out.find((l) => l.startsWith('test wallets '))).toMatch(/^test wallets\s+2\s+-/);
    expect(r.out.at(-1)).toBe('import: dry run, nothing was written');
    for (const v of [...f.values, ...f.secrets]) expect(r.all).not.toContain(v);
  });

  it('refuses a hosted or remote database unless told on purpose, without its password', async () => {
    const f = await fixture();
    const hosted = {
      ...ENV,
      UJIRA_DB_MIGRATOR_URL:
        'postgresql://owner:hunter2@dpg-abc123.oregon-postgres.render.com/ujira',
    };
    const refused = await run(['--data-dir', f.dir, '--dry-run'], hosted);
    expect(refused.code).toBe(1);
    expect(refused.err).toEqual([
      'import: UJIRA_DB_MIGRATOR_URL names a hosted database (Render, Railway or Supabase); pass --allow-remote-database to import into it on purpose',
    ]);
    const remote = await run(['--data-dir', f.dir, '--dry-run'], {
      ...ENV,
      UJIRA_DB_APP_URL: 'postgresql://app:pw@db.example.com/ujira',
    });
    expect(remote.err[0]).toMatch(/names a host that is not this machine/);
    const allowed = await run(
      ['--data-dir', f.dir, '--dry-run', '--allow-remote-database'],
      hosted,
    );
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain(
      'import: target database ujira on a remote host, allowed by --allow-remote-database',
    );
    expect([...refused.out, ...refused.err, ...allowed.out].join('\n')).not.toContain('hunter2');
  });

  it('refuses once the database is already the store, since the files are then stale', async () => {
    const f = await fixture();
    const r = await run(['--data-dir', f.dir, '--dry-run'], { ...ENV, UJIRA_STORE: 'postgres' });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/UJIRA_STORE is postgres/);
  });

  it('refuses test wallets without the key encryption key, and can leave them out', async () => {
    const f = await fixture();
    const noKey = withoutKey(ENV);
    const refused = await run(['--data-dir', f.dir, '--dry-run'], noKey);
    expect(refused.code).toBe(1);
    expect(refused.err[0]).toMatch(/UJIRA_KEY_ENCRYPTION_KEY/);
    const without = await run(['--data-dir', f.dir, '--dry-run', '--without-test-wallets'], noKey);
    expect(without.code).toBe(0);
    expect(without.out).toContain(
      'import: console-registry.json found, receipts found, test-wallets.json left out',
    );
    expect(without.out.find((l) => l.startsWith('test wallets '))).toMatch(/^test wallets\s+0\s/);
  });

  it('refuses a missing or empty data directory', async () => {
    const missing = await run(['--data-dir', join(tmpdir(), 'ujira-no-such-dir-75'), '--dry-run']);
    expect(missing.err).toEqual([
      'import: the data directory does not exist or is not a directory',
    ]);
    const empty = mkdtempSync(join(tmpdir(), 'ujira-import-empty-'));
    dirs.push(empty);
    const none = await run(['--data-dir', empty, '--dry-run']);
    expect(none.err).toEqual([
      'import: none of the files is in the data directory; is it the right one?',
    ]);
  });

  it('refuses a broken file with its own words, never a line of the file', async () => {
    const f = await fixture();
    const path = join(f.dir, 'test-wallets.json');
    const secretLine = readFileSync(path, 'utf8').slice(0, 60);
    writeFileSync(path, `${secretLine} not json`);
    const r = await run(['--data-dir', f.dir, '--dry-run']);
    expect(r.code).toBe(1);
    expect(r.err).toEqual(['import: the test wallet file is not valid JSON']);
    for (const s of f.secrets) expect(r.all).not.toContain(s.slice(0, 12));
    writeFileSync(join(f.dir, 'receipts.json'), '{"receipts": [{"task_id": "leak-me"}]}');
    const bad = await run(['--data-dir', f.dir, '--dry-run', '--without-test-wallets']);
    expect(bad.err).toEqual(['import: the receipt log is not in the expected format']);
  });

  it('writes the console tenants on the network the engine adapter answers to', () => {
    const settings = loadSettings({
      ...ENV,
      UJIRA_RECEIPTS_FILE: join(tmpdir(), 'ujira-import-unused.json'),
    });
    expect(consoleNetwork(settings)).toBe(createEngine(settings).adapter.network);
  });
});
