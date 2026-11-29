// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The import of the console's JSON files, as far as it goes without a
// database: reading and checking the files, the check of each mandate's owner
// against a fake chain, the digest, the dry run, and every refusal that comes
// before anything is opened. The import itself runs on a database in
// import-file-stores.db.test.ts.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ChainError } from '../src/chain/adapter.js';
import { createEngine, loadSettings } from '../src/config.js';
import { readRegistryFile } from '../src/console/registry.js';
import { readTestWalletFile } from '../src/demo/wallets.js';
import { EngineError } from '../src/errors.js';
import {
  checkFiles,
  checkOwners,
  dryRunReport,
  fileCounts,
  NO_SKIPS,
  publicDemoMandates,
  skipLines,
  storesDigest,
  type FileStores,
  type MandateReader,
} from '../src/import/file-stores.js';
import { ReceiptLog } from '../src/receipts/log.js';
import { runImport } from '../src/server/import-file-stores.js';
import { consoleNetwork } from '../src/server/stores.js';
import { keypair } from './console-helpers.js';
import { MANDATE } from './fake-rpc.js';
import {
  ABSENT,
  fakeChain,
  strangerWallet,
  writeFixture,
  type Fixture,
} from './import-fixtures.js';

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

// A run that reaches the chain without a fake of its own fails loudly, so no
// test can read the real network by accident.
const NO_CHAIN: MandateReader = {
  readMandate: () => Promise.reject(new Error('this test reads no chain')),
};

async function run(
  argv: readonly string[],
  env: Record<string, string> = ENV,
  chain: MandateReader = NO_CHAIN,
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runImport(
    argv,
    env,
    {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    },
    { chain: () => chain },
  );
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
    expect((await run(['--data-dir', f.dir, '--dry-run'], ENV, fakeChain(f))).code).toBe(0);
    expect(
      paths.map((p) => [readFileSync(p, 'utf8'), statSync(p).mode, statSync(p).mtimeMs]),
    ).toEqual(before);
  });

  it('names, in counts, every record a hand edit could have doubled or broken', async () => {
    const f = await fixture();
    const files = await filesOf(f);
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
    expect((await dryRunReport(doubled, fakeChain(f))).problems).toHaveLength(5);
  });
});

describe('checking each console mandate against the chain', () => {
  it('keeps every mandate the chain gives to the wallet the registry names', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    const chain = fakeChain(f);
    const checked = await checkOwners(files, chain);
    expect(checked.skipped).toEqual(NO_SKIPS);
    expect(checked.files).toEqual(files);
    // Only the registry's mandates are read; the public demo mandate is UJIRA's.
    expect(chain.reads).toEqual(f.mandates.map((m) => m.id));
    expect(skipLines(checked.skipped)).toEqual([]);
  });

  it('skips and counts a mandate the chain gives to another wallet, with its receipts', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    const [, bea] = f.mandates;
    if (bea === undefined) throw new Error('the fixture is missing mandates');
    const checked = await checkOwners(files, fakeChain(f, { [bea.id]: strangerWallet() }));
    expect(checked.skipped).toEqual({ otherOwner: 1, unknown: 0, receipts: 1 });
    expect(checked.files.registry.mandates.map((m) => m.id)).toEqual(
      f.mandates.filter((m) => m.id !== bea.id).map((m) => m.id),
    );
    expect(checked.files.receipts.some((r) => r.mandate === bea.id)).toBe(false);
    // Its receipts do not fall through to the public demo principal either.
    expect(publicDemoMandates(checked.files)).toEqual(publicDemoMandates(files));
    expect(fileCounts(checked.files)).toMatchObject({
      principals: 2,
      'console mandates': 2,
      'public demo mandates': 1,
      receipts: 4,
    });
    expect(checked.files.registry.faucet).toEqual(files.registry.faucet);
    expect(checked.files.testWallets).toEqual(files.testWallets);
    expect(skipLines(checked.skipped)).toEqual([
      '1 console mandate(s) skipped: the chain names another principal than the registry',
      '1 receipt(s) of the skipped mandates left out with them',
    ]);
  });

  it('skips a mandate the chain does not hold, or a contract that is not a mandate', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    const [first, , last] = f.mandates;
    if (first === undefined || last === undefined)
      throw new Error('the fixture is missing mandates');
    const absent = await checkOwners(files, fakeChain(f, { [last.id]: ABSENT }));
    expect(absent.skipped).toEqual({ otherOwner: 0, unknown: 1, receipts: 0 });
    expect(absent.files.registry.mandates).toHaveLength(2);
    expect(skipLines(absent.skipped)).toEqual([
      '1 console mandate(s) skipped: the chain holds no such mandate',
    ]);
    const refused = await checkOwners(
      files,
      fakeChain(f, {
        [first.id]: new ChainError('CONTRACT_REFUSED', 'refused', { specError: 'NOT_FOUND' }),
        [last.id]: new ChainError('INVALID_ADDRESS', 'not a contract'),
      }),
    );
    expect(refused.skipped).toEqual({ otherOwner: 0, unknown: 2, receipts: 2 });
  });

  it('stops the whole run when the chain does not answer, naming no mandate', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    const [, bea] = f.mandates;
    if (bea === undefined) throw new Error('the fixture is missing mandates');
    for (const [failure, code] of [
      [new ChainError('UNAVAILABLE', 'read the mandate failed'), 'UNAVAILABLE'],
      [new ChainError('TIMEOUT', 'read the mandate did not finish'), 'TIMEOUT'],
      [new TypeError('boom'), 'an unexpected error'],
    ] as const) {
      const chain = fakeChain(f, { [bea.id]: failure });
      const stopped = await checkOwners(files, chain).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(stopped).toBeInstanceOf(EngineError);
      const error = stopped as EngineError;
      expect(error.code).toBe('rpc_unavailable');
      expect(error.message).toBe(
        `the chain did not answer a mandate read (${code}); nothing was imported, run the import again once the chain answers`,
      );
      for (const v of f.values) expect(error.message).not.toContain(v);
      // It stops at the failure rather than reading on and skipping it.
      expect(chain.reads).toEqual([f.mandates[0]?.id, bea.id]);
    }
  });

  it('bounds every read with the deadline it is given', async () => {
    const f = await fixture();
    const files = await filesOf(f);
    const hanging: MandateReader = {
      readMandate: (_contract, o) =>
        new Promise((_, reject) => {
          o.signal.addEventListener('abort', () => {
            reject(
              new ChainError('TIMEOUT', 'read the mandate did not finish before its deadline'),
            );
          });
        }),
    };
    await expect(checkOwners(files, hanging, 20)).rejects.toThrow(/\(TIMEOUT\)/);
  });
});

