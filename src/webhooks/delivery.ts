// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// webhook.deliver: one attempt at one dispatch, run by the job queue. The job
// names a dispatch, never a URL or a body: both are read back under the job's
// tenant, so a payload cannot point a delivery anywhere the tenant did not
// register.
//
// A 2xx is success. Anything else, a refused or failed connection included,
// is recorded as a failed attempt and thrown, so the queue tries the job again
// with its own backoff. The last attempt the queue allows is recorded as a
// dead letter instead and the job ends; a replay sends the dispatch again from
// the console or the API, under the same event id.
//
// Every attempt carries the same body and event id, with a fresh timestamp and
// signature, so a receiver can drop one it already handled and refuse one
// that was captured and sent again later.

import { z } from 'zod';

import type {
  JobHandler,
  ProjectContext,
  QueuedJob,
  WebhookAttemptOutcome,
  WebhookDeliveryTarget,
  WebhookSigningSecrets,
} from '../db/index.js';
import type { Sealer } from '../keys/sealer.js';
import { logLine, type Log } from '../log.js';
import { webhookBody } from './events.js';
import { openSigningSecret, WebhookSecretError } from './secrets.js';
import type { SendResult, WebhookSender } from './sender.js';
import {
  ATTEMPT_HEADER,
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  SIGNATURE_HEADER,
  signatureHeader,
  TIMESTAMP_HEADER,
} from './signing.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = z.string().regex(UUID);

/** Exactly what webhookDispatches.enqueueDue writes, and nothing more. */
export const deliveryJobPayload = z.strictObject({
  principalId: id,
  projectId: id,
  dispatchId: id,
});

export interface DeliveryStore {
  target(
    context: ProjectContext,
    dispatchId: string,
  ): Promise<
    | {
        readonly target: WebhookDeliveryTarget;
        readonly secrets: WebhookSigningSecrets | undefined;
      }
    | undefined
  >;
  record(
    context: ProjectContext,
    dispatchId: string,
    outcome: WebhookAttemptOutcome,
  ): Promise<number | undefined>;
  cancel(context: ProjectContext, dispatchId: string, code: string): Promise<boolean>;
}

/** A failed attempt the queue should try again. Carries a code only. */
export class WebhookAttemptError extends Error {
  override readonly name = 'WebhookAttemptError';

  constructor(readonly code: string) {
    super(`the webhook delivery attempt failed: ${code}`);
  }
}

export interface DeliveryOptions {
  readonly store: DeliveryStore;
  readonly sealer: Sealer;
  readonly sender: WebhookSender;
  readonly log: Log;
  readonly now?: () => number;
}

// What one attempt came to: the sender's answer, or a secret that would not open.
type AttemptResult =
  | SendResult
  | { readonly kind: 'failed'; readonly code: 'SECRET_UNREADABLE'; readonly durationMs: number };

function isSuccess(result: AttemptResult): boolean {
  return result.kind === 'answered' && result.status >= 200 && result.status < 300;
}

/** The code an attempt is logged and recorded by: the sender's, or the status class it answered. */
function failureCode(result: AttemptResult): string {
  if (result.kind === 'failed') return result.code;
  if (result.status >= 300 && result.status < 400) return 'REDIRECT_NOT_FOLLOWED';
  return 'HTTP_ERROR';
}

export function webhookDeliveryHandler(o: DeliveryOptions): JobHandler {
  const now = o.now ?? Date.now;
  return async (job: QueuedJob) => {
    const parsed = deliveryJobPayload.safeParse(job.payload);
    if (!parsed.success) {
      // Only the database writes these payloads, so this is a bug or a hand
      // edit, and a retry would read the same bytes.
      o.log(logLine('webhook_dead_letter', { job: job.id, reason: 'PAYLOAD_INVALID' }));
      return;
    }
    const context: ProjectContext = {
      principalId: parsed.data.principalId,
      projectId: parsed.data.projectId,
    };
    const dispatchId = parsed.data.dispatchId;
    const fields = {
      principalId: context.principalId,
      projectId: context.projectId,
      dispatchId,
      job: job.id,
    };

    const found = await o.store.target(context, dispatchId);
    if (found === undefined) {
      o.log(logLine('webhook_delivery_skipped', { ...fields, reason: 'not_found' }));
      return;
    }
    const { target, secrets } = found;
    const where = {
      ...fields,
      endpointId: target.dispatch.endpointId,
      eventId: target.event.id,
      eventType: target.event.type,
    };
    // A replay or another job got here first, or it already ended.
    if (target.dispatch.status !== 'queued') {
      o.log(logLine('webhook_delivery_skipped', { ...where, reason: target.dispatch.status }));
      return;
    }
    if (target.endpointDeleted || target.endpointStatus !== 'enabled' || secrets === undefined) {
      const reason =
        secrets === undefined && !target.endpointDeleted ? 'SECRET_MISSING' : 'ENDPOINT_DISABLED';
      await o.store.cancel(context, dispatchId, reason);
      o.log(logLine('webhook_delivery_cancelled', { ...where, reason }));
      return;
    }

    const attempt = target.dispatch.attempts + 1;
    const final = job.attempt >= job.maxAttempts;
    const started = now();
    let result: AttemptResult;
    try {
      const keys = [
        openSigningSecret(o.sealer, context, secrets.endpointId, secrets.current),
        ...(secrets.previous === null
          ? []
          : [openSigningSecret(o.sealer, context, secrets.endpointId, secrets.previous)]),
      ];
      const body = webhookBody(context.projectId, target.event);
      const timestamp = Math.floor(now() / 1000);
      result = await o.sender.send(
        {
          url: target.url,
          headers: {
            [EVENT_ID_HEADER]: target.event.id,
            [EVENT_TYPE_HEADER]: target.event.type,
            [TIMESTAMP_HEADER]: String(timestamp),
            [SIGNATURE_HEADER]: signatureHeader(keys, timestamp, body),
            [ATTEMPT_HEADER]: String(attempt),
          },
          body,
        },
        job.signal,
      );
    } catch (error) {
      if (!(error instanceof WebhookSecretError)) throw error;
      result = { kind: 'failed', code: 'SECRET_UNREADABLE', durationMs: now() - started };
    }

    // The worker is stopping: nothing was decided about this receiver, so
    // nothing is recorded and the queue runs the job again.
    if (result.kind === 'failed' && result.code === 'ABORTED') {
      throw new WebhookAttemptError('ABORTED');
    }

    const succeeded = isSuccess(result);
    const outcome: WebhookAttemptOutcome = {
      status: succeeded ? 'succeeded' : final ? 'dead_letter' : 'failed',
      responseStatus: result.kind === 'answered' ? result.status : null,
      errorCode: succeeded ? null : failureCode(result),
      durationMs: Math.min(result.durationMs, 600_000),
    };
    const recorded = await o.store.record(context, dispatchId, outcome);
    const line = {
      ...where,
      attempt,
      jobAttempt: `${String(job.attempt)}/${String(job.maxAttempts)}`,
      responseStatus: outcome.responseStatus,
      code: outcome.errorCode,
      ms: outcome.durationMs,
      recorded: recorded !== undefined,
    };
    if (succeeded) {
      o.log(logLine('webhook_delivered', line));
      return;
    }
    if (final) {
      o.log(logLine('webhook_dead_letter', { ...line, level: 'warn' }));
      return;
    }
    o.log(logLine('webhook_delivery_failed', { ...line, level: 'warn' }));
    throw new WebhookAttemptError(outcome.errorCode ?? 'FAILED');
  };
}
