// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What an identity provider said about a recipient, the provider deliveries
// already applied, and the one lookup that finds the tenant behind a
// provider's result before any tenant is known. As everywhere, no tenant
// method takes a tenant id: the transaction's context is the only tenant any
// query here runs under.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { PageRequestError } from './page.js';
import { bytesHex32, hex32Bytes, RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

export const IDENTITY_PROVIDERS = ['self'] as const;
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];

export const IDENTITY_STATUSES = ['pending', 'verified', 'rejected'] as const;
export type IdentityStatus = (typeof IDENTITY_STATUSES)[number];

export const IDENTITY_ASSURANCES = ['none', 'document_zk'] as const;
export type IdentityAssurance = (typeof IDENTITY_ASSURANCES)[number];

export const IDENTITY_FAILURE_REASONS = [
  'invalid',
  'session_expired',
  'provider_error',
  'provider_unavailable',
  'duplicate_person',
] as const;
export type IdentityFailureReason = (typeof IDENTITY_FAILURE_REASONS)[number];

export const PROVIDER_RESULT_STATUSES = ['valid', 'invalid', 'error', 'expired'] as const;
export type ProviderResultStatus = (typeof PROVIDER_RESULT_STATUSES)[number];

/** As many recipients as one page of a list reads at once. */
export const MAX_IDENTITY_RECIPIENTS_PER_READ = 100;

export interface PendingIdentitySession {
  readonly sessionId: string;
  // The provider's page the recipient opens. It carries no personal data.
  readonly url: string;
  readonly expiresAt: Date;
}

