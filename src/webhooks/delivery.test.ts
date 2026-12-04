// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// webhook.deliver against a store held in memory and a sender that records
// what it was asked to send: what is signed, what is recorded per attempt,
// when the queue is told to try again, and when it is told to stop.

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type {
  ProjectContext,
  QueuedJob,
  WebhookAttemptOutcome,
  WebhookDeliveryTarget,
  WebhookSigningSecrets,
} from '../db/index.js';
import { createSealer } from '../keys/sealer.js';
import { webhookDeliveryHandler, type DeliveryStore } from './delivery.js';
import { newSigningSecret } from './secrets.js';
import type { DeliveryRequest, SendResult, WebhookSender } from './sender.js';
import { verifyWebhookSignature } from './signing.js';

const TENANT: ProjectContext = { principalId: randomUUID(), projectId: randomUUID() };
const sealer = createSealer(randomBytes(32).toString('base64'));
const NOW = Date.parse('2026-12-04T10:00:00Z');

interface World {
  readonly store: DeliveryStore;
  readonly outcomes: WebhookAttemptOutcome[];
  readonly cancelled: string[];
  readonly secret: string;
  readonly dispatchId: string;
  readonly eventId: string;
  target: WebhookDeliveryTarget;
  secrets: WebhookSigningSecrets | undefined;
}

function world(over: Partial<WebhookDeliveryTarget> = {}): World {
  const endpointId = randomUUID();
  const dispatchId = randomUUID();
  const eventId = randomUUID();
  const made = newSigningSecret(sealer, TENANT, endpointId);
  const outcomes: WebhookAttemptOutcome[] = [];
  const cancelled: string[] = [];
  const w: World = {
    outcomes,
    cancelled,
    secret: made.secret,
    dispatchId,
    eventId,
    target: {
      dispatch: {
        id: dispatchId,
        endpointId,
        eventId,
        eventType: 'payout.paid',
        status: 'queued',
        attempts: 0,
        lastResponseStatus: null,
        lastErrorCode: null,
        lastAttemptAt: null,
        createdAt: new Date(NOW),
        updatedAt: new Date(NOW),
      },
      url: 'https://hooks.example.com/ujira',
      endpointStatus: 'enabled',
      endpointDeleted: false,
      event: {
        id: eventId,
        type: 'payout.paid',
        payload: { payoutId: 'p1', status: 'paid' },
        createdAt: new Date(NOW - 1000),
      },
      ...over,
    },
    secrets: { endpointId, current: made.sealed, previous: null },
    store: {
      target: (context, id) => {
        expect(context).toEqual(TENANT);
        return Promise.resolve(
          id === dispatchId ? { target: w.target, secrets: w.secrets } : undefined,
        );
      },
      record: (context, id, outcome) => {
        expect(context).toEqual(TENANT);
        expect(id).toBe(dispatchId);
        outcomes.push(outcome);
        const attempt = w.target.dispatch.attempts + 1;
        w.target = {
          ...w.target,
          dispatch: {
            ...w.target.dispatch,
            attempts: attempt,
            status:
              outcome.status === 'failed'
                ? 'queued'
                : outcome.status === 'succeeded'
                  ? 'succeeded'
                  : 'dead_letter',
          },
        };
        return Promise.resolve(attempt);
      },
      cancel: (_context, id, code) => {
        cancelled.push(`${id}:${code}`);
        return Promise.resolve(true);
      },
    },
  };
  return w;
}

function recordingSender(answers: SendResult[]) {
  const sent: DeliveryRequest[] = [];
  const sender: WebhookSender = {
    send: (request) => {
      sent.push(request);
      return Promise.resolve(
        answers.shift() ?? { kind: 'answered', status: 200, durationMs: 5, truncated: false },
      );
    },
  };
  return { sent, sender };
}

function job(w: World, attempt: number, maxAttempts = 12, payload?: unknown): QueuedJob {
  return {
    id: String(attempt),
    task: 'webhook.deliver',
    payload: payload ?? { ...TENANT, dispatchId: w.dispatchId },
    attempt,
    maxAttempts,
    signal: new AbortController().signal,
  };
}

