// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Fee terms on the repositories: the read every principal has, and the one
// write, which only the operator's command makes. Each call is one tenant
// transaction under the project the terms belong to, so terms can only ever
// be read or written for that project.

import {
  audit,
  feeTerms,
  type Database,
  type NewFeeTerms,
  type ProjectContext,
} from '../db/index.js';
import type { FeeTermsReader } from '../api/routes/fee-terms.js';
import { toDecimalString } from '../money/index.js';
import type { FeeTerms } from './fees.js';

export function databaseFeeTermsReader(db: Database): FeeTermsReader {
  return {
    list: (context) => db.tenant(context).transaction((tx) => feeTerms.list(tx)),
  };
}

function summary(terms: FeeTerms | undefined): string | null {
  if (terms === undefined) return null;
  const max = terms.maximum === null ? 'none' : toDecimalString(terms.maximum);
  return `v${String(terms.version)} ${String(terms.rateBps)}bps min ${toDecimalString(terms.minimum)} max ${max}`;
}

/**
 * Writes the next version of a project's terms and its audit entry in one
 * transaction, so a change is never made without its record. `operator`
 * names the UJIRA operator by an id, never by who they are.
 */
export async function recordFeeTerms(
  db: Database,
  context: ProjectContext,
  input: NewFeeTerms,
  operator: string,
): Promise<FeeTerms> {
  return db.tenant(context).transaction(async (tx) => {
    const before = await feeTerms.current(tx, input.network, input.minimum.asset);
    const written = await feeTerms.record(tx, input);
    await audit.record(tx, {
      action: 'fee_terms.recorded',
      actor: { kind: 'system' },
      metadata: {
        setting: `fee_terms:${written.network}:${written.minimum.asset}`,
        old_value: summary(before),
        new_value: summary(written),
        target_id: written.id,
        reason_code: `operator:${operator}`,
      },
    });
    return written;
  });
}
