// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The channel accounts' database side, over the repository, as the worker
// login. Channels belong to the service and to no tenant, so each call is one
// short unscoped transaction; the table's policy lets the worker alone in.

import { channelAccounts, type Database, type SealedChannelAccount } from '../db/index.js';
import type { ChannelStore } from './channel-upkeep.js';

export function postgresChannelStore(db: Database): ChannelStore {
  return {
    list: (network) => db.unscoped(async (t) => channelAccounts.list(t, network), 'worker'),
    add: (account) => db.unscoped(async (t) => channelAccounts.add(t, account), 'worker'),
    sealed: (id) => db.unscoped(async (t) => channelAccounts.sealed(t, id), 'worker'),
    activate: (id) =>
      db.unscoped(
        async (t) => (await channelAccounts.move(t, id, 'pending', 'active')) !== undefined,
        'worker',
      ),
    recordBalance: (id, stroops) =>
      db.unscoped(async (t) => {
        await channelAccounts.recordBalance(t, id, stroops);
      }, 'worker'),
  };
}

/** The active channels with their sealed keys, for the pool to open. */
export function activeChannels(db: Database, network: string): Promise<SealedChannelAccount[]> {
  return db.unscoped(async (t) => channelAccounts.activeSealed(t, network), 'worker');
}