export interface RecipientIdentity {
  readonly id: string;
  readonly projectId: string;
  readonly recipientId: string;
  readonly provider: IdentityProvider;
  readonly status: IdentityStatus;
  readonly assurance: IdentityAssurance;
  readonly expiresAt: Date | null;
  readonly providerRef: string | null;
  readonly providerStatus: ProviderResultStatus | null;
  readonly flowRef: string | null;
  // 64 lowercase hex digits. The nullifier itself is never stored.
  readonly nullifierHmac: string | null;
  readonly pendingSession: PendingIdentitySession | null;
  readonly failureReason: IdentityFailureReason | null;
  // SHA-256 of the last result's raw body, as 64 lowercase hex digits.
  readonly rawSha256: string | null;
  readonly lastCheckedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What a result may change. A field left out is left as it is. */
export interface RecipientIdentityUpdate {
  readonly status?: IdentityStatus;
  readonly assurance?: IdentityAssurance;
  readonly expiresAt?: Date | null;
  readonly providerRef?: string | null;
  readonly providerStatus?: ProviderResultStatus | null;
  readonly flowRef?: string | null;
  readonly nullifierHmac?: string | null;
  readonly pendingSession?: PendingIdentitySession | null;
  readonly failureReason?: IdentityFailureReason | null;
  readonly rawSha256?: string | null;
  readonly lastCheckedAt?: Date | null;
}

export interface NewIdentityProviderEvent {
  readonly identityId: string;
  readonly provider: IdentityProvider;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly rawSha256: string;
}

export interface IdentityProviderEvent extends NewIdentityProviderEvent {
  readonly id: string;
  readonly projectId: string;
  readonly receivedAt: Date;
}

/** The tenant a provider's result belongs to, found before any tenant is known. */
export interface IdentityTenant {
  readonly principalId: string;
  readonly projectId: string;
}

const columns = [
  'id',
  'project_id',
  'recipient_id',
  'provider',
  'status',
  'assurance',
  'expires_at',
  'provider_ref',
  'provider_status',
  'flow_ref',
  'nullifier_hmac',
  'pending_session_id',
  'pending_session_url',
  'pending_session_expires_at',
  'failure_reason',
  'raw_sha256',
  'last_checked_at',
  'created_at',
  'updated_at',
] as const;

interface Row {
  id: string;
  project_id: string;
  recipient_id: string;
  provider: string;
  status: string;
  assurance: string;
  expires_at: Date | null;
  provider_ref: string | null;
  provider_status: string | null;
  flow_ref: string | null;
  nullifier_hmac: Buffer | null;
  pending_session_id: string | null;
  pending_session_url: string | null;
  pending_session_expires_at: Date | null;
  failure_reason: string | null;
  raw_sha256: Buffer | null;
  last_checked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

// A value the database's checks let through but this code does not know is a
// migration ahead of the code, and is said so rather than passed on as typed.
function known<T extends string>(list: readonly T[], value: string, what: string): T {
  if (!(list as readonly string[]).includes(value)) {
    throw new Error(`a recipient identity row holds a ${what} this code does not know`);
  }
  return value as T;
}

function knownOrNull<T extends string>(list: readonly T[], value: string | null, what: string) {
  return value === null ? null : known(list, value, what);
}

function toIdentity(row: Row): RecipientIdentity {
  return {
    id: row.id,
    projectId: row.project_id,
    recipientId: row.recipient_id,
    provider: known(IDENTITY_PROVIDERS, row.provider, 'provider'),
    status: known(IDENTITY_STATUSES, row.status, 'status'),
    assurance: known(IDENTITY_ASSURANCES, row.assurance, 'assurance'),
    expiresAt: row.expires_at,
    providerRef: row.provider_ref,
    providerStatus: knownOrNull(PROVIDER_RESULT_STATUSES, row.provider_status, 'provider status'),
    flowRef: row.flow_ref,
    nullifierHmac: row.nullifier_hmac === null ? null : bytesHex32(row.nullifier_hmac),
    pendingSession:
      row.pending_session_id === null ||
      row.pending_session_url === null ||
      row.pending_session_expires_at === null
        ? null
        : {
            sessionId: row.pending_session_id,
            url: row.pending_session_url,
            expiresAt: row.pending_session_expires_at,
          },
    failureReason: knownOrNull(IDENTITY_FAILURE_REASONS, row.failure_reason, 'failure reason'),
    rawSha256: row.raw_sha256 === null ? null : bytesHex32(row.raw_sha256),
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hexOrNull(value: string | null, field: string): Buffer | null {
  return value === null ? null : hex32Bytes(value, field);
}

// Only the fields the update names, so a result that says nothing about a
// column leaves it as it is.
function setOf(patch: RecipientIdentityUpdate) {
  return {
    ...(patch.status === undefined ? {} : { status: patch.status }),
    ...(patch.assurance === undefined ? {} : { assurance: patch.assurance }),
    ...(patch.expiresAt === undefined ? {} : { expires_at: patch.expiresAt }),
    ...(patch.providerRef === undefined ? {} : { provider_ref: patch.providerRef }),
    ...(patch.providerStatus === undefined ? {} : { provider_status: patch.providerStatus }),
    ...(patch.flowRef === undefined ? {} : { flow_ref: patch.flowRef }),
    ...(patch.nullifierHmac === undefined
      ? {}
      : { nullifier_hmac: hexOrNull(patch.nullifierHmac, 'nullifierHmac') }),
    ...(patch.pendingSession === undefined
      ? {}
      : {
          pending_session_id: patch.pendingSession?.sessionId ?? null,
          pending_session_url: patch.pendingSession?.url ?? null,
          pending_session_expires_at: patch.pendingSession?.expiresAt ?? null,
        }),
    ...(patch.failureReason === undefined ? {} : { failure_reason: patch.failureReason }),
    ...(patch.rawSha256 === undefined
      ? {}
      : { raw_sha256: hexOrNull(patch.rawSha256, 'rawSha256') }),
    ...(patch.lastCheckedAt === undefined ? {} : { last_checked_at: patch.lastCheckedAt }),
  };
}

export const recipientIdentities = {
  // Pending, with nothing from the provider yet. A recipient outside the
  // transaction's project fails its key, 23503; a second row for the same
  // recipient and provider fails recipient_identities_per_provider, 23505.
  create: async (
    db: Tx,
    input: { readonly recipientId: string; readonly provider: IdentityProvider },
  ): Promise<RecipientIdentity> => {
    const row = await db
      .insertInto('ujira.recipient_identities')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        recipient_id: input.recipientId,
        provider: input.provider,
      })
      .returning(columns)
      .executeTakeFirstOrThrow();
    return toIdentity(row);
  },

  get: async (db: Tx, id: string): Promise<RecipientIdentity | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_identities')
      .select(columns)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toIdentity(row);
  },

  // The row, locked until the transaction ends, so two results for it are
  // applied one after the other and each sees what the last one wrote.
  lock: async (db: Tx, id: string): Promise<RecipientIdentity | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_identities')
      .select(columns)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    return row === undefined ? undefined : toIdentity(row);
  },

