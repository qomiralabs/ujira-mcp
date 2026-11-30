// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The demo's test wallets with UJIRA_STORE=postgres: rows in demo.test_wallets,
// each key sealed under the key encryption key and bound to its own address,
// exactly as the import of test-wallets.json writes them, so imported wallets
// and new ones are one set.
//
// Nothing here holds a key between calls. A key is sealed the moment the
// faucet makes its wallet, and opened only inside sign, for the one wallet
// about to sign, and its bytes are wiped once the signature is made. Listing
// reads addresses alone.

import { keypairFromSecret, signerFrom, type Keypair } from '../chain/stellar/keys.js';
import type { Transaction } from '../chain/stellar/network.js';
import {
  testWallets,
  type Database,
  type SealedTestWallet,
  type TestWalletAddress,
} from '../db/index.js';
import { EngineError } from '../errors.js';
import { testWalletSealContext } from '../import/file-stores.js';
import type { Sealed, Sealer } from '../keys/sealer.js';
import { consoleTime } from '../tenancy/console-tenants.js';
import { MAX_TEST_WALLETS, type TestWallet, type TestWallets } from './wallets.js';

/** The rows the sealed store reads and writes; the database in production, memory in a test. */
export interface SealedWalletRows {
  /** Oldest first. */
  addresses(): Promise<TestWalletAddress[]>;
  find(address: string): Promise<SealedTestWallet | undefined>;
  /** Adds a wallet, unless its address is held already, and forgets the oldest past `keep`. */
  add(wallet: SealedTestWallet, keep: number): Promise<void>;
}

export function databaseWalletRows(db: Database): SealedWalletRows {
  return {
    addresses: () => db.unscoped((tx) => testWallets.addresses(tx)),
    find: (address) => db.unscoped((tx) => testWallets.find(tx, address)),
    // One transaction, so the cap holds even when two wallets are made at once.
    add: (wallet, keep) =>
      db.unscoped(async (tx) => {
        await testWallets.add(tx, wallet);
        await testWallets.forgetOldest(tx, keep);
      }),
  };
}

export interface SealedTestWalletsOptions {
  readonly rows: SealedWalletRows;
  readonly sealer: Sealer;
  readonly max?: number;
}

export class SealedTestWallets implements TestWallets {
  private readonly rows: SealedWalletRows;
  private readonly sealer: Sealer;
  private readonly max: number;

  constructor(o: SealedTestWalletsOptions) {
    this.rows = o.rows;
    this.sealer = o.sealer;
    this.max = o.max ?? MAX_TEST_WALLETS;
  }

  async list(): Promise<TestWallet[]> {
    const rows = await this.rows.addresses();
    return rows.map((r) => ({ address: r.address, createdAt: r.createdAt.toISOString() }));
  }

  async add(keypair: Keypair, createdAt: string): Promise<void> {
    const address = keypair.publicKey();
    const at = consoleTime(createdAt, 'createdAt');
    const plain = Buffer.from(keypair.secret(), 'utf8');
    let sealed: Sealed;
    try {
      sealed = this.sealer.seal(plain, testWalletSealContext(address));
    } finally {
      plain.fill(0);
    }
    await this.rows.add(
      { address, ciphertext: sealed.ciphertext, nonce: sealed.nonce, createdAt: at },
      this.max,
    );
  }

  async sign(address: string, tx: Transaction): Promise<boolean> {
    const row = await this.rows.find(address);
    if (row === undefined) return false;
    // Throws SealError for a ciphertext moved here from another row, or sealed
    // under another key: the AEAD binds each key to its address.
    const opened = this.sealer.open(
      { ciphertext: row.ciphertext, nonce: row.nonce },
      testWalletSealContext(address),
    );
    try {
      const keypair = keypairFromSecret(opened.toString('utf8'));
      if (keypair.publicKey() !== address) {
        throw new EngineError(
          'config_invalid',
          'a test wallet row holds a key for another address',
        );
      }
      signerFrom(keypair).sign(tx);
    } finally {
      opened.fill(0);
    }
    return true;
  }

  /** Holds no key, but says so plainly to anything that prints it. */
  toJSON(): { store: 'postgres' } {
    return { store: 'postgres' };
  }
}

/** The test wallets in demo.test_wallets, for UJIRA_STORE=postgres. */
export function postgresTestWallets(o: {
  readonly db: Database;
  readonly sealer: Sealer;
  readonly max?: number;
}): SealedTestWallets {
  return new SealedTestWallets({
    rows: databaseWalletRows(o.db),
    sealer: o.sealer,
    ...(o.max === undefined ? {} : { max: o.max }),
  });
}
