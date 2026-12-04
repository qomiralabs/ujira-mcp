// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// POST /v1/identity/self-webhook: where Self posts a recipient's result.
// It takes no API key and no session: the signature over the exact bytes is
// the credential, so the route hands the handler the body as sent and parses
// nothing first.
//
// While Self is off the route answers 404, as if it were not there, so
// nothing about the flow can be learned from it.

import { z } from 'zod';

import { selfWebhookSchema } from '../../identity/self/ports.js';
import type { SelfWebhookHandler, SelfWebhookRefusal } from '../../identity/self/webhook.js';
import { ApiError } from '../errors.js';
import { defineRawRoute, type Route } from '../route.js';

export const SELF_WEBHOOK_PATH = '/v1/identity/self-webhook';

export interface SelfWebhookRouteOptions {
  /** Undefined while Self is off. */
  readonly webhook: SelfWebhookHandler | undefined;
}

const MESSAGES: Record<SelfWebhookRefusal, string> = {
  WEBHOOK_SIGNATURE_INVALID: 'The webhook signature does not match the body',
  WEBHOOK_PAYLOAD_INVALID: 'The webhook body is not a result this service reads',
  WEBHOOK_REJECTED: 'The webhook is for another environment or flow',
};

export function selfWebhookRoutes(o: SelfWebhookRouteOptions): Route[] {
  const receive = defineRawRoute({
    path: SELF_WEBHOOK_PATH,
    operationId: 'receiveSelfWebhook',
    summary: 'Receive a Self verification result',
    description:
      'Signed by Self, no API key. The signature covers the exact bytes sent, in the self-signature header with the time it was signed. A genuine delivery is answered 200 even when it changes nothing, so Self stops retrying it. Only references, a status and digests are kept; the proof and any personal value are discarded.',
    tags: ['identity'],
    body: selfWebhookSchema,
    response: z.object({ result: z.enum(['applied', 'duplicate', 'stale', 'ignored']) }).strict(),
    responseDescription: 'What the delivery changed, if anything',
    errors: [
      'WEBHOOK_SIGNATURE_INVALID',
      'WEBHOOK_PAYLOAD_INVALID',
      'WEBHOOK_REJECTED',
      'NOT_FOUND',
      'DB_UNAVAILABLE',
    ],
    handler: async ({ rawBody, headers }, c) => {
      if (o.webhook === undefined) throw new ApiError('NOT_FOUND', 'No such route');
      const answer = await o.webhook.handle({
        rawBody,
        headers,
        correlationId: c.get('requestId'),
      });
      if (!answer.ok) throw new ApiError(answer.code, MESSAGES[answer.code]);
      return { result: answer.result };
    },
  });
  return [receive];
}