  forRecipient: async (
    db: Tx,
    recipientId: string,
    provider: IdentityProvider,
  ): Promise<RecipientIdentity | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_identities')
      .select(columns)
      .where('recipient_id', '=', recipientId)
      .where('provider', '=', provider)
      .executeTakeFirst();
    return row === undefined ? undefined : toIdentity(row);
  },

  // Every row of the given recipients, for a page of a list.
  forRecipients: async (db: Tx, recipientIds: readonly string[]): Promise<RecipientIdentity[]> => {
    if (recipientIds.length === 0) return [];
    if (recipientIds.length > MAX_IDENTITY_RECIPIENTS_PER_READ) {
      throw new PageRequestError(
        `ask for at most ${String(MAX_IDENTITY_RECIPIENTS_PER_READ)} recipients at a time`,
      );
    }
    const rows = await db
      .selectFrom('ujira.recipient_identities')
      .select(columns)
      .where('recipient_id', 'in', [...recipientIds])
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map(toIdentity);
  },

  // The row after the change, or undefined when the transaction's project has
  // no such row. A second verified row with the same nullifier under one
  // principal fails recipient_identities_verified_nullifier, 23505.
  update: async (
    db: Tx,
    id: string,
    patch: RecipientIdentityUpdate,
  ): Promise<RecipientIdentity | undefined> => {
    const set = setOf(patch);
    if (Object.keys(set).length === 0) throw new RepositoryInputError('patch');
    const row = await db
      .updateTable('ujira.recipient_identities')
      .set(set)
      .where('id', '=', id)
      .returning(columns)
      .executeTakeFirst();
    return row === undefined ? undefined : toIdentity(row);
  },

  // The verified row holding this nullifier HMAC. Under db.principal() that is
  // any of the principal's projects, which is how one person verified as two
  // recipients is found; under one project, that project only.
  verifiedByNullifier: async (
    db: Tx,
    nullifierHmac: string,
  ): Promise<RecipientIdentity | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_identities')
      .select(columns)
      .where('status', '=', 'verified')
      .where('nullifier_hmac', '=', hex32Bytes(nullifierHmac, 'nullifierHmac'))
      .executeTakeFirst();
    return row === undefined ? undefined : toIdentity(row);
  },
};

const eventColumns = [
  'id',
  'project_id',
  'identity_id',
  'provider',
  'provider_account',
  'event_key',
  'raw_sha256',
  'received_at',
] as const;

export const identityProviderEvents = {
  // True when this call recorded the delivery; false when a delivery with the
  // same key, under any tenant, was recorded first. An identity outside the
  // transaction's project fails its key, 23503.
  record: async (db: Tx, input: NewIdentityProviderEvent): Promise<boolean> => {
    const row = await db
      .insertInto('ujira.identity_provider_events')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        identity_id: input.identityId,
        provider: input.provider,
        provider_account: input.providerAccount,
        event_key: input.eventKey,
        raw_sha256: hex32Bytes(input.rawSha256, 'rawSha256'),
      })
      .onConflict((conflict) =>
        conflict.columns(['provider', 'provider_account', 'event_key']).doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    return row !== undefined;
  },

  // Oldest first, for support and for tests.
  forIdentity: async (db: Tx, identityId: string): Promise<IdentityProviderEvent[]> => {
    const rows = await db
      .selectFrom('ujira.identity_provider_events')
      .select(eventColumns)
      .where('identity_id', '=', identityId)
      .orderBy('received_at')
      .orderBy('id')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      identityId: row.identity_id,
      provider: known(IDENTITY_PROVIDERS, row.provider, 'provider'),
      providerAccount: row.provider_account,
      eventKey: row.event_key,
      rawSha256: bytesHex32(row.raw_sha256),
      receivedAt: row.received_at,
    }));
  },
};

// The lookup, inside db.unscoped(), since a provider's result names a row and
// no tenant.
export const identityTenants = {
  resolve: async (db: Tx, identityId: string): Promise<IdentityTenant | undefined> => {
    const result = await sql<{ principal_id: string; project_id: string }>`
      select principal_id, project_id from ujira.recipient_identity_resolve(${identityId}::uuid)
    `.execute(db);
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : { principalId: row.principal_id, projectId: row.project_id };
  },
};
