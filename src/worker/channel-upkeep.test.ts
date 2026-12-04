// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ChainError } from '../chain/adapter.js';
import type { ChannelAccounts } from '../chain/channels.js';
import { StellarChannelAccounts } from '../chain/stellar/channel-accounts.js';
import { AccountBusyError, type SharedLock } from '../chain/turns.js';
import type { TxSigner } from '../chain/types.js';
import type { ChannelAccount, NewChannelAccount, SealedChannelAccount } from '../db/index.js';
import { EngineError } from '../errors.js';
import { createSealer } from '../keys/sealer.js';
import {
  CHANNEL_UPKEEP_MAX_AGE_MS,
  CHANNEL_UPKEEP_SCHEDULE,
  ChannelHealth,
  ChannelUpkeep,
  MAX_NEW_PER_RUN,
  channelUpkeepTask,
  loadChannelSettings,
  type ChannelSettings,
  type ChannelStore,
} from './channel-upkeep.js';

const NETWORK = 'stellar:testnet';
const XLM = 10_000_000n;
const SETTINGS: ChannelSettings = { count: 3, fundStroops: 5n * XLM, lowStroops: 2n * XLM };
const keys = new StellarChannelAccounts({
  network: NETWORK,
  chain: {
    account: () => Promise.reject(new Error('unused')),
    loadAccount: () => Promise.reject(new Error('unused')),
    submit: () => Promise.reject(new Error('unused')),
  },
});
const funderKey = keys.generate();
const funder = keys.signer(funderKey.secret, funderKey.publicKey);

class MemoryStore implements ChannelStore {
  rows: SealedChannelAccount[] = [];
  failList = false;

  list(network: string): Promise<ChannelAccount[]> {
    if (this.failList) return Promise.reject(new Error('down'));
    return Promise.resolve(
      this.rows.filter((r) => r.network === network && r.status !== 'retired'),
    );
  }

  add(account: NewChannelAccount): Promise<ChannelAccount> {
    const row: SealedChannelAccount = {
      id: randomUUID(),
      network: account.network,
      publicKey: account.publicKey,
      status: 'pending',
      balanceStroops: null,
      balanceCheckedAt: null,
      createdAt: new Date(),
      ciphertext: account.ciphertext,
      nonce: account.nonce,
    };
    this.rows.push(row);
    return Promise.resolve(row);
  }

  sealed(id: string): Promise<SealedChannelAccount | undefined> {
    return Promise.resolve(this.rows.find((r) => r.id === id));
  }

  activate(id: string): Promise<boolean> {
    const row = this.rows.find((r) => r.id === id && r.status === 'pending');
    if (row === undefined) return Promise.resolve(false);
    this.rows = this.rows.map((r) => (r.id === id ? { ...r, status: 'active' } : r));
    return Promise.resolve(true);
  }

  recordBalance(id: string, stroops: bigint): Promise<void> {
    this.rows = this.rows.map((r) =>
      r.id === id ? { ...r, balanceStroops: stroops, balanceCheckedAt: new Date() } : r,
    );
    return Promise.resolve();
  }
}

/** The chain as far as channels go: balances, creates and top ups, all recorded. */
class FakeChain implements ChannelAccounts {
  readonly network = NETWORK;
  readonly balances = new Map<string, bigint>();
  readonly sent: { kind: 'create' | 'top_up'; account: string; amount: bigint; funder: string }[] =
    [];
  failCreateFor: string | undefined;
  private readonly real = keys;

  generate() {
    return this.real.generate();
  }

  signer(secret: Buffer, publicKey: string): TxSigner {
    return this.real.signer(secret, publicKey);
  }

  balance(account: string): Promise<bigint | null> {
    return Promise.resolve(this.balances.get(account) ?? null);
  }

  create(account: string, amount: bigint, from: TxSigner): Promise<void> {
    if (this.failCreateFor === account) {
      return Promise.reject(
        new ChainError('UNAVAILABLE', 'down', { reason: 'network_unavailable' }),
      );
    }
    if (this.balances.has(account)) return Promise.resolve();
    this.balances.set(account, amount);
    this.sent.push({ kind: 'create', account, amount, funder: from.publicKey });
    return Promise.resolve();
  }

  topUp(account: string, amount: bigint, from: TxSigner): Promise<void> {
    this.balances.set(account, (this.balances.get(account) ?? 0n) + amount);
    this.sent.push({ kind: 'top_up', account, amount, funder: from.publicKey });
    return Promise.resolve();
  }
}

