// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The command behind `npm run fees:record`: how a UJIRA operator sets a
// project's take rate. It is the only writer of fee terms, so no key or
// session a principal holds can change what it pays, and every change is
// written with its audit entry in one transaction.
//
//   npm run fees:record -- --principal <uuid> --project <uuid> \
//     --network stellar:pubnet --asset USDC --rate-bps 90 \
//     [--min <minor units>] [--max <minor units>] [--from <ISO time>] \
//     [--reference <agreement ref>] --operator <operator id>
//
// It reads the same UJIRA_DB_* settings as the server. A new version applies
// only to payouts quoted or created after it starts; payouts already written
// keep the terms they were charged under.

import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { createDatabase, loadServiceDatabaseConfig, type NewFeeTerms } from '../db/index.js';
import { settlementToken, tokenAmount, type TokenAmount } from '../money/index.js';
import { recordFeeTerms } from '../payouts/fee-terms-store.js';

const NETWORK = /^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$/;

const argsSchema = z
  .object({
    principal: z.uuid(),
    project: z.uuid(),
    network: z.string().regex(NETWORK),
    asset: z.string().regex(/^[A-Z][A-Z0-9]{1,11}$/),
    'rate-bps': z.string().regex(/^(?:0|[1-9][0-9]?|100)$/),
    min: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,38})$/)
      .optional(),
    max: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,38})$/)
      .optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    reference: z
      .string()
      .regex(/^[A-Za-z0-9._:/#-]{1,128}$/)
      .optional(),
    // An operator id, never a name or an address.
    operator: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  })
  .strict();

export interface FeeTermsCommand {
  readonly context: { readonly principalId: string; readonly projectId: string };
  readonly terms: NewFeeTerms;
  readonly operator: string;
}

export class FeeTermsCommandError extends Error {
  override readonly name = 'FeeTermsCommandError';
}

/** The command line as a write, or a typed error naming what is wrong. */
export function parseFeeTermsCommand(argv: readonly string[]): FeeTermsCommand {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      options: {
        principal: { type: 'string' },
        project: { type: 'string' },
        network: { type: 'string' },
        asset: { type: 'string' },
        'rate-bps': { type: 'string' },
        min: { type: 'string' },
        max: { type: 'string' },
        from: { type: 'string' },
        reference: { type: 'string' },
        operator: { type: 'string' },
      },
    }));
  } catch {
    throw new FeeTermsCommandError('unknown or malformed option');
  }
  const parsed = argsSchema.safeParse(values);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new FeeTermsCommandError(`invalid or missing: ${fields.join(', ')}`);
  }
  const a = parsed.data;
  const chain = a.network.split(':')[0] ?? '';
  let amount: (minor: string) => TokenAmount;
  try {
    const token = settlementToken(a.asset, chain);
    amount = (minor) => tokenAmount(minor, token.asset, token.chain);
  } catch {
    throw new FeeTermsCommandError('the asset is not a settlement token on that network');
  }
  const minimum = amount(a.min ?? '0');
  const maximum = a.max === undefined ? null : amount(a.max);
  if (maximum !== null && maximum.amount < minimum.amount) {
    throw new FeeTermsCommandError('the maximum is below the minimum');
  }
  return {
    context: { principalId: a.principal, projectId: a.project },
    operator: a.operator,
    terms: {
      network: a.network,
      rateBps: Number(a['rate-bps']),
      minimum,
      maximum,
      ...(a.from === undefined ? {} : { validFrom: new Date(a.from) }),
      ...(a.reference === undefined ? {} : { reference: a.reference }),
    },
  };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  let command: FeeTermsCommand;
  try {
    command = parseFeeTermsCommand(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof FeeTermsCommandError)) throw error;
    process.stderr.write(`fees:record: ${error.message}\n`);
    process.exit(2);
  }
  const db = createDatabase(loadServiceDatabaseConfig(process.env));
  try {
    const written = await recordFeeTerms(db, command.context, command.terms, command.operator);
    process.stdout.write(
      `fees:record: wrote version ${String(written.version)} of ${written.network} ${written.minimum.asset} terms, from ${written.validFrom.toISOString()}\n`,
    );
  } finally {
    await db.close();
  }
}
