// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// demo.test_wallets held in memory, kept the way the table keeps it: one row
// per address, oldest first by time then address, the oldest forgotten past
// the cap. The database itself is test/demo-wallets.db.test.ts.

import { randomBytes } from 'node:crypto';

import type { SealedTestWallet } from '../../src/db/index.js';
import { SealedTestWallets, type SealedWalletRows } from '../../src/demo/sealed-wallets.js';
import { createSealer } from '../../src/keys/sealer.js';

export class MemoryWalletRows implements SealedWalletRows {
  readonly rows: SealedTestWallet[] = [];

  private sorted(): SealedTestWallet[] {
    return [...this.rows].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
    );
  }

  addresses() {
    return Promise.resolve(
      this.sorted().map((r) => ({ address: r.address, createdAt: r.createdAt })),
    );
  }

  find(address: string) {
    return Promise.resolve(this.rows.find((r) => r.address === address));
  }

  add(wallet: SealedTestWallet, keep: number) {
    if (!this.rows.some((r) => r.address === wallet.address)) this.rows.push(wallet);
    const kept = this.sorted().slice(-keep);
    this.rows.splice(0, this.rows.length, ...kept);
    return Promise.resolve();
  }
}

export function sealedWallets(max?: number) {
  const key = randomBytes(32).toString('base64');
  const sealer = createSealer(key);
  const rows = new MemoryWalletRows();
  const wallets = new SealedTestWallets({
    rows,
    sealer,
    ...(max === undefined ? {} : { max }),
  });
  return { wallets, rows, sealer };
}
