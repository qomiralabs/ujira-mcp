// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The parts of the development seed and reset that need no database: the
// placeholder addresses, the shape of the plan, and the check that keeps the
// reset away from any real database.

import { createHash } from 'node:crypto';

import { StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  DEV_SEED_ACCOUNTS,
  DEV_SEED_CONTRACTS,
  DEV_SEED_PLAN,
  RESET_ALLOW_HOST_KEY,
  ResetRefusedError,
  resetTarget,
  seedMarkerPrefix,
} from '../src/db/index.js';
import { PAYOUT_STATUSES, RESERVED_STATUSES } from '../src/payouts/status.js';
import { SeedAddressError, stellarAccounts } from '../src/server/db-reset.js';

const digest = (kind: string, label: string): Buffer =>
  createHash('sha256').update(`ujira/dev-seed/v1|${kind}|${label}`).digest();

describe('the placeholder addresses', () => {
  it('are each the strkey of a digest of its label, so no one holds a secret for any', () => {
    for (const [label, address] of Object.entries(DEV_SEED_ACCOUNTS)) {
      expect(address).toBe(StrKey.encodeEd25519PublicKey(digest('account', label)));
      expect(StrKey.isValidEd25519PublicKey(address)).toBe(true);
    }
    for (const [label, address] of Object.entries(DEV_SEED_CONTRACTS)) {
      expect(address).toBe(StrKey.encodeContract(digest('contract', label)));
      expect(StrKey.isValidContract(address)).toBe(true);
    }
  });

  it('are all different', () => {
    const all = [...Object.values(DEV_SEED_ACCOUNTS), ...Object.values(DEV_SEED_CONTRACTS)];
    expect(new Set(all).size).toBe(all.length);
  });

  it('pass the Stellar account check the seed is run with', () => {
    for (const address of Object.values(DEV_SEED_ACCOUNTS)) {
      expect(stellarAccounts.parseAccount(` ${address} `)).toBe(address);
    }
    expect(() => stellarAccounts.parseAccount(`G${'A'.repeat(55)}`)).toThrow(SeedAddressError);
    expect(() => stellarAccounts.parseAccount(DEV_SEED_CONTRACTS['creators-fund'])).toThrow(
      SeedAddressError,
    );
  });
});

describe('the plan', () => {
  const projects = DEV_SEED_PLAN.flatMap((principal) => principal.projects);
  const seeded = projects.flatMap((project) => project.mandates.flatMap((m) => m.payouts));

  it('has two principals and three projects', () => {
    expect(DEV_SEED_PLAN).toHaveLength(2);
    expect(projects).toHaveLength(3);
  });

  it('reaches every payout status but the reserved ones', () => {
    const reached = new Set(seeded.map((payout) => payout.status));
    for (const status of PAYOUT_STATUSES) {
      expect(reached.has(status as never)).toBe(!RESERVED_STATUSES.includes(status));
    }
  });

  it('pays whole minor units above zero, a blocked payout always naming why', () => {
    for (const payout of seeded) {
      expect(payout.legs.length).toBeGreaterThan(0);
      for (const leg of payout.legs) {
        expect(typeof leg).toBe('bigint');
        expect(leg > 0n).toBe(true);
      }
      expect(payout.blockedBy !== undefined).toBe(payout.status === 'blocked');
    }
  });

  it('gives each project a stable marker prefix in the API key format', () => {
    const prefixes = projects.map((project) => seedMarkerPrefix(project.key));
    for (const prefix of prefixes) expect(prefix).toMatch(/^ujk_test_[a-z2-7]{16}$/);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    expect(seedMarkerPrefix('contractors')).toBe(seedMarkerPrefix('contractors'));
  });
});