describe('the command checks the chain', () => {
  it('refuses a dry run that would skip mandates, in counts, unless skips are allowed', async () => {
    const f = await fixture();
    const [, bea, last] = f.mandates;
    if (bea === undefined || last === undefined) throw new Error('the fixture is missing mandates');
    const chain = () => fakeChain(f, { [bea.id]: strangerWallet(), [last.id]: ABSENT });
    const refused = await run(['--data-dir', f.dir, '--dry-run'], ENV, chain());
    expect(refused.code).toBe(1);
    expect(refused.err).toEqual([
      'import: 1 console mandate(s) skipped: the chain names another principal than the registry',
      'import: 1 console mandate(s) skipped: the chain holds no such mandate',
      'import: 1 receipt(s) of the skipped mandates left out with them',
      'import: the import would skip mandates and write nothing; pass --allow-skips to import the rest',
    ]);
    for (const v of [...f.values, ...f.secrets]) expect(refused.all).not.toContain(v);

    const allowed = await run(['--data-dir', f.dir, '--dry-run', '--allow-skips'], ENV, chain());
    expect(allowed.err).toEqual([]);
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain(
      'import: 1 console mandate(s) skipped: the chain names another principal than the registry',
    );
    expect(allowed.out.find((l) => l.startsWith('console mandates '))).toMatch(
      /^console mandates\s+1\s+-/,
    );
    expect(allowed.out.find((l) => l.startsWith('receipts '))).toMatch(/^receipts\s+4\s+-/);
    expect(allowed.out.at(-1)).toBe('import: dry run, nothing was written');
    for (const v of [...f.values, ...f.secrets]) expect(allowed.all).not.toContain(v);
  });

  it('stops a dry run with a clear message when the chain is down, even with skips allowed', async () => {
    const f = await fixture();
    const [first] = f.mandates;
    if (first === undefined) throw new Error('the fixture is missing mandates');
    const down = fakeChain(f, { [first.id]: new ChainError('UNAVAILABLE', 'rpc down') });
    const r = await run(['--data-dir', f.dir, '--dry-run', '--allow-skips'], ENV, down);
    expect(r.code).toBe(1);
    expect(r.err).toEqual([
      'import: the chain did not answer a mandate read (UNAVAILABLE); nothing was imported, run the import again once the chain answers',
    ]);
    expect(r.out.some((l) => l.startsWith('table '))).toBe(false);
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
    const chain = fakeChain(f);
    const r = await run(['--data-dir', f.dir, '--dry-run'], ENV, chain);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(chain.reads).toEqual(f.mandates.map((m) => m.id));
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
      fakeChain(f),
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
    const without = await run(
      ['--data-dir', f.dir, '--dry-run', '--without-test-wallets'],
      noKey,
      fakeChain(f),
    );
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
