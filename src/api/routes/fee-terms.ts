// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// GET /v1/fee-terms: the take rate this project pays, every version of it.
//
// Read only. Fee terms are agreed with UJIRA and written by its operators
// through their own audited command, so no credential a principal holds, key
// or session, can set its own rate, and there is no write route here.

import { z } from 'zod';

import type { ProjectContext } from '../../db/index.js';
import type { FeeTerms } from '../../payouts/fees.js';
import type { Authenticate } from '../authenticate.js';
import { defineRoute, type Route } from '../route.js';

export interface FeeTermsReader {
  // Newest version of each token first.
  list(context: ProjectContext): Promise<readonly FeeTerms[]>;
}

export interface FeeTermsRouteOptions {
  readonly terms: FeeTermsReader;
  readonly authenticate: Authenticate;
  readonly now?: () => Date;
}

const amountOut = z
  .object({ amount: z.string(), asset: z.string(), network: z.string(), scale: z.int() })
  .strict();

export const feeTermsSchema = z
  .object({
    id: z.uuid(),
    version: z.int().min(1),
    network: z.string(),
    rateBps: z.int().min(0).max(100),
    // Per payout, in the token's minor units.
    minimum: amountOut,
    maximum: amountOut.nullable(),
    validFrom: z.iso.datetime(),
    // True for the version new payouts in this token are charged under now.
    current: z.boolean(),
  })
  .strict();

function amountWire(amount: FeeTerms['minimum'], network: string): z.input<typeof amountOut> {
  return { amount: amount.amount.toString(), asset: amount.asset, network, scale: amount.scale };
}

/**
 * Each version as the wire shows it. The current one per token is the newest
 * that has started; a version not started yet is listed but not current.
 */
export function feeTermsWire(
  list: readonly FeeTerms[],
  now: Date,
): z.input<typeof feeTermsSchema>[] {
  const current = new Map<string, FeeTerms>();
  for (const terms of list) {
    if (terms.validFrom.getTime() > now.getTime()) continue;
    const key = `${terms.network}|${terms.minimum.asset}`;
    const seen = current.get(key);
    if (seen === undefined || terms.version > seen.version) current.set(key, terms);
  }
  const currentIds = new Set([...current.values()].map((terms) => terms.id));
  return list.map((terms) => ({
    id: terms.id,
    version: terms.version,
    network: terms.network,
    rateBps: terms.rateBps,
    minimum: amountWire(terms.minimum, terms.network),
    maximum: terms.maximum === null ? null : amountWire(terms.maximum, terms.network),
    validFrom: terms.validFrom.toISOString(),
    current: currentIds.has(terms.id),
  }));
}

export function feeTermsRoutes(o: FeeTermsRouteOptions): Route[] {
  const reader = o.authenticate({ scope: 'payouts:read' });
  const now = o.now ?? (() => new Date());

  const list = defineRoute({
    method: 'get',
    path: '/v1/fee-terms',
    operationId: 'listFeeTerms',
    summary: "The project's fee terms",
    description:
      "Every version of the take rate this project pays, newest of each token first, at most 100. A payout is charged under the current version when it is quoted or created and keeps it: a new version applies only to payouts after it. The fee is the rate of the payout's amount rounded down, raised to the minimum, lowered to the maximum, and never above the mandate's own fee cap. With no terms a payout carries no fee. Terms are set by UJIRA, not through this API.",
    tags: ['payouts'],
    response: z.object({ items: z.array(feeTermsSchema) }).strict(),
    errors: [
      'TOKEN_MALFORMED',
      'TOKEN_INVALID',
      'TOKEN_ENVIRONMENT_MISMATCH',
      'SESSION_INVALID',
      'FORBIDDEN',
      'DB_UNAVAILABLE',
    ],
    handler: async (_input, c) => {
      const caller = await reader(c);
      const tenant = { principalId: caller.principalId, projectId: caller.projectId };
      return { items: feeTermsWire(await o.terms.list(tenant), now()) };
    },
  });

  return [list];
}