describe('the reset target', () => {
  const local = 'postgresql://ujira:ujira@127.0.0.1:54329/ujira';

  function refusal(env: Record<string, string>): string {
    try {
      resetTarget(env);
    } catch (error) {
      if (error instanceof ResetRefusedError) return error.message;
      throw error;
    }
    return 'accepted';
  }

  it('accepts a loopback database and names it', () => {
    expect(
      resetTarget({
        UJIRA_DB_MIGRATOR_URL: local,
        UJIRA_DB_APP_URL: 'postgresql://ujira_app:x@127.0.0.1:54329/ujira',
        UJIRA_NETWORK: 'testnet',
      }),
    ).toEqual({ host: '127.0.0.1', port: '54329', database: 'ujira' });
    expect(resetTarget({ UJIRA_DB_MIGRATOR_URL: 'postgres://u:p@localhost/dev' })).toEqual({
      host: 'localhost',
      port: '5432',
      database: 'dev',
    });
    expect(resetTarget({ UJIRA_DB_MIGRATOR_URL: 'postgresql://u:p@[::1]:5433/dev' }).host).toBe(
      '[::1]',
    );
  });

  it.each([
    'dpg-abc123-a.virginia-postgres.render.com',
    'dpg-abc123-a',
    'something.onrender.com',
    'postgres.railway.internal',
    'roundhouse.proxy.rlwy.net',
    'containers-us-west-1.railway.app',
    'db.abcdefgh.supabase.co',
    'aws-0-us-east-1.pooler.supabase.com',
  ])('refuses the hosted database %s, even when named as allowed', (host) => {
    expect(
      refusal({
        UJIRA_DB_MIGRATOR_URL: `postgresql://u:p@${host}:5432/ujira`,
        [RESET_ALLOW_HOST_KEY]: host,
      }),
    ).toBe(
      'UJIRA_DB_MIGRATOR_URL names a hosted database (Render, Railway or Supabase), which is never reset',
    );
  });

  it('refuses another host unless that exact host is allowed', () => {
    const env = { UJIRA_DB_MIGRATOR_URL: 'postgresql://u:p@dev-db.example.test:5432/ujira' };
    expect(refusal(env)).toBe(
      `UJIRA_DB_MIGRATOR_URL names a host that is not loopback; set ${RESET_ALLOW_HOST_KEY} to that host to reset a development server on purpose`,
    );
    expect(refusal({ ...env, [RESET_ALLOW_HOST_KEY]: 'other.example.test' })).not.toBe('accepted');
    expect(refusal({ ...env, [RESET_ALLOW_HOST_KEY]: ' DEV-DB.example.test ' })).toBe('accepted');
  });

  it('refuses any URL that names another host, port or database than the migrator', () => {
    for (const other of [
      'postgresql://a:b@localhost:54329/ujira',
      'postgresql://a:b@127.0.0.1:5432/ujira',
      'postgresql://a:b@127.0.0.1:54329/other',
    ]) {
      expect(refusal({ UJIRA_DB_MIGRATOR_URL: local, UJIRA_DB_WORKER_URL: other })).toBe(
        'UJIRA_DB_WORKER_URL names another database than UJIRA_DB_MIGRATOR_URL',
      );
    }
    expect(
      refusal({
        UJIRA_DB_MIGRATOR_URL: local,
        UJIRA_DB_BOOTSTRAP_URL: 'postgresql://a:b@prod.railway.app:5432/ujira',
      }),
    ).toBe(
      'UJIRA_DB_BOOTSTRAP_URL names a hosted database (Render, Railway or Supabase), which is never reset',
    );
  });

  it('refuses production, mainnet and the server databases', () => {
    expect(refusal({ UJIRA_DB_MIGRATOR_URL: local, NODE_ENV: 'production' })).toBe(
      'NODE_ENV is production',
    );
    expect(refusal({ UJIRA_DB_MIGRATOR_URL: local, UJIRA_NETWORK: 'pubnet' })).toBe(
      'UJIRA_NETWORK names a network other than testnet',
    );
    for (const name of ['postgres', 'template0', 'template1']) {
      expect(refusal({ UJIRA_DB_MIGRATOR_URL: `postgresql://u:p@localhost/${name}` })).toBe(
        `the server database ${name} is never reset`,
      );
    }
    expect(refusal({ UJIRA_DB_MIGRATOR_URL: 'postgresql://u:p@localhost/Dev"x' })).toBe(
      'the database name must be a plain lower case identifier',
    );
  });

  it('refuses a missing or malformed URL without repeating it', () => {
    expect(refusal({})).toBe('set UJIRA_DB_MIGRATOR_URL to the development database');
    expect(refusal({ UJIRA_DB_MIGRATOR_URL: 'not a url secret' })).toBe(
      'UJIRA_DB_MIGRATOR_URL is not a URL',
    );
    expect(refusal({ UJIRA_DB_MIGRATOR_URL: 'mysql://u:p@localhost/dev' })).toBe(
      'UJIRA_DB_MIGRATOR_URL must start with postgresql://',
    );
  });
});
