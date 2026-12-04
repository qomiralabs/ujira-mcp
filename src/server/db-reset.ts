// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The command behind `npm run db:reset` and `npm run db:seed`. It lives with
// the entry points because it composes two modules: the database, which
// carries no chain code, and the Stellar address check the repositories are
// handed in production.
//
//   npm run db:reset   drop, migrate from empty, seed
//   npm run db:seed    seed what is there; a second run changes nothing
//
// Both read the same UJIRA_DB_* settings as the server and refuse any
// database that is not a local or explicitly allowed development one.

import { pathToFileURL } from 'node:url';

import { isAccountAddress } from '../chain/stellar/addresses.js';
import { runDevelopmentReset, type AccountParser } from '../db/index.js';
import { requireRecipientLabels } from '../keys/settings.js';

export class SeedAddressError extends Error {
  override readonly name = 'SeedAddressError';
  readonly code = 'INVALID_ADDRESS';
}

// The adapter's parseAccount contract: trim, then one account form or a
// throw. The value is not repeated in the message.
export const stellarAccounts: AccountParser = {
  parseAccount: (raw) => {
    const value = raw.trim();
    if (!isAccountAddress(value)) throw new SeedAddressError('not a Stellar account address');
    return value;
  },
};

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await runDevelopmentReset(
    process.argv.slice(2),
    process.env,
    {
      out: (line) => {
        process.stdout.write(`${line}\n`);
      },
      err: (line) => {
        process.stderr.write(`${line}\n`);
      },
    },
    stellarAccounts,
    () => ({ recipientLabels: requireRecipientLabels(process.env, 'db:seed') }),
  );
}
