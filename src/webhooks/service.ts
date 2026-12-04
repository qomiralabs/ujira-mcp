// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Managing a project's webhook endpoints: register, list, change what one
// takes, disable, rotate its secret, delete, and read and replay its
// deliveries. The tenant always comes from the caller, and every store call
// runs under it, so another project's endpoint reads exactly like one that
// never existed.
//
// A URL is checked before it is stored: https, no credentials, a public host,
// and a name that resolves only to public addresses. The worker checks the
// resolution again at every delivery, since a name can be pointed elsewhere
// after it was registered.
//
// The signing secret is in the answer to a create or a rotation and nowhere
// else. Storage is a port, so these rules are tested without a database; the
// Postgres side is postgres-store.ts.

import { randomUUID } from 'node:crypto';

import type {
  AuditActor,
  Page,
  PageRequest,
  ProjectContext,
  ReplayResult,
  SealedWebhookSecret,
  WebhookDelivery,
  WebhookDispatch,
  WebhookDispatchStatus,
  WebhookEndpoint,
  WebhookEndpointStatus,
} from '../db/index.js';
import type { Sealer } from '../keys/sealer.js';
import {
  parseWebhookUrl,
  resolvePublic,
  WebhookUrlError,
  type Resolver,
  type UrlRefusal,
} from './address-guard.js';
import type { WebhookEventType } from './events.js';
import { newSigningSecret } from './secrets.js';

/** Enough for a project to split events by kind and keep a spare, small enough to bound fan out. */
export const MAX_ENDPOINTS_PER_PROJECT = 10;

export interface WebhookCaller extends ProjectContext {
  /** Who acts, for the audit log: a member's id or an API key's, never who they are. */
  readonly actor: AuditActor;
}

export type CreateOutcome =
  | { readonly kind: 'created'; readonly endpoint: WebhookEndpoint }
  | { readonly kind: 'limit' }
  | { readonly kind: 'url_taken' };

export interface WebhookStore {
  create(
    caller: WebhookCaller,
    input: {
      readonly id: string;
      readonly url: string;
      readonly secret: SealedWebhookSecret;
      readonly eventTypes: readonly string[];
      readonly maxEndpoints: number;
    },
  ): Promise<CreateOutcome>;
  list(context: ProjectContext, page: PageRequest): Promise<Page<WebhookEndpoint>>;
  get(context: ProjectContext, id: string): Promise<WebhookEndpoint | undefined>;
  update(
    caller: WebhookCaller,
    id: string,
    change: {
      readonly status?: WebhookEndpointStatus;
      readonly eventTypes?: readonly string[];
    },
  ): Promise<WebhookEndpoint | undefined>;
  rotate(
    caller: WebhookCaller,
    id: string,
    secret: SealedWebhookSecret,
  ): Promise<WebhookEndpoint | undefined>;
  remove(caller: WebhookCaller, id: string): Promise<boolean>;
  /** Undefined when the project has no such endpoint. */
  deliveries(
    context: ProjectContext,
    endpointId: string,
    filter: { readonly status?: WebhookDispatchStatus },
    page: PageRequest,
  ): Promise<Page<WebhookDispatch> | undefined>;
  delivery(
    context: ProjectContext,
    endpointId: string,
    id: string,
  ): Promise<
    | { readonly delivery: WebhookDispatch; readonly attempts: readonly WebhookDelivery[] }
    | undefined
  >;
  replay(
    context: ProjectContext,
    endpointId: string,
    id: string,
  ): Promise<{ readonly result: ReplayResult; readonly delivery: WebhookDispatch | undefined }>;
  sendTest(context: ProjectContext, endpointId: string): Promise<WebhookDispatch | undefined>;
}

export type WebhookServiceErrorCode =
  | 'NOT_FOUND'
  | 'URL_REFUSED'
  | 'URL_TAKEN'
  | 'LIMIT_REACHED'
  | 'ENDPOINT_DISABLED'
  | 'REPLAY_IN_FLIGHT'
  | 'REPLAY_LIMIT';

export class WebhookServiceError extends Error {
  override readonly name = 'WebhookServiceError';

  constructor(
    readonly code: WebhookServiceErrorCode,
    message: string,
    /** Why a URL was refused, for the client to branch on. */
    readonly reason?: UrlRefusal,
  ) {
    super(message);
  }
}

export interface WebhookServiceOptions {
  readonly store: WebhookStore;
  readonly sealer: Sealer;
  /** How a registered host is resolved; the system resolver unless a test passes one. */
  readonly resolver?: Resolver;
  readonly maxEndpoints?: number;
}

export interface CreatedEndpoint {
  readonly endpoint: WebhookEndpoint;
  /** The signing secret. This answer is the only time anyone sees it. */
  readonly secret: string;
}

