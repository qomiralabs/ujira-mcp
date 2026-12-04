// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Self flow on Postgres. The tenant behind a result is found in an
// unscoped transaction through the one definer function made for it; every
// read and write after that runs under that tenant like any other request.
// The duplicate person check reads across the principal's projects, read
// only, and the unique index on verified nullifiers holds even when two
// results race past it.

import {
  audit,
  constraintViolation,
  identityProviderEvents,
  identityTenants,
  recipientIdentities,
  recipients,
  type Database,
  type RecipientIdentity,
} from '../../db/index.js';
import { IdentityConflictError } from './errors.js';
import type { SelfIdentityStore } from './ports.js';

const VERIFIED_NULLIFIER = 'recipient_identities_verified_nullifier';
const ONE_PER_PROVIDER = 'recipient_identities_per_provider';

export function databaseSelfStore(db: Database): SelfIdentityStore {
  return {
    tenantOf: (identityId) => db.unscoped((tx) => identityTenants.resolve(tx, identityId)),

    verifiedByNullifier: (tenant, nullifierHmac) =>
      db
        .principal(tenant, 'app')
        .transaction((tx) => recipientIdentities.verifiedByNullifier(tx, nullifierHmac)),

    applyResult: async (tenant, input) => {
      try {
        return await db.tenant(tenant).transaction(async (tx) => {
          // First, so a delivery seen before changes nothing, and two copies
          // of one delivery arriving together are applied once: the second
          // waits on the first's key and then finds it taken.
          if (!(await identityProviderEvents.record(tx, input.event))) {
            return { result: 'duplicate' } as const;
          }
          const row = await recipientIdentities.lock(tx, input.event.identityId);
          if (row?.provider !== 'self') return { result: 'ignored' } as const;
          const update = input.decide(row);
          if (update === null) return { result: 'stale' } as const;
          const changed = await recipientIdentities.update(tx, row.id, update);
          if (changed === undefined) return { result: 'ignored' } as const;
          if (changed.status !== 'pending') await recordOutcome(tx, changed);
          return { result: 'applied', row: changed } as const;
        });
      } catch (error) {
        const violation = constraintViolation(error);
        if (violation?.kind === 'unique' && violation.constraint === VERIFIED_NULLIFIER) {
          throw new IdentityConflictError({ cause: error });
        }
        throw error;
      }
    },

    recipientStatus: (tenant, recipientId) =>
      db.tenant(tenant).transaction(async (tx) => (await recipients.get(tx, recipientId))?.status),

    identity: (tenant, recipientId) =>
      db
        .tenant(tenant)
        .transaction((tx) => recipientIdentities.forRecipient(tx, recipientId, 'self')),

    createIdentity: async (tenant, recipientId) => {
      try {
        return await db
          .tenant(tenant)
          .transaction((tx) => recipientIdentities.create(tx, { recipientId, provider: 'self' }));
      } catch (error) {
        // Two starts at once: the other made the row, which is the one wanted.
        const violation = constraintViolation(error);
        if (violation?.kind !== 'unique' || violation.constraint !== ONE_PER_PROVIDER) throw error;
        const made = await db
          .tenant(tenant)
          .transaction((tx) => recipientIdentities.forRecipient(tx, recipientId, 'self'));
        if (made === undefined) throw error;
        return made;
      }
    },

    startAttempt: async (tenant, identityId, session) => {
      await db.tenant(tenant).transaction(async (tx) => {
        const row = await recipientIdentities.update(tx, identityId, {
          status: 'pending',
          assurance: 'none',
          expiresAt: null,
          failureReason: null,
          pendingSession: session,
        });
        if (row === undefined) return;
        await audit.record(tx, {
          action: 'identity.verification_started',
          actor: { kind: 'system' },
          metadata: { target_type: 'recipient', target_id: row.recipientId },
        });
      });
    },
  };
}

type Tx = Parameters<Parameters<Database['unscoped']>[0]>[0];

// The principal's record that a recipient's identity was decided, and how.
// Who the person is never goes in it.
async function recordOutcome(tx: Tx, row: RecipientIdentity): Promise<void> {
  await audit.record(tx, {
    action: 'identity.verification_completed',
    actor: { kind: 'system' },
    metadata: {
      target_type: 'recipient',
      target_id: row.recipientId,
      new_value: row.status,
      ...(row.failureReason === null ? {} : { reason_code: row.failureReason }),
    },
  });
}
