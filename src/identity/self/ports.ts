// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the Self flow is given: the identity rows and the delivery table, the
// alerts, and for sessions Self's own API. The database store is in
// store.ts; tests use the in-memory one.

import { z } from 'zod';

import type {
  NewIdentityProviderEvent,
  PendingIdentitySession,
  ProjectContext,
  RecipientIdentity,
  RecipientIdentityUpdate,
  RecipientStatus,
} from '../../db/index.js';
import type { SelfEnvironment, SelfFlowRules } from './config.js';

/** What happened to a genuine delivery. */
export type SelfWebhookResult = 'applied' | 'duplicate' | 'stale' | 'ignored';

export type ApplyOutcome =
  | { readonly result: 'duplicate' | 'ignored' | 'stale' }
  | { readonly result: 'applied'; readonly row: RecipientIdentity };

export interface ApplyResultInput {
  readonly event: NewIdentityProviderEvent;
  /** The change the result makes to the row as it is now, or null to leave it alone. */
  readonly decide: (row: RecipientIdentity) => RecipientIdentityUpdate | null;
}

export interface SelfIdentityStore {
  /** The tenant a Self row belongs to, found before any tenant is known. */
  tenantOf(identityId: string): Promise<ProjectContext | undefined>;
  /** The principal's verified row with this nullifier HMAC, in any of its projects. */
  verifiedByNullifier(
    tenant: ProjectContext,
    nullifierHmac: string,
  ): Promise<RecipientIdentity | undefined>;
  /**
   * Records the delivery and applies its change in one transaction. A
   * delivery whose key was recorded before is a duplicate and changes
   * nothing. Throws IdentityConflictError when the change would verify a
   * person already verified as another recipient of the principal.
   */
  applyResult(tenant: ProjectContext, input: ApplyResultInput): Promise<ApplyOutcome>;

  recipientStatus(
    tenant: ProjectContext,
    recipientId: string,
  ): Promise<RecipientStatus | undefined>;
  identity(tenant: ProjectContext, recipientId: string): Promise<RecipientIdentity | undefined>;
  /** The recipient's Self row, made pending now, or the one another call made first. */
  createIdentity(tenant: ProjectContext, recipientId: string): Promise<RecipientIdentity>;
  /** A new attempt: the row is pending again, with the session the recipient opens. */
  startAttempt(
    tenant: ProjectContext,
    identityId: string,
    session: PendingIdentitySession,
  ): Promise<void>;
}

export interface SelfAlerts {
  /** Operations: Self ran out of credits. Never shown to the recipient as their fault. */
  selfCreditsExhausted(e: {
    readonly environment: SelfEnvironment;
    readonly correlationId: string;
  }): void;
  /** The principal: a second recipient of theirs verified as the same person. */
  duplicatePerson(e: {
    readonly tenant: ProjectContext;
    readonly recipientId: string;
    readonly existingRecipientId: string;
  }): void;
}

export interface SelfSessionRequest {
  readonly environment: SelfEnvironment;
  readonly flowId: string;
  readonly flowVersion: string;
  readonly rules: SelfFlowRules;
  /** The identity row id, which Self sends back as external_uuid. */
  readonly externalUuid: string;
  readonly returnUrl: string;
  readonly ttlSeconds: number;
}

/**
 * Self's session API. Throws SelfCreditsExhaustedError when the account is
 * out of credits, and any other error for anything else.
 */
export interface SelfClient {
  createSession(
    req: SelfSessionRequest,
    opts: { readonly correlationId: string; readonly signal: AbortSignal },
  ): Promise<PendingIdentitySession>;
}

/**
 * The webhook body as far as UJIRA reads it. Anything else Self sends,
 * including the proof and the user context data, is dropped by the parse and
 * never stored; only a SHA-256 of the raw body is kept.
 */
export const selfWebhookSchema = z.object({
  type: z.literal('verification.completed'),
  environment: z.enum(['test', 'live']),
  flow_id: z.string().min(1).max(128),
  flow_version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  verification_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  external_uuid: z.uuid(),
  status: z.enum(['valid', 'invalid', 'error', 'expired']),
  nullifier: z.string().min(1).max(256).nullish(),
  error_code: z.string().max(64).nullish(),
  completed_at: z.int().min(0).max(32_503_680_000),
});

export type SelfWebhook = z.output<typeof selfWebhookSchema>;
