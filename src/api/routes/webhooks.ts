// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A project's webhook endpoints and their deliveries. An endpoint decides
// where a project's events go, so managing one takes webhooks:manage on a key,
// or a dashboard session whose role may manage keys.
//
// The signing secret is in the answer to a create or a rotation and nowhere
// else: not in a list, a log or the idempotency store, which keeps answers in
// clear, so these writes take no Idempotency-Key. None of them moves money.

import { z } from 'zod';

import { WEBHOOK_DISPATCH_STATUSES, PageRequestError } from '../../db/index.js';
import { WEBHOOK_EVENT_TYPES } from '../../webhooks/events.js';
import {
  WebhookServiceError,
  type WebhookCaller,
  type WebhookService,
} from '../../webhooks/service.js';
import type { Authenticate, Caller } from '../authenticate.js';
import type { V1Context } from '../context.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { ApiError, type ApiErrorCode } from '../errors.js';
import { defineRoute, type Route } from '../route.js';

export interface WebhookRouteOptions {
  readonly service: WebhookService;
  readonly authenticate: Authenticate;
}

const PAGE_DEFAULT = 20;
const PAGE_MAX = 100;

const eventTypes = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1)
  .max(WEBHOOK_EVENT_TYPES.length)
  .refine((types) => new Set(types).size === types.length, 'each event type at most once');