function setup(overrides: { settings?: ChannelSettings; exclusive?: SharedLock } = {}) {
  const store = new MemoryStore();
  const chain = new FakeChain();
  const sealer = createSealer(randomBytes(32).toString('base64'));
  const lines: string[] = [];
  let clock = 1_000_000;
  const health = new ChannelHealth(() => clock);
  const settings = overrides.settings ?? SETTINGS;
  health.expect(settings.count);
  const upkeep = new ChannelUpkeep({
    settings,
    network: NETWORK,
    store,
    accounts: chain,
    sealer,
    funder,
    log: (line) => lines.push(line),
    health,
    ...(overrides.exclusive === undefined ? {} : { exclusive: overrides.exclusive }),
  });
  return {
    store,
    chain,
    sealer,
    lines,
    health,
    upkeep,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('loadChannelSettings', () => {
  it('is off by default, with a 5 XLM float topped up under 2 XLM', () => {
    expect(loadChannelSettings({})).toEqual({
      count: 0,
      fundStroops: 50_000_000n,
      lowStroops: 20_000_000n,
    });
  });

  it('reads the count and the amounts', () => {
    expect(
      loadChannelSettings({
        UJIRA_CHANNELS: '8',
        UJIRA_CHANNEL_FUND_STROOPS: '100000000',
        UJIRA_CHANNEL_LOW_STROOPS: '30000000',
      }),
    ).toEqual({ count: 8, fundStroops: 100_000_000n, lowStroops: 30_000_000n });
  });

  it.each([
    [{ UJIRA_CHANNELS: '101' }],
    [{ UJIRA_CHANNELS: 'many' }],
    [{ UJIRA_CHANNEL_FUND_STROOPS: '1.5' }],
    [{ UJIRA_CHANNEL_LOW_STROOPS: '10000000' }],
    [{ UJIRA_CHANNEL_FUND_STROOPS: '30000000', UJIRA_CHANNEL_LOW_STROOPS: '30000000' }],
  ])('refuses %o, naming the setting and never the value', (env) => {
    let thrown: unknown;
    try {
      loadChannelSettings(env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EngineError);
    const message = (thrown as Error).message;
    expect(message).toContain(Object.keys(env)[0]);
    for (const value of Object.values(env)) expect(message).not.toContain(value);
  });
});

describe('ChannelUpkeep', () => {
  it('makes and funds the channels it is asked for, from the funder, with keys only sealed', async () => {
    const w = setup();
    const run = await w.upkeep.run();

    expect(run).toEqual({ ran: true, created: 3, toppedUp: 0, active: 3, low: 0, failed: 0 });
    expect(w.store.rows.map((r) => r.status)).toEqual(['active', 'active', 'active']);
    expect(w.chain.sent).toHaveLength(3);
    for (const sent of w.chain.sent) {
      expect(sent).toMatchObject({ kind: 'create', amount: 5n * XLM, funder: funder.publicKey });
    }
    // Every stored key opens to its own account, and no plaintext was stored.
    for (const row of w.store.rows) {
      expect(row.ciphertext.length).toBeGreaterThan(16);
      expect(row.balanceStroops).toBe(5n * XLM);
    }
    expect(w.health.state()).toMatchObject({ status: 'ok', desired: 3, active: 3, low: 0 });
  });

  it('never logs a key, and names channels by id', async () => {
    const w = setup();
    await w.upkeep.run();
    const text = w.lines.join('\n');
    for (const row of w.store.rows) {
      expect(text).not.toContain(row.publicKey);
      expect(text).not.toContain(row.ciphertext.toString('base64'));
      expect(text).toContain(row.id);
    }
  });

  it('does nothing more on a second run when every channel is funded', async () => {
    const w = setup();
    await w.upkeep.run();
    const run = await w.upkeep.run();
    expect(run).toEqual({ ran: true, created: 0, toppedUp: 0, active: 3, low: 0, failed: 0 });
    expect(w.chain.sent).toHaveLength(3);
  });

  it('tops a low channel back up to its float, and leaves the others', async () => {
    const w = setup();
    await w.upkeep.run();
    const [low] = w.store.rows;
    if (low === undefined) throw new Error('no channel');
    w.chain.balances.set(low.publicKey, XLM + 5n);
    const run = await w.upkeep.run();
    expect(run.toppedUp).toBe(1);
    expect(w.chain.sent.at(-1)).toEqual({
      kind: 'top_up',
      account: low.publicKey,
      amount: 4n * XLM - 5n,
      funder: funder.publicKey,
    });
    expect(w.chain.balances.get(low.publicKey)).toBe(5n * XLM);
    expect(w.lines.join('\n')).toContain('event=channel_topped_up');
  });

  it('finishes a channel an earlier run stored but did not get onto the chain', async () => {
    const w = setup({ settings: { ...SETTINGS, count: 1 } });
    const key = w.chain.generate();
    w.chain.failCreateFor = key.publicKey;
    // A run that stored the key and failed to create its account.
    const { sealChannelKey } = await import('../keys/channel-keys.js');
    await w.store.add(sealChannelKey(w.sealer, NETWORK, key));
    const first = await w.upkeep.run();
    expect(first).toMatchObject({ created: 0, active: 0, failed: 1 });
    expect(w.health.state().status).toBe('low');
    expect(w.lines.join('\n')).toContain('event=channel_create_failed');

    w.chain.failCreateFor = undefined;
    const second = await w.upkeep.run();
    expect(second).toMatchObject({ active: 1, failed: 0 });
    expect(w.store.rows).toHaveLength(1);
    expect(w.store.rows[0]?.status).toBe('active');
  });

  it('marks a pending channel active without sending when its account already exists', async () => {
    const w = setup({ settings: { ...SETTINGS, count: 1 } });
    const key = w.chain.generate();
    w.chain.balances.set(key.publicKey, 5n * XLM);
    const { sealChannelKey } = await import('../keys/channel-keys.js');
    await w.store.add(sealChannelKey(w.sealer, NETWORK, key));
    await w.upkeep.run();
    expect(w.chain.sent).toEqual([]);
    expect(w.store.rows[0]?.status).toBe('active');
  });

  it('sends nothing for a stored key that does not open under this key encryption key', async () => {
    const w = setup({ settings: { ...SETTINGS, count: 1 } });
    const other = createSealer(randomBytes(32).toString('base64'));
    const { sealChannelKey } = await import('../keys/channel-keys.js');
    await w.store.add(sealChannelKey(other, NETWORK, w.chain.generate()));
    const run = await w.upkeep.run();
    expect(run.failed).toBe(1);
    expect(w.chain.sent).toEqual([]);
  });

  it('reports a channel whose account is gone as low, and tries the rest', async () => {
    const w = setup();
    await w.upkeep.run();
    const [gone] = w.store.rows;
    w.chain.balances.delete(gone?.publicKey ?? '');
    const run = await w.upkeep.run();
    expect(run).toMatchObject({ active: 3, low: 1 });
    expect(w.lines.join('\n')).toContain('event=channel_missing');
    expect(w.health.state().status).toBe('low');
  });

  it('makes at most a bounded number of channels in one run', async () => {
    const w = setup({ settings: { ...SETTINGS, count: MAX_NEW_PER_RUN + 2 } });
    expect((await w.upkeep.run()).created).toBe(MAX_NEW_PER_RUN);
    expect((await w.upkeep.run()).created).toBe(2);
  });

  it('skips the run while another instance holds the upkeep', async () => {
    const busy: SharedLock = () => Promise.reject(new AccountBusyError());
    const w = setup({ exclusive: busy });
    expect(await w.upkeep.run()).toMatchObject({ ran: false });
    expect(w.chain.sent).toEqual([]);
  });

  it('runs inside the lock when it is free', async () => {
    const names: string[] = [];
    const free: SharedLock = async (name, _wait, work) => {
      names.push(name);
      return work();
    };
    const w = setup({ exclusive: free });
    expect((await w.upkeep.run()).created).toBe(3);
    expect(names).toEqual(['ujira.channel_upkeep']);
  });

  it('records a failed run in the health check and passes the failure on', async () => {
    const w = setup();
    w.store.failList = true;
    await expect(w.upkeep.run()).rejects.toThrow('down');
    expect(w.health.state()).toMatchObject({ status: 'failing', code: 'Error' });
    expect(w.lines.join('\n')).toContain('event=channel_upkeep_failed');
  });

  it('runs once at a time in a process', async () => {
    const w = setup();
    const [a, b] = await Promise.all([w.upkeep.run(), w.upkeep.run()]);
    expect([a.ran, b.ran].sort()).toEqual([false, true]);
    expect(w.chain.sent).toHaveLength(3);
  });

  it('runs as the worker scheduled task on its own queue', async () => {
    const w = setup();
    const task = channelUpkeepTask(w.upkeep);
    expect(task.schedule).toBe(CHANNEL_UPKEEP_SCHEDULE);
    await task.run(new AbortController().signal);
    expect(w.store.rows).toHaveLength(3);
  });
});

describe('ChannelHealth', () => {
  it('is not configured until the worker expects channels', () => {
    expect(new ChannelHealth().state()).toEqual({ status: 'not_configured' });
  });

  it('is ok before the first run, then stale when runs stop', async () => {
    const w = setup();
    expect(w.health.state()).toMatchObject({ status: 'ok', checkedAt: null });
    await w.upkeep.run();
    w.tick(CHANNEL_UPKEEP_MAX_AGE_MS + 1);
    expect(w.health.state().status).toBe('stale');
  });

  it('forgets on a clean stop', () => {
    const health = new ChannelHealth();
    health.expect(2);
    health.forget();
    expect(health.state()).toEqual({ status: 'not_configured' });
  });
});
