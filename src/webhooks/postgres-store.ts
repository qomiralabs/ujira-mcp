// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The webhook stores on Postgres. Management runs as the app, in a transaction
// for the caller's own project, with its audit row in the same transaction.
// Delivery runs as the worker, which alone may read a sealed secret.

import {
  audit,
  constraintViolation,
  webhookDeliveries,
  webhookDispatches,
  webhookDispatchTargets,
  webhookEndpoints,
  type AuditAction,
  type Database,
  type ProjectContext,
  type TenantSession,
  type WebhookEndpoint,
} from '../db/index.js';
import type { DeliveryStore } from './delivery.js';
import type { DispatchPorts } from './dispatch-sweep.js';
import type { WebhookCaller, WebhookStore } from './service.js';

const LIVE_URL_INDEX = 'webhook_endpoints_live_url';

type Tx = Parameters<Parameters<TenantSession['transaction']>[0]>[0];

function project(context: ProjectContext) {
  return {
    principalId: context.principalId,
    projectId: context.projectId,
    scope: 'project',
  } as const;
}

// Ids only: what was done and to which endpoint, never its URL.
function auditEntry(caller: WebhookCaller, action: AuditAction, endpointId: string) {
  return {
    action,
    actor: caller.actor,
    metadata: { target_type: 'webhook_endpoint', target_id: endpointId },
  };
}

export function postgresWebhookStore(db: Database): WebhookStore {
  const asApp = <T>(context: ProjectContext, work: (tx: Tx) => Promise<T>): Promise<T> =>
    db.withTenant('app', project(context), work);

  return {
    async create(caller, input) {
      try {
        return await asApp(caller, async (tx) => {
          if ((await webhookEndpoints.countLive(tx)) >= input.maxEndpoints) {
            return { kind: 'limit' } as const;
          }
          const endpoint = await webhookEndpoints.create(tx, {
            id: input.id,
            url: input.url,
            secret: input.secret,
            eventTypes: input.eventTypes,
          });
          await audit.record(tx, auditEntry(caller, 'webhook.endpoint_created', endpoint.id));
          return { kind: 'created', endpoint } as const;
        });
      } catch (error) {
        const violation = constraintViolation(error);
        if (violation?.kind === 'unique' && violation.constraint === LIVE_URL_INDEX) {
          return { kind: 'url_taken' };
        }
        throw error;
      }
    },

    list: (context, page) => asApp(context, async (tx) => webhookEndpoints.list(tx, page)),

    get: (context, id) => asApp(context, async (tx) => webhookEndpoints.get(tx, id)),

    update: (caller, id, change) =>
      asApp<WebhookEndpoint | undefined>(caller, async (tx) => {
        if (change.status !== undefined) {
          if (!(await webhookEndpoints.setStatus(tx, id, change.status))) return undefined;
        }
        if (change.eventTypes !== undefined) {
          if (!(await webhookEndpoints.setEventTypes(tx, id, change.eventTypes))) return undefined;
        }
        const endpoint = await webhookEndpoints.get(tx, id);
        if (endpoint === undefined) return undefined;
        await audit.record(tx, auditEntry(caller, 'webhook.endpoint_updated', id));
        return endpoint;
      }),

    rotate: (caller, id, secret) =>
      asApp<WebhookEndpoint | undefined>(caller, async (tx) => {
        const endpoint = await webhookEndpoints.rotateSecret(tx, id, secret);
        if (endpoint === undefined) return undefined;
        await audit.record(tx, auditEntry(caller, 'webhook.secret_rotated', id));
        return endpoint;
      }),

    remove: (caller, id) =>
      asApp<boolean>(caller, async (tx) => {
        if (!(await webhookEndpoints.remove(tx, id))) return false;
        await audit.record(tx, auditEntry(caller, 'webhook.endpoint_deleted', id));
        return true;
      }),

    deliveries: (context, endpointId, filter, page) =>
      asApp(context, async (tx) => {
        if ((await webhookEndpoints.get(tx, endpointId)) === undefined) return undefined;
        return webhookDispatches.list(tx, endpointId, filter, page);
      }),

    delivery: (context, endpointId, id) =>
      asApp(context, async (tx) => {
        const delivery = await webhookDispatches.get(tx, endpointId, id);
        if (delivery === undefined) return undefined;
        const attempts = await webhookDeliveries.forEvent(tx, endpointId, delivery.eventId);
        return { delivery, attempts };
      }),

    replay: (context, endpointId, id) =>
      asApp(context, async (tx) => {
        const result = await webhookDispatches.replay(tx, endpointId, id);
        const delivery = await webhookDispatches.get(tx, endpointId, id);
        return { result, delivery };
      }),

    sendTest: (context, endpointId) =>
      asApp(context, async (tx) => webhookDispatches.sendTest(tx, endpointId)),
  };
}

export function postgresDeliveryStore(db: Database): DeliveryStore {
  const asWorker = <T>(context: ProjectContext, work: (tx: Tx) => Promise<T>): Promise<T> =>
    db.withTenant('worker', project(context), work);
  return {
    target: (context, dispatchId) =>
      asWorker(context, async (tx) => {
        const target = await webhookDispatches.forDelivery(tx, dispatchId);
        if (target === undefined) return undefined;
        const secrets = await webhookEndpoints.signingSecrets(tx, target.dispatch.endpointId);
        return { target, secrets };
      }),
    record: (context, dispatchId, outcome) =>
      asWorker(context, async (tx) => webhookDispatches.recordAttempt(tx, dispatchId, outcome)),
    cancel: (context, dispatchId, code) =>
      asWorker(context, async (tx) => webhookDispatches.cancel(tx, dispatchId, code)),
  };
}

export function postgresDispatchPorts(db: Database): DispatchPorts {
  return {
    targets: (after, limit) =>
      db.unscoped(
        (tx) =>
          webhookDispatchTargets.page(tx, { ...(after === undefined ? {} : { after }), limit }),
        'worker',
      ),
    enqueue: (target, limit) =>
      db.withTenant('worker', project(target), async (tx) =>
        webhookDispatches.enqueueDue(tx, limit),
      ),
  };
}
