// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The file stores against the shared store contracts, and how UJIRA_STORE
// picks a store. The same contracts run against Postgres in
// console-store.db.test.ts.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createEngine, loadSettings, loadStoreKind } from '../src/config.js';
import { ConsoleRegistry } from '../src/console/registry.js';
import { EngineError } from '../src/errors.js';
import { ReceiptLog } from '../src/receipts/log.js';
import { startWeb } from '../src/server/web.js';
import { keypair } from './console-helpers.js';
import { MANDATE } from './fake-rpc.js';
import { freePort } from './server-helpers.js';
import { contract, receiptStoreContract, registryStoreContract } from './store-contracts.js';

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ujira-store-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let registryPath = '';
registryStoreContract('file', {
  fresh: (limits) => {
    registryPath = join(dir(), 'console-registry.json');
    return Promise.resolve(ConsoleRegistry.open(registryPath, limits));
  },
  reopen: (limits) => Promise.resolve(ConsoleRegistry.open(registryPath, limits)),
});

let receiptsPath = '';
receiptStoreContract('file', {
  mandates: [contract(), contract()],
  fresh: () => {
    receiptsPath = join(dir(), 'receipts.json');
    return Promise.resolve(new ReceiptLog(receiptsPath));
  },
  reopen: () => Promise.resolve(new ReceiptLog(receiptsPath)),
});

describe('UJIRA_STORE', () => {
  const base = { UJIRA_MANDATE_ID: MANDATE, UJIRA_AGENT_SECRET: keypair('store-agent').secret() };

  it('means the files when unset, empty or file', () => {
    expect(loadStoreKind({})).toBe('file');
    expect(loadStoreKind({ UJIRA_STORE: '' })).toBe('file');
    expect(loadStoreKind({ UJIRA_STORE: 'file' })).toBe('file');
    expect(loadStoreKind({ UJIRA_STORE: 'postgres' })).toBe('postgres');
    expect(loadSettings(base).store).toBeUndefined();
    expect(loadSettings({ ...base, UJIRA_STORE: 'file' }).store).toBeUndefined();
    expect(loadSettings({ ...base, UJIRA_STORE: 'postgres' }).store).toBe('postgres');
  });

  it('refuses any other value, naming the setting and not the value', () => {
    for (const value of ['Postgres', 'files', 'sqlite', ' postgres']) {
      expect(() => loadStoreKind({ UJIRA_STORE: value })).toThrow(EngineError);
      expect(() => loadSettings({ ...base, UJIRA_STORE: value })).toThrow(
        'UJIRA_STORE must be file or postgres',
      );
    }
  });

  it('keeps the file log by default, and refuses postgres where no database is opened', () => {
    const settings = loadSettings({ ...base, UJIRA_RECEIPTS_FILE: join(dir(), 'r.json') });
    expect(createEngine(settings).receipts).toBeInstanceOf(ReceiptLog);
    expect(() => createEngine({ ...settings, store: 'postgres' })).toThrow(
      'UJIRA_STORE=postgres is served by the server',
    );
  });

  it('stops the web role at start on an unknown store, or on postgres with no database set', async () => {
    const d = dir();
    const vars = {
      ...base,
      UJIRA_RECEIPTS_FILE: join(d, 'receipts.json'),
      UJIRA_DATA_DIR: d,
      UJIRA_CONSOLE_DIR: join(d, 'console'),
      UJIRA_SITE_DIR: join(d, 'site'),
      UJIRA_HTTP_HOST: '127.0.0.1',
      UJIRA_KEEPALIVE: 'off',
      PORT: String(await freePort()),
    };
    await expect(startWeb({ ...vars, UJIRA_STORE: 'mongo' }, () => undefined)).rejects.toThrow(
      'UJIRA_STORE must be file or postgres',
    );
    await expect(startWeb({ ...vars, UJIRA_STORE: 'postgres' }, () => undefined)).rejects.toThrow(
      /UJIRA_DB_/,
    );
  });
});