export interface WebhookService {
  create(
    caller: WebhookCaller,
    input: { readonly url: string; readonly eventTypes: readonly WebhookEventType[] },
  ): Promise<CreatedEndpoint>;
  list(context: ProjectContext, page: PageRequest): Promise<Page<WebhookEndpoint>>;
  get(context: ProjectContext, id: string): Promise<WebhookEndpoint>;
  update(
    caller: WebhookCaller,
    id: string,
    change: {
      readonly status?: WebhookEndpointStatus;
      readonly eventTypes?: readonly WebhookEventType[];
    },
  ): Promise<WebhookEndpoint>;
  rotateSecret(caller: WebhookCaller, id: string): Promise<CreatedEndpoint>;
  remove(caller: WebhookCaller, id: string): Promise<void>;
  deliveries(
    context: ProjectContext,
    endpointId: string,
    filter: { readonly status?: WebhookDispatchStatus },
    page: PageRequest,
  ): Promise<Page<WebhookDispatch>>;
  delivery(
    context: ProjectContext,
    endpointId: string,
    id: string,
  ): Promise<{ readonly delivery: WebhookDispatch; readonly attempts: readonly WebhookDelivery[] }>;
  replay(context: ProjectContext, endpointId: string, id: string): Promise<WebhookDispatch>;
  sendTest(context: ProjectContext, endpointId: string): Promise<WebhookDispatch>;
}

const notFound = (): WebhookServiceError =>
  new WebhookServiceError('NOT_FOUND', 'No such webhook endpoint');

function tenantOf(context: ProjectContext): ProjectContext {
  return { principalId: context.principalId, projectId: context.projectId };
}

export function createWebhookService(o: WebhookServiceOptions): WebhookService {
  const max = o.maxEndpoints ?? MAX_ENDPOINTS_PER_PROJECT;

  async function checkedUrl(raw: string): Promise<string> {
    try {
      const url = parseWebhookUrl(raw);
      await resolvePublic(url, o.resolver);
      return url.href;
    } catch (error) {
      if (error instanceof WebhookUrlError) {
        throw new WebhookServiceError(
          'URL_REFUSED',
          'The webhook URL must be https on a public host',
          error.code,
        );
      }
      throw error;
    }
  }

  async function enabledEndpoint(context: ProjectContext, id: string): Promise<WebhookEndpoint> {
    const endpoint = await o.store.get(tenantOf(context), id);
    if (endpoint === undefined) throw notFound();
    if (endpoint.status !== 'enabled') {
      throw new WebhookServiceError('ENDPOINT_DISABLED', 'Enable the endpoint first');
    }
    return endpoint;
  }

  return {
    async create(caller, input) {
      const url = await checkedUrl(input.url);
      const id = randomUUID();
      const made = newSigningSecret(o.sealer, tenantOf(caller), id);
      const outcome = await o.store.create(caller, {
        id,
        url,
        secret: made.sealed,
        eventTypes: [...new Set(input.eventTypes)],
        maxEndpoints: max,
      });
      if (outcome.kind === 'limit') {
        throw new WebhookServiceError(
          'LIMIT_REACHED',
          `A project has at most ${String(max)} webhook endpoints`,
        );
      }
      if (outcome.kind === 'url_taken') {
        throw new WebhookServiceError(
          'URL_TAKEN',
          'The project already has an endpoint at this URL',
        );
      }
      return { endpoint: outcome.endpoint, secret: made.secret };
    },

    list: (context, page) => o.store.list(tenantOf(context), page),

    async get(context, id) {
      const endpoint = await o.store.get(tenantOf(context), id);
      if (endpoint === undefined) throw notFound();
      return endpoint;
    },

    async update(caller, id, change) {
      const updated = await o.store.update(caller, id, {
        ...(change.status === undefined ? {} : { status: change.status }),
        ...(change.eventTypes === undefined ? {} : { eventTypes: [...new Set(change.eventTypes)] }),
      });
      if (updated === undefined) throw notFound();
      return updated;
    },

    async rotateSecret(caller, id) {
      const made = newSigningSecret(o.sealer, tenantOf(caller), id);
      const endpoint = await o.store.rotate(caller, id, made.sealed);
      if (endpoint === undefined) throw notFound();
      return { endpoint, secret: made.secret };
    },

    async remove(caller, id) {
      if (!(await o.store.remove(caller, id))) throw notFound();
    },

    async deliveries(context, endpointId, filter, page) {
      const found = await o.store.deliveries(tenantOf(context), endpointId, filter, page);
      if (found === undefined) throw notFound();
      return found;
    },

    async delivery(context, endpointId, id) {
      const found = await o.store.delivery(tenantOf(context), endpointId, id);
      if (found === undefined) {
        throw new WebhookServiceError('NOT_FOUND', 'No such delivery');
      }
      return found;
    },

    async replay(context, endpointId, id) {
      await enabledEndpoint(context, endpointId);
      const { result, delivery } = await o.store.replay(tenantOf(context), endpointId, id);
      if (result === 'not_found' || delivery === undefined) {
        throw new WebhookServiceError('NOT_FOUND', 'No such delivery');
      }
      if (result === 'in_flight') {
        throw new WebhookServiceError(
          'REPLAY_IN_FLIGHT',
          'This delivery is still being sent; replay it once it finishes',
        );
      }
      if (result === 'limit') {
        throw new WebhookServiceError(
          'REPLAY_LIMIT',
          'This delivery has been sent as often as it may be',
        );
      }
      return delivery;
    },

    async sendTest(context, endpointId) {
      await enabledEndpoint(context, endpointId);
      const dispatch = await o.store.sendTest(tenantOf(context), endpointId);
      if (dispatch === undefined) throw notFound();
      return dispatch;
    },
  };
}