export const webhookEndpointSchema = z
  .object({
    id: z.uuid(),
    url: z.string(),
    eventTypes: z.array(z.string()),
    status: z.enum(['enabled', 'disabled']),
    /** Until when the secret a rotation replaced still signs deliveries, or null. */
    previousSecretExpiresAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

const withSecret = z
  .object({
    endpoint: webhookEndpointSchema,
    /** The signing secret. This answer is the only time anyone sees it. */
    secret: z.string(),
  })
  .strict();

export const webhookDeliverySchema = z
  .object({
    id: z.uuid(),
    endpointId: z.uuid(),
    /** Stable across every attempt and replay, so a receiver can drop one it already handled. */
    eventId: z.uuid(),
    eventType: z.string(),
    status: z.enum(WEBHOOK_DISPATCH_STATUSES),
    attempts: z.int(),
    lastResponseStatus: z.int().nullable(),
    lastErrorCode: z.string().nullable(),
    lastAttemptAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();

const attemptSchema = z
  .object({
    attempt: z.int(),
    status: z.enum(['succeeded', 'failed', 'dead_letter']),
    responseStatus: z.int().nullable(),
    errorCode: z.string().nullable(),
    durationMs: z.int().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();

const endpointParams = z.object({ id: z.uuid() }).strict();
const deliveryParams = z.object({ id: z.uuid(), deliveryId: z.uuid() }).strict();
const cursorSchema = z.object({ after: z.string().min(1).max(200) }).strict();

const limit = z
  .string()
  .regex(/^(?:[1-9]\d?|100)$/)
  .optional();

const AUTH_ERRORS: readonly ApiErrorCode[] = [
  'SESSION_INVALID',
  'ORIGIN_NOT_ALLOWED',
  'TOKEN_MALFORMED',
  'TOKEN_INVALID',
  'FORBIDDEN',
  'DB_UNAVAILABLE',
];

const SERVICE_ERRORS: Readonly<Record<WebhookServiceError['code'], ApiErrorCode>> = {
  NOT_FOUND: 'NOT_FOUND',
  URL_REFUSED: 'WEBHOOK_URL_REFUSED',
  URL_TAKEN: 'WEBHOOK_URL_TAKEN',
  LIMIT_REACHED: 'WEBHOOK_ENDPOINT_LIMIT_REACHED',
  ENDPOINT_DISABLED: 'WEBHOOK_ENDPOINT_DISABLED',
  REPLAY_IN_FLIGHT: 'WEBHOOK_REPLAY_IN_FLIGHT',
  REPLAY_LIMIT: 'WEBHOOK_REPLAY_LIMIT_REACHED',
};

function toApiError(error: unknown): unknown {
  if (error instanceof WebhookServiceError) {
    // Messages are the service's own fixed strings; the URL never appears in one.
    return new ApiError(SERVICE_ERRORS[error.code], error.message, {
      ...(error.reason === undefined ? {} : { reason: error.reason }),
    });
  }
  if (error instanceof PageRequestError) {
    return new ApiError('INVALID_REQUEST', 'The cursor is not one this API issued', {
      details: [{ path: 'query.cursor', issue: 'invalid_format' }],
    });
  }
  return error;
}

async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toApiError(error);
  }
}

function callerOf(who: Caller): WebhookCaller {
  return {
    principalId: who.principalId,
    projectId: who.projectId,
    actor:
      who.kind === 'key'
        ? { kind: 'token', id: who.tokenId }
        : { kind: 'member', id: who.memberId },
  };
}

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());

function endpointView(endpoint: {
  id: string;
  url: string;
  eventTypes: readonly string[];
  status: string;
  previousSecretExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): z.input<typeof webhookEndpointSchema> {
  return {
    id: endpoint.id,
    url: endpoint.url,
    eventTypes: [...endpoint.eventTypes],
    status: endpoint.status === 'enabled' ? 'enabled' : 'disabled',
    previousSecretExpiresAt:
      endpoint.previousSecretExpiresAt !== null &&
      endpoint.previousSecretExpiresAt.getTime() > Date.now()
        ? endpoint.previousSecretExpiresAt.toISOString()
        : null,
    createdAt: endpoint.createdAt.toISOString(),
    updatedAt: endpoint.updatedAt.toISOString(),
  };
}

function deliveryView(delivery: {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: (typeof WEBHOOK_DISPATCH_STATUSES)[number];
  attempts: number;
  lastResponseStatus: number | null;
  lastErrorCode: string | null;
  lastAttemptAt: Date | null;
  createdAt: Date;
}): z.input<typeof webhookDeliverySchema> {
  return {
    id: delivery.id,
    endpointId: delivery.endpointId,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    lastResponseStatus: delivery.lastResponseStatus,
    lastErrorCode: delivery.lastErrorCode,
    lastAttemptAt: iso(delivery.lastAttemptAt),
    createdAt: delivery.createdAt.toISOString(),
  };
}

const ATTEMPT_STATUSES = new Set(['succeeded', 'failed', 'dead_letter']);

export function webhookRoutes(o: WebhookRouteOptions): Route[] {
  const manager = o.authenticate({ scope: 'webhooks:manage' });
  const who = async (c: V1Context): Promise<WebhookCaller> => callerOf(await manager(c));

  const create = defineRoute({
    method: 'post',
    path: '/v1/webhook-endpoints',
    operationId: 'createWebhookEndpoint',
    summary: 'Register a webhook endpoint for the project',
    description:
      'The URL must be https on a public host; it is checked again at every delivery. The signing secret is in this answer and never again. Each delivery is signed in the UJIRA-Signature header as t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.',
    tags: ['webhooks'],
    body: z.object({ url: z.string().min(1).max(2048), eventTypes }).strict(),
    status: 201,
    response: withSecret,
    errors: [
      ...AUTH_ERRORS,
      'WEBHOOK_URL_REFUSED',
      'WEBHOOK_URL_TAKEN',
      'WEBHOOK_ENDPOINT_LIMIT_REACHED',
    ],
    handler: async ({ body }, c) => {
      const caller = await who(c);
      const made = await call(() =>
        o.service.create(caller, { url: body.url, eventTypes: body.eventTypes }),
      );
      return { endpoint: endpointView(made.endpoint), secret: made.secret };
    },
  });

  const list = defineRoute({
    method: 'get',
    path: '/v1/webhook-endpoints',
    operationId: 'listWebhookEndpoints',
    summary: "The project's webhook endpoints, without their secrets",
    tags: ['webhooks'],
    query: z.object({ limit, cursor: z.string().optional() }).strict(),
    response: z
      .object({ items: z.array(webhookEndpointSchema), nextCursor: z.string().nullable() })
      .strict(),
    errors: [...AUTH_ERRORS, 'INVALID_REQUEST'],
    handler: async ({ query }, c) => {
      const caller = await who(c);
      const after =
        query.cursor === undefined ? undefined : decodeCursor(query.cursor, cursorSchema).after;
      const size = query.limit === undefined ? PAGE_DEFAULT : Number.parseInt(query.limit, 10);
      const page = await call(() =>
        o.service.list(caller, { limit: size, ...(after === undefined ? {} : { after }) }),
      );
      return {
        items: page.items.map(endpointView),
        nextCursor: page.next === null ? null : encodeCursor({ after: page.next }),
      };
    },
  });

  const get = defineRoute({
    method: 'get',
    path: '/v1/webhook-endpoints/{id}',
    operationId: 'getWebhookEndpoint',
    summary: 'One webhook endpoint',
    tags: ['webhooks'],
    params: endpointParams,
    response: z.object({ endpoint: webhookEndpointSchema }).strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND'],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      return { endpoint: endpointView(await call(() => o.service.get(caller, params.id))) };
    },
  });

  const update = defineRoute({
    method: 'patch',
    path: '/v1/webhook-endpoints/{id}',
    operationId: 'updateWebhookEndpoint',
    summary: 'Enable or disable an endpoint, or change the events it takes',
    description:
      'A disabled endpoint is sent nothing, and events that happen while it is disabled are not kept for it.',
    tags: ['webhooks'],
    params: endpointParams,
    body: z
      .object({
        status: z.enum(['enabled', 'disabled']).optional(),
        eventTypes: eventTypes.optional(),
      })
      .strict()
      .refine((change) => change.status !== undefined || change.eventTypes !== undefined, {
        message: 'name status, eventTypes or both',
      }),
    response: z.object({ endpoint: webhookEndpointSchema }).strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND'],
    handler: async ({ params, body }, c) => {
      const caller = await who(c);
      const endpoint = await call(() =>
        o.service.update(caller, params.id, {
          ...(body.status === undefined ? {} : { status: body.status }),
          ...(body.eventTypes === undefined ? {} : { eventTypes: body.eventTypes }),
        }),
      );
      return { endpoint: endpointView(endpoint) };
    },
  });

  const rotate = defineRoute({
    method: 'post',
    path: '/v1/webhook-endpoints/{id}/rotate-secret',
    operationId: 'rotateWebhookSecret',
    summary: "Replace an endpoint's signing secret",
    description:
      'The new secret is in this answer and never again. The old one keeps signing alongside it for 24 hours, as a second v1 in UJIRA-Signature, so the receiver can move over without a dropped delivery.',
    tags: ['webhooks'],
    params: endpointParams,
    response: withSecret,
    errors: [...AUTH_ERRORS, 'NOT_FOUND'],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      const made = await call(() => o.service.rotateSecret(caller, params.id));
      return { endpoint: endpointView(made.endpoint), secret: made.secret };
    },
  });

  const remove = defineRoute({
    method: 'delete',
    path: '/v1/webhook-endpoints/{id}',
    operationId: 'deleteWebhookEndpoint',
    summary: 'Delete an endpoint',
    description:
      'Deleting is permanent, and calls off whatever was still waiting to be sent to it.',
    tags: ['webhooks'],
    params: endpointParams,
    response: z.object({ deleted: z.literal(true) }).strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND'],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      await call(() => o.service.remove(caller, params.id));
      return { deleted: true as const };
    },
  });

  const deliveries = defineRoute({
    method: 'get',
    path: '/v1/webhook-endpoints/{id}/deliveries',
    operationId: 'listWebhookDeliveries',
    summary: "An endpoint's deliveries, newest first",
    tags: ['webhooks'],
    params: endpointParams,
    query: z
      .object({
        status: z.enum(WEBHOOK_DISPATCH_STATUSES).optional(),
        limit,
        cursor: z.string().optional(),
      })
      .strict(),
    response: z
      .object({ items: z.array(webhookDeliverySchema), nextCursor: z.string().nullable() })
      .strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND', 'INVALID_REQUEST'],
    handler: async ({ params, query }, c) => {
      const caller = await who(c);
      const after =
        query.cursor === undefined ? undefined : decodeCursor(query.cursor, cursorSchema).after;
      const size = query.limit === undefined ? PAGE_DEFAULT : Number.parseInt(query.limit, 10);
      const page = await call(() =>
        o.service.deliveries(
          caller,
          params.id,
          query.status === undefined ? {} : { status: query.status },
          { limit: Math.min(size, PAGE_MAX), ...(after === undefined ? {} : { after }) },
        ),
      );
      return {
        items: page.items.map(deliveryView),
        nextCursor: page.next === null ? null : encodeCursor({ after: page.next }),
      };
    },
  });

  const delivery = defineRoute({
    method: 'get',
    path: '/v1/webhook-endpoints/{id}/deliveries/{deliveryId}',
    operationId: 'getWebhookDelivery',
    summary: 'One delivery with every attempt at it',
    description:
      "Each attempt keeps the response status and how long it took. The receiver's response body is never kept.",
    tags: ['webhooks'],
    params: deliveryParams,
    response: z
      .object({ delivery: webhookDeliverySchema, attempts: z.array(attemptSchema) })
      .strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND'],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      const found = await call(() => o.service.delivery(caller, params.id, params.deliveryId));
      return {
        delivery: deliveryView(found.delivery),
        attempts: found.attempts.map((attempt) => ({
          attempt: attempt.attempt,
          status: (ATTEMPT_STATUSES.has(attempt.status) ? attempt.status : 'failed') as
            'succeeded' | 'failed' | 'dead_letter',
          responseStatus: attempt.responseStatus,
          errorCode: attempt.errorCode,
          durationMs: attempt.durationMs,
          createdAt: attempt.createdAt.toISOString(),
        })),
      };
    },
  });

  const replay = defineRoute({
    method: 'post',
    path: '/v1/webhook-endpoints/{id}/deliveries/{deliveryId}/replay',
    operationId: 'replayWebhookDelivery',
    summary: 'Send a delivery again, as the same event under the same id',
    description:
      'For a delivery that succeeded, ran out of retries or was called off. It goes out within about a minute, signed with a fresh timestamp.',
    tags: ['webhooks'],
    params: deliveryParams,
    status: 202,
    response: z.object({ delivery: webhookDeliverySchema }).strict(),
    errors: [
      ...AUTH_ERRORS,
      'NOT_FOUND',
      'WEBHOOK_ENDPOINT_DISABLED',
      'WEBHOOK_REPLAY_IN_FLIGHT',
      'WEBHOOK_REPLAY_LIMIT_REACHED',
    ],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      const replayed = await call(() => o.service.replay(caller, params.id, params.deliveryId));
      return { delivery: deliveryView(replayed) };
    },
  });

  const test = defineRoute({
    method: 'post',
    path: '/v1/webhook-endpoints/{id}/test',
    operationId: 'sendWebhookTest',
    summary: 'Send a webhook.test event to one endpoint',
    description: 'Signed like any other delivery, whichever events the endpoint takes.',
    tags: ['webhooks'],
    params: endpointParams,
    status: 202,
    response: z.object({ delivery: webhookDeliverySchema }).strict(),
    errors: [...AUTH_ERRORS, 'NOT_FOUND', 'WEBHOOK_ENDPOINT_DISABLED'],
    handler: async ({ params }, c) => {
      const caller = await who(c);
      return { delivery: deliveryView(await call(() => o.service.sendTest(caller, params.id))) };
    },
  });

  return [create, list, get, update, rotate, remove, deliveries, delivery, replay, test];
}