const ok: SendResult = { kind: 'answered', status: 204, durationMs: 12, truncated: false };
const down: SendResult = { kind: 'answered', status: 503, durationMs: 30, truncated: false };

function handler(w: World, sender: WebhookSender, lines: string[] = []) {
  return webhookDeliveryHandler({
    store: w.store,
    sealer,
    sender,
    log: (line) => lines.push(line),
    now: () => NOW,
  });
}

describe('webhook.deliver', () => {
  it('signs the body so the receiver can verify it with the secret it was shown', async () => {
    const w = world();
    const { sent, sender } = recordingSender([ok]);
    await handler(w, sender)(job(w, 1));
    const [request] = sent;
    if (request === undefined) throw new Error('nothing was sent');
    expect(request.url).toBe('https://hooks.example.com/ujira');
    expect(request.headers['ujira-event-id']).toBe(w.eventId);
    expect(request.headers['ujira-event-type']).toBe('payout.paid');
    expect(request.headers['ujira-delivery-attempt']).toBe('1');
    expect(JSON.parse(request.body)).toEqual({
      id: w.eventId,
      type: 'payout.paid',
      createdAt: new Date(NOW - 1000).toISOString(),
      projectId: TENANT.projectId,
      data: { payoutId: 'p1', status: 'paid' },
    });
    const verified = verifyWebhookSignature({
      header: request.headers['ujira-signature'] ?? '',
      body: request.body,
      secret: w.secret,
      now: Math.floor(NOW / 1000),
    });
    expect(verified).toEqual({ ok: true, timestamp: Math.floor(NOW / 1000) });
    expect(w.outcomes).toEqual([
      { status: 'succeeded', responseStatus: 204, errorCode: null, durationMs: 12 },
    ]);
  });

  it('retries until a 2xx, recording one row per attempt, under the same event id', async () => {
    const w = world();
    const { sent, sender } = recordingSender([
      down,
      { kind: 'failed', code: 'TIMEOUT', durationMs: 10_000 },
      ok,
    ]);
    const run = handler(w, sender);
    await expect(run(job(w, 1))).rejects.toMatchObject({ code: 'HTTP_ERROR' });
    await expect(run(job(w, 2))).rejects.toMatchObject({ code: 'TIMEOUT' });
    await run(job(w, 3));
    expect(w.outcomes.map((o) => o.status)).toEqual(['failed', 'failed', 'succeeded']);
    expect(w.outcomes.map((o) => o.responseStatus)).toEqual([503, null, 204]);
    expect(new Set(sent.map((r) => r.headers['ujira-event-id']))).toEqual(new Set([w.eventId]));
    expect(new Set(sent.map((r) => r.body)).size).toBe(1);
    expect(sent.map((r) => r.headers['ujira-delivery-attempt'])).toEqual(['1', '2', '3']);
  });

  it('stops at the limit: the last attempt is a dead letter and the job ends', async () => {
    const w = world();
    const { sender } = recordingSender([down, down, down]);
    const lines: string[] = [];
    const run = handler(w, sender, lines);
    await expect(run(job(w, 1, 3))).rejects.toThrow();
    await expect(run(job(w, 2, 3))).rejects.toThrow();
    await run(job(w, 3, 3));
    expect(w.outcomes.map((o) => o.status)).toEqual(['failed', 'failed', 'dead_letter']);
    expect(w.target.dispatch.status).toBe('dead_letter');
    expect(lines.some((line) => line.startsWith('event=webhook_dead_letter'))).toBe(true);
  });

  it('records a 3xx as a failed attempt and never follows it', async () => {
    const w = world();
    const { sent, sender } = recordingSender([
      { kind: 'answered', status: 302, durationMs: 3, truncated: false },
    ]);
    await expect(handler(w, sender)(job(w, 1))).rejects.toMatchObject({
      code: 'REDIRECT_NOT_FOLLOWED',
    });
    expect(sent).toHaveLength(1);
  });

  it('records a host that resolves inside as a refused attempt', async () => {
    const w = world();
    const { sender } = recordingSender([
      { kind: 'failed', code: 'PRIVATE_ADDRESS', durationMs: 1 },
    ]);
    await expect(handler(w, sender)(job(w, 1))).rejects.toMatchObject({ code: 'PRIVATE_ADDRESS' });
    expect(w.outcomes).toEqual([
      { status: 'failed', responseStatus: null, errorCode: 'PRIVATE_ADDRESS', durationMs: 1 },
    ]);
  });

  it('signs with both secrets while a rotated one still lasts', async () => {
    const w = world();
    const old = newSigningSecret(sealer, TENANT, w.target.dispatch.endpointId);
    const current = w.secrets?.current;
    if (current === undefined) throw new Error('no secret');
    w.secrets = {
      endpointId: w.target.dispatch.endpointId,
      current,
      previous: { ...old.sealed, expiresAt: new Date(NOW + 3_600_000) },
    };
    const { sent, sender } = recordingSender([ok]);
    await handler(w, sender)(job(w, 1));
    const header = sent[0]?.headers['ujira-signature'] ?? '';
    const body = sent[0]?.body ?? '';
    const now = Math.floor(NOW / 1000);
    expect(verifyWebhookSignature({ header, body, secret: w.secret, now }).ok).toBe(true);
    expect(verifyWebhookSignature({ header, body, secret: old.secret, now }).ok).toBe(true);
  });

  it('never opens a secret sealed for another project, and sends nothing then', async () => {
    const w = world();
    const other = newSigningSecret(
      sealer,
      { principalId: randomUUID(), projectId: randomUUID() },
      w.target.dispatch.endpointId,
    );
    w.secrets = { endpointId: w.target.dispatch.endpointId, current: other.sealed, previous: null };
    const { sent, sender } = recordingSender([ok]);
    await expect(handler(w, sender)(job(w, 1))).rejects.toMatchObject({
      code: 'SECRET_UNREADABLE',
    });
    expect(sent).toEqual([]);
  });

  it('calls off a dispatch whose endpoint was disabled, without sending', async () => {
    const w = world({ endpointStatus: 'disabled' });
    const { sent, sender } = recordingSender([ok]);
    await handler(w, sender)(job(w, 1));
    expect(sent).toEqual([]);
    expect(w.cancelled).toEqual([`${w.dispatchId}:ENDPOINT_DISABLED`]);
  });

  it('skips a dispatch that is not queued, as when a replay moved it', async () => {
    const w = world();
    w.target = { ...w.target, dispatch: { ...w.target.dispatch, status: 'succeeded' } };
    const { sent, sender } = recordingSender([ok]);
    await handler(w, sender)(job(w, 1));
    expect(sent).toEqual([]);
    expect(w.outcomes).toEqual([]);
  });

  it('ends a job whose payload is not one the database wrote, sending nothing', async () => {
    const w = world();
    const { sent, sender } = recordingSender([ok]);
    await handler(w, sender)(job(w, 1, 12, { ...TENANT, dispatchId: w.dispatchId, url: 'x' }));
    await handler(w, sender)(job(w, 1, 12, { dispatchId: w.dispatchId }));
    expect(sent).toEqual([]);
  });

  it('records nothing when the worker is stopping, so the queue runs it again', async () => {
    const w = world();
    const { sender } = recordingSender([{ kind: 'failed', code: 'ABORTED', durationMs: 2 }]);
    await expect(handler(w, sender)(job(w, 1))).rejects.toMatchObject({ code: 'ABORTED' });
    expect(w.outcomes).toEqual([]);
  });

  it('never writes the URL, the secret or the body to a log line', async () => {
    const w = world();
    const { sender } = recordingSender([down]);
    const lines: string[] = [];
    await expect(handler(w, sender, lines)(job(w, 1))).rejects.toThrow();
    const all = lines.join('\n');
    expect(all).not.toContain('hooks.example.com');
    expect(all).not.toContain(w.secret);
    expect(all).not.toContain('payoutId');
    expect(all).toContain(`principalId=${TENANT.principalId}`);
  });
});
