// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Self's result for a recipient arrives as a signed webhook, and only a
// signed webhook is trusted. From the result UJIRA keeps references, a status
// and an HMAC of the nullifier; the proof, the raw body and any personal
// value are never stored, only a SHA-256 of the body.
//
// A webhook is answered 200 whenever it was genuine, even when it changes
// nothing, so Self stops retrying it. Only a bad signature, a body that does
// not parse, or an event for another environment or flow is refused.
//
// Log lines carry the correlation id and a code. Never the body, a header,
// the nullifier or the verification id.

import { createHash, createHmac } from 'node:crypto';

import type { ProjectContext, RecipientIdentity, RecipientIdentityUpdate } from '../../db/index.js';
import { SELF_VERIFICATION_VALIDITY_MS, type SelfConfig } from './config.js';
import { IdentityConflictError } from './errors.js';
import {
  selfWebhookSchema,
  type ApplyOutcome,
  type SelfAlerts,
  type SelfIdentityStore,
  type SelfWebhook,
  type SelfWebhookResult,
} from './ports.js';
import type { SelfWebhookVerifier, WebhookHeaders } from './signature.js';

export const SELF_WEBHOOK_REFUSALS = [
  'WEBHOOK_SIGNATURE_INVALID',
  'WEBHOOK_PAYLOAD_INVALID',
  'WEBHOOK_REJECTED',
] as const;
export type SelfWebhookRefusal = (typeof SELF_WEBHOOK_REFUSALS)[number];

export type SelfWebhookAnswer =
  | { readonly ok: true; readonly result: SelfWebhookResult }
  | { readonly ok: false; readonly code: SelfWebhookRefusal };

export interface SelfWebhookRequest {
  readonly rawBody: Uint8Array;
  readonly headers: WebhookHeaders;
  readonly correlationId: string;
}

