// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import {
  WEBHOOK_EVENT_TYPES,
  canReplay,
  checkWebhookUrl,
  deliveryState,
  eventLabel,
} from './webhooks';

describe('the webhook address check', () => {
  it('takes an https address on a public host', () => {
    expect(checkWebhookUrl(' https://hooks.example.com/ujira ')).toEqual({
      url: 'https://hooks.example.com/ujira',
    });
  });

  it.each([
    ['', 'Enter the address your server listens on.'],
    ['not a url', 'That is not a web address.'],
    ['http://hooks.example.com/', 'Use an https address.'],
    ['https://user:pw@hooks.example.com/', 'Leave the user name and password out of the address.'],
    ['https://localhost/', 'Use an address on the public internet.'],
    ['https://intranet/', 'Use an address on the public internet.'],
  ])('refuses %j', (raw, error) => {
    expect(checkWebhookUrl(raw)).toEqual({ error });
  });
});

describe('webhook words', () => {
  it('names every event type the server sends', () => {
    expect(WEBHOOK_EVENT_TYPES).toHaveLength(19);
    expect(eventLabel('payout.paid')).toBe('Payout paid');
    expect(eventLabel('mandate.paused')).toBe('Mandate paused');
    expect(eventLabel('webhook.test')).toBe('Test event');
    expect(eventLabel('payout.someday')).toBe('payout.someday');
  });

  it('says how a delivery stands, and lets only a finished one be sent again', () => {
    expect(deliveryState('succeeded')).toEqual({ label: 'Delivered', tone: 'paid' });
    expect(deliveryState('dead_letter')).toEqual({ label: 'Gave up', tone: 'blocked' });
    expect(deliveryState('queued').tone).toBe('waiting');
    expect(canReplay('dead_letter')).toBe(true);
    expect(canReplay('queued')).toBe(false);
  });
});
