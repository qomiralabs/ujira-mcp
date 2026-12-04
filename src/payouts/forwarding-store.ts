// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The forwarding service's store on the database: one short transaction per
// call, under the caller's tenant, through the repositories alone.

import {
  forwardingAccounts,
  forwardingDeposits,
  mandates,
  type Database,
  type ProjectContext,
} from '../db/index.js';
import type { ForwardingStore } from './forwarding.js';

// Only the tenant goes on, whatever else the caller carries.
const tenantOf = (caller: ProjectContext): ProjectContext => ({
  principalId: caller.principalId,
  projectId: caller.projectId,
});

export function databaseForwardingStore(db: Database): ForwardingStore {
  const on = (caller: ProjectContext) => db.tenant(tenantOf(caller));
  return {
    mandate: async (caller, id) => {
      const found = await on(caller).transaction(async (tx) => mandates.get(tx, id));
      return found === undefined
        ? undefined
        : {
            id: found.id,
            network: found.network,
            contractAddress: found.contractAddress,
            principalWallet: found.principalWallet,
          };
    },
    request: async (caller, input) => {
      const made = await on(caller).transaction(async (tx) =>
        forwardingAccounts.request(tx, input),
      );
      return made.account;
    },
    account: (caller, network) =>
      on(caller).transaction(async (tx) => forwardingAccounts.onNetwork(tx, network)),
    accountById: (caller, id) =>
      on(caller).transaction(async (tx) => forwardingAccounts.byId(tx, id)),
    deposits: (caller, page) =>
      on(caller).transaction(async (tx) => forwardingDeposits.page(tx, page)),
    deposit: (caller, id) => on(caller).transaction(async (tx) => forwardingDeposits.byId(tx, id)),
    prepare: (caller, id, forward) =>
      on(caller).transaction(async (tx) => forwardingDeposits.prepare(tx, id, forward)),
    submit: (caller, id, txHash) =>
      on(caller).transaction(async (tx) => forwardingDeposits.submit(tx, id, txHash)),
    settle: (caller, id, txHash, outcome) =>
      on(caller).transaction(async (tx) => forwardingDeposits.settle(tx, id, txHash, outcome)),
  };
}