export interface SelfWebhookPorts {
  readonly store: SelfIdentityStore;
  readonly verifier: SelfWebhookVerifier;
  readonly alerts: SelfAlerts;
  readonly config: SelfConfig;
  /** At least 32 bytes, so the raw nullifier is never stored. */
  readonly nullifierKey: Uint8Array;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

export interface SelfWebhookHandler {
  handle(req: SelfWebhookRequest): Promise<SelfWebhookAnswer>;
}

// Outcomes that end a verification. A session that errored or lapsed never
// overrides one of them.
const FINAL: ReadonlySet<string> = new Set(['verified', 'rejected']);

const CREDITS_EXHAUSTED = 'SELF_CREDITS_EXHAUSTED';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseBody(rawBody: Uint8Array): SelfWebhook | null {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
  } catch {
    // The body is the provider's, and the parse error quotes it, so it goes
    // no further than this.
    return null;
  }
  const parsed = selfWebhookSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/**
 * The change a result makes to the row as it is, or null when it must not
 * touch it. `existing` is the principal's verified row with the same person,
 * if there is one.
 */
export function selfUpdateFor(
  row: RecipientIdentity,
  event: SelfWebhook,
  context: {
    readonly rawSha256: string;
    readonly nullifierHmac: string | null;
    readonly existing: RecipientIdentity | undefined;
  },
): RecipientIdentityUpdate | null {
  const completedAt = new Date(event.completed_at * 1000);
  // Out of order: an older result than the one already applied changes nothing.
  if (row.lastCheckedAt !== null && completedAt < row.lastCheckedAt) return null;
  const final = event.status === 'valid' || event.status === 'invalid';
  if (!final && FINAL.has(row.status)) return null;

  const base: RecipientIdentityUpdate = {
    providerRef: event.verification_id,
    providerStatus: event.status,
    flowRef: `${event.flow_id}@${event.flow_version}`,
    rawSha256: context.rawSha256,
    lastCheckedAt: completedAt,
    pendingSession: null,
  };
  const notVerified = { assurance: 'none', expiresAt: null } as const;
  switch (event.status) {
    case 'invalid':
      return {
        ...base,
        ...notVerified,
        status: 'rejected',
        failureReason: 'invalid',
        nullifierHmac: null,
      };
    case 'expired':
      return { ...base, ...notVerified, status: 'pending', failureReason: 'session_expired' };
    case 'error':
      return {
        ...base,
        ...notVerified,
        status: 'pending',
        failureReason:
          event.error_code === CREDITS_EXHAUSTED ? 'provider_unavailable' : 'provider_error',
      };
    case 'valid':
      break;
  }
  const hmac = context.nullifierHmac ?? '';
  if (context.existing !== undefined && context.existing.id !== row.id) {
    return {
      ...base,
      ...notVerified,
      status: 'rejected',
      failureReason: 'duplicate_person',
      nullifierHmac: hmac,
    };
  }
  return {
    ...base,
    status: 'verified',
    assurance: 'document_zk',
    nullifierHmac: hmac,
    failureReason: null,
    expiresAt: new Date(completedAt.getTime() + SELF_VERIFICATION_VALIDITY_MS),
  };
}

export function createSelfWebhook(ports: SelfWebhookPorts): SelfWebhookHandler {
  const { config, store } = ports;
  if (ports.nullifierKey.length < 32) {
    throw new RangeError('the nullifier key must be at least 32 bytes');
  }
  const now = ports.now ?? (() => new Date());
  const log = ports.log ?? (() => undefined);
  const providerAccount = `${config.environment}:${config.flowId}`;
  const nullifierHmac = (nullifier: string): string =>
    createHmac('sha256', ports.nullifierKey).update(nullifier, 'utf8').digest('hex');

  async function apply(
    tenant: ProjectContext,
    event: SelfWebhook,
    rawSha256: string,
    hmac: string | null,
    existing: RecipientIdentity | undefined,
  ): Promise<ApplyOutcome> {
    return store.applyResult(tenant, {
      event: {
        identityId: event.external_uuid,
        provider: 'self',
        providerAccount,
        eventKey: `${event.verification_id}-completed`,
        rawSha256,
      },
      decide: (row) => selfUpdateFor(row, event, { rawSha256, nullifierHmac: hmac, existing }),
    });
  }

  return {
    async handle(req) {
      const nowSeconds = Math.floor(now().getTime() / 1000);
      const signature = ports.verifier.verify(req.rawBody, req.headers, nowSeconds);
      if (!signature.ok) {
        log(
          `event=self_webhook_refused correlationId=${req.correlationId} reason=${signature.reason}`,
        );
        return { ok: false, code: 'WEBHOOK_SIGNATURE_INVALID' };
      }
      const event = parseBody(req.rawBody);
      if (event === null || (event.status === 'valid' && (event.nullifier ?? '') === '')) {
        log(`event=self_webhook_refused correlationId=${req.correlationId} reason=payload`);
        return { ok: false, code: 'WEBHOOK_PAYLOAD_INVALID' };
      }
      if (event.environment !== config.environment || event.flow_id !== config.flowId) {
        log(`event=self_webhook_refused correlationId=${req.correlationId} reason=flow`);
        return { ok: false, code: 'WEBHOOK_REJECTED' };
      }

      // An unknown row takes nothing from the event, and with no tenant there
      // is nowhere to record it; a retry finds nothing either.
      const tenant = await store.tenantOf(event.external_uuid);
      if (tenant === undefined) return { ok: true, result: 'ignored' };

      const rawSha256 = sha256Hex(req.rawBody);
      const hmac =
        event.status === 'valid' && event.nullifier != null ? nullifierHmac(event.nullifier) : null;
      let existing = hmac === null ? undefined : await store.verifiedByNullifier(tenant, hmac);
      let outcome: ApplyOutcome;
      let raced = false;
      try {
        outcome = await apply(tenant, event, rawSha256, hmac, existing);
      } catch (error) {
        // Another delivery verified the same person as another recipient
        // between the check and the write, and the unique index caught it.
        // The whole write rolled back, so it is applied again knowing who won.
        if (!(error instanceof IdentityConflictError) || hmac === null) throw error;
        raced = true;
        existing = await store.verifiedByNullifier(tenant, hmac);
        outcome = await apply(tenant, event, rawSha256, hmac, existing);
      }

      if (outcome.result !== 'duplicate' && event.error_code === CREDITS_EXHAUSTED) {
        ports.alerts.selfCreditsExhausted({
          environment: config.environment,
          correlationId: req.correlationId,
        });
      }
      if (
        outcome.result === 'applied' &&
        outcome.row.failureReason === 'duplicate_person' &&
        existing !== undefined
      ) {
        ports.alerts.duplicatePerson({
          tenant,
          recipientId: outcome.row.recipientId,
          existingRecipientId: existing.recipientId,
        });
      }
      log(
        `event=self_webhook_${outcome.result} correlationId=${req.correlationId}${raced ? ' raced=true' : ''}`,
      );
      return { ok: true, result: outcome.result };
    },
  };
}
