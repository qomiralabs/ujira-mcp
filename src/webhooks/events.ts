// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What a webhook can carry. The database writes every event, in the same
// transaction as the change it reports, from triggers on the payout, mandate
// and signing request tables, so no code path can move a payout without its
// event. This file names the types an endpoint may subscribe to and builds the
// body a receiver gets.
//
// The body is built from the stored event alone, with its keys in a fixed
// order, so a retry and a replay send the very same bytes under the same id.

/** One per payout status: the database names each event after the status it reached. */
export const PAYOUT_EVENT_TYPES = [
  'payout.queued',
  'payout.submitting',
  'payout.pending_approval',
  'payout.approved',
  'payout.settling',
  'payout.paid',
  'payout.partly_paid',
  'payout.needs_attention',
  'payout.blocked',
  'payout.rejected',
  'payout.cancelled',
  'payout.failed',
] as const;

/** A mandate made or attached, and each owner action once its transaction landed. */
export const MANDATE_EVENT_TYPES = [
  'mandate.created',
  'mandate.funded',
  'mandate.withdrawn',
  'mandate.recipients_allowed',
  'mandate.paused',
  'mandate.resumed',
  'mandate.revoked',
] as const;

export const WEBHOOK_EVENT_TYPES = [...PAYOUT_EVENT_TYPES, ...MANDATE_EVENT_TYPES] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/**
 * Sent to one endpoint when someone asks for a test. No endpoint subscribes to
 * it, so it never fans out on its own.
 */
export const TEST_EVENT_TYPE = 'webhook.test';

export function isWebhookEventType(value: string): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value);
}

/** An event as the outbox holds it. */
export interface StoredEvent {
  readonly id: string;
  readonly type: string;
  readonly payload: unknown;
  readonly createdAt: Date;
}

/**
 * The JSON a receiver gets. `id` is the event's own and never changes, so a
 * receiver that keeps the ids it handled can drop a retry or a replay.
 */
export function webhookBody(projectId: string, event: StoredEvent): string {
  return JSON.stringify({
    id: event.id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    projectId,
    data: event.payload ?? {},
  });
}
