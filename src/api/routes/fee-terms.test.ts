// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { ProjectContext } from '../../db/index.js';
import { tokenAmount } from '../../money/index.js';
import type { FeeTerms } from '../../payouts/fees.js';
import { createV1App } from '../app.js';
import type { Access, Authenticate, Caller } from '../authenticate.js';
import { feeTermsRoutes, feeTermsWire } from './fee-terms.js';

const TENANT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const NOW = new Date('2026-12-04T12:00:00.000Z');
const NET = 'stellar:pubnet';
const usdc = (minor: bigint) => tokenAmount(minor, 'USDC', 'stellar');

function terms(version: number, over: Partial<FeeTerms> = {}): FeeTerms {
  return {
    id: randomUUID(),
    version,
    network: NET,
    rateBps: 90,
    minimum: usdc(0n),
    maximum: null,
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    ...over,
  };
}

describe('feeTermsWire', () => {
  it('marks the newest started version of each token current, and a future one not', () => {
    const future = terms(3, { rateBps: 70, validFrom: new Date('2027-01-01T00:00:00.000Z') });
    const now = terms(2, { rateBps: 80, maximum: usdc(50_000_000n) });
    const old = terms(1);
    const wire = feeTermsWire([future, now, old], NOW);
    expect(wire.map((t) => [t.version, t.current])).toEqual([
      [3, false],
      [2, true],
      [1, false],
    ]);
    expect(wire[1]).toEqual({
      id: now.id,
      version: 2,
      network: NET,
      rateBps: 80,
      minimum: { amount: '0', asset: 'USDC', network: NET, scale: 7 },
      maximum: { amount: '50000000', asset: 'USDC', network: NET, scale: 7 },
      validFrom: '2026-12-01T00:00:00.000Z',
      current: true,
    });
  });
});

describe('GET /v1/fee-terms', () => {
  it("reads the caller's project only, with payouts:read, and offers no write", async () => {
    const asked: ProjectContext[] = [];
    const scopes: string[] = [];
    const authenticate = ((access: Access) => () => {
      scopes.push('scope' in access ? access.scope : access.permission);
      return Promise.resolve({
        kind: 'key',
        ...TENANT,
        tokenId: randomUUID(),
        scopes: [],
      } satisfies Caller);
    }) as unknown as Authenticate;
    const { app } = createV1App({
      routes: feeTermsRoutes({
        terms: {
          list: (context) => {
            asked.push(context);
            return Promise.resolve([terms(1)]);
          },
        },
        authenticate,
        now: () => NOW,
      }),
    });
    const answer = await app.request('/v1/fee-terms');
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { items: { version: number; current: boolean }[] };
    expect(body.items).toMatchObject([{ version: 1, current: true }]);
    expect(scopes).toEqual(['payouts:read']);
    expect(asked).toEqual([{ principalId: TENANT.principalId, projectId: TENANT.projectId }]);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const write = await app.request('/v1/fee-terms', { method });
      expect(write.status, method).not.toBe(200);
      expect(write.status, method).not.toBe(201);
    }
    expect(asked).toHaveLength(1);
  });
});
