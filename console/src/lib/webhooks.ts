// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the webhooks section shows and checks before it asks the server: the
// events an endpoint can take, in words, and a first look at the address. The
// server checks the address again, and resolves it, so this only saves a trip.

export interface WebhookEventChoice {
  readonly type: string;
  readonly label: string;
}

export interface WebhookEventArea {
  readonly area: string;
  /** One short line saying what the group covers. */
  readonly about: string;
  readonly events: readonly WebhookEventChoice[];
}

export const WEBHOOK_EVENT_AREAS: readonly WebhookEventArea[] = [
  {
    area: 'Payouts',
    about: 'Each time a payout moves on.',
    events: [
      { type: 'payout.queued', label: 'Asked for' },
      { type: 'payout.submitting', label: 'Sending' },
      { type: 'payout.pending_approval', label: 'Waiting for approval' },
      { type: 'payout.approved', label: 'Approved' },
      { type: 'payout.settling', label: 'Settling' },
      { type: 'payout.paid', label: 'Paid' },
      { type: 'payout.partly_paid', label: 'Partly paid' },
      { type: 'payout.needs_attention', label: 'Needs attention' },
      { type: 'payout.blocked', label: 'Blocked' },
      { type: 'payout.rejected', label: 'Rejected' },
      { type: 'payout.cancelled', label: 'Cancelled' },
      { type: 'payout.failed', label: 'Failed' },
    ],
  },
  {
    area: 'Mandates',
    about: 'When a mandate is made, or its owner changes it.',
    events: [
      { type: 'mandate.created', label: 'Created' },
      { type: 'mandate.funded', label: 'Funded' },
      { type: 'mandate.withdrawn', label: 'Withdrawn from' },
      { type: 'mandate.recipients_allowed', label: 'Recipients allowed' },
      { type: 'mandate.paused', label: 'Paused' },
      { type: 'mandate.resumed', label: 'Resumed' },
      { type: 'mandate.revoked', label: 'Revoked' },
    ],
  },
];

export const WEBHOOK_EVENT_TYPES: readonly string[] = WEBHOOK_EVENT_AREAS.flatMap((a) =>
  a.events.map((e) => e.type),
);

/** What most integrations want first: the end of each payout. */
export const DEFAULT_WEBHOOK_EVENTS: readonly string[] = [
  'payout.paid',
  'payout.failed',
  'payout.blocked',
  'payout.needs_attention',
];

export const WEBHOOK_LIMIT = 10;

const URL_MAX = 2048;

/** A first look at the address: https, no password in it, a host with a dot. */
export function checkWebhookUrl(raw: string): { url: string } | { error: string } {
  const value = raw.trim();
  if (value === '') return { error: 'Enter the address your server listens on.' };
  if (value.length > URL_MAX) return { error: 'That address is too long.' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { error: 'That is not a web address.' };
  }
  if (url.protocol !== 'https:') return { error: 'Use an https address.' };
  if (url.username !== '' || url.password !== '') {
    return { error: 'Leave the user name and password out of the address.' };
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) {
    return { error: 'Use an address on the public internet.' };
  }
  return { url: url.href };
}

/** The word for an event type, or the type itself for one the console does not know. */
export function eventLabel(type: string): string {
  if (type === 'webhook.test') return 'Test event';
  for (const area of WEBHOOK_EVENT_AREAS) {
    const found = area.events.find((e) => e.type === type);
    if (found !== undefined) return `${area.area.slice(0, -1)} ${found.label.toLowerCase()}`;
  }
  return type;
}

export type DeliveryTone = 'paid' | 'waiting' | 'blocked' | 'neutral';

/** How a delivery stands, in a word, with the tone of its pill. */
export function deliveryState(status: string): { label: string; tone: DeliveryTone } {
  switch (status) {
    case 'succeeded':
      return { label: 'Delivered', tone: 'paid' };
    case 'pending':
    case 'queued':
      return { label: 'Sending', tone: 'waiting' };
    case 'dead_letter':
      return { label: 'Gave up', tone: 'blocked' };
    case 'cancelled':
      return { label: 'Called off', tone: 'neutral' };
    default:
      return { label: status, tone: 'neutral' };
  }
}

/** Whether a delivery can be sent again now: it finished, one way or another. */
export function canReplay(status: string): boolean {
  return status === 'succeeded' || status === 'dead_letter' || status === 'cancelled';
}

/** The delivery filters, each with what it shows. */
export const DELIVERY_FILTERS: readonly { value: string; label: string }[] = [
  { value: '', label: 'All deliveries' },
  { value: 'dead_letter', label: 'Gave up after every retry' },
  { value: 'succeeded', label: 'Delivered' },
  { value: 'queued', label: 'Sending now' },
  { value: 'cancelled', label: 'Called off' },
];
