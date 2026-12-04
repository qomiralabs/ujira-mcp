// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The outbox and the webhook tables. An event is written in the transaction doing
// the work, so a rolled back change leaves no event, and one that commits always has
// one. Payout and mandate events are written by the database's own triggers, which
// also fan each event out to the endpoints that take it, one dispatch row each. As
// everywhere, no method takes a tenant id.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { olderThan, PAGE_TIME, pageKey } from './newest-first.js';
import { checkedLimit, pageOf, type Page, type PageRequest } from './page.js';
import { RepositoryInputError } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

export interface NewOutboxEvent {
  // Dotted lower case, such as `payout.held`.
  readonly eventType: string;
  // Exactly what a webhook will carry: ids and amounts, never personal data.
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface OutboxEvent {
  readonly id: string;
  readonly seq: bigint;
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: Date;
}

const eventColumns = ['id', 'seq', 'event_type', 'payload', 'created_at'] as const;

function toEvent(row: {
  id: string;
  seq: string;
  event_type: string;
  payload: unknown;
  created_at: Date;
}): OutboxEvent {
  return {
    id: row.id,
    seq: BigInt(row.seq),
    eventType: row.event_type,
    payload: row.payload,
    createdAt: row.created_at,
  };
}

export const outbox = {
  append: async (db: Tx, event: NewOutboxEvent): Promise<OutboxEvent> => {
    const row = await db
      .insertInto('ujira.outbox_events')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        event_type: event.eventType,
        payload: JSON.stringify(event.payload),
      })
      .returning(eventColumns)
      .executeTakeFirstOrThrow();
    return toEvent(row);
  },

  // In seq order, and only as far as every transaction that could still commit a
  // lower seq has finished. Without that a reader can pass an event that is about
  // to commit and never see it. The price is that one long transaction anywhere on
  // the server holds new events back until it ends.
  after: async (db: Tx, afterSeq: bigint, limit: number): Promise<readonly OutboxEvent[]> => {
    const rows = await db
      .selectFrom('ujira.outbox_events')
      .select(eventColumns)
      .where('seq', '>', afterSeq.toString())
      .where(sql<boolean>`tx_id < pg_snapshot_xmin(pg_current_snapshot())`)
      .orderBy('seq')
      .limit(checkedLimit(limit))
      .execute();
    return rows.map(toEvent);
  },
};

export type WebhookEndpointStatus = 'enabled' | 'disabled';

export interface SealedWebhookSecret {
  // Names this secret: it is bound into the sealed value, and a rotation names a new one.
  readonly secretRef: string;
  // AES-256-GCM output with its tag, and the 12 byte nonce it was sealed with.
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
}

export interface NewWebhookEndpoint {
  // Chosen by the caller rather than the database, because the sealed secret is
  // bound to the endpoint it belongs to before the row exists.
  readonly id: string;
  readonly url: string;
  readonly secret: SealedWebhookSecret;
  readonly eventTypes: readonly string[];
}

export interface WebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly secretRef: string;
  readonly eventTypes: readonly string[];
  readonly status: string;
  // Until when the secret a rotation replaced still signs, or null.
  readonly previousSecretExpiresAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What the worker signs a delivery with: the secret, and the one a rotation replaced while it lasts. */
export interface WebhookSigningSecrets {
  readonly endpointId: string;
  readonly current: SealedWebhookSecret;
  readonly previous: (SealedWebhookSecret & { readonly expiresAt: Date }) | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function checkedId(value: string, field: string): string {
  if (!UUID.test(value)) throw new RepositoryInputError(field);
  return value;
}

// Every column but the sealed ones, which the app may not read.
const endpointColumns = [
  'id',
  'url',
  'secret_ref',
  'event_types',
  'status',
  'previous_secret_expires_at',
  'created_at',
  'updated_at',
] as const;

function toEndpoint(row: {
  id: string;
  url: string;
  secret_ref: string;
  event_types: string[];
  status: string;
  previous_secret_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}): WebhookEndpoint {
  return {
    id: row.id,
    url: row.url,
    secretRef: row.secret_ref,
    eventTypes: row.event_types,
    status: row.status,
    previousSecretExpiresAt: row.previous_secret_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// A deleted endpoint stays for its delivery log and is otherwise gone: no
// method here finds it, changes it or sends to it.
export const webhookEndpoints = {
  // A second live endpoint with the same URL in the project is refused, 23505.
  create: async (db: Tx, input: NewWebhookEndpoint): Promise<WebhookEndpoint> => {
    const row = await db
      .insertInto('ujira.webhook_endpoints')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        id: checkedId(input.id, 'id'),
        url: input.url,
        secret_ref: input.secret.secretRef,
        secret_ciphertext: input.secret.ciphertext,
        secret_nonce: input.secret.nonce,
        event_types: [...input.eventTypes],
      })
      .returning(endpointColumns)
      .executeTakeFirstOrThrow();
    return toEndpoint(row);
  },

  // How many live endpoints the project has. Takes the project's endpoint lock
  // first, held to the end of the transaction, so two creates at once are
  // counted one after the other and a cap checked with this holds.
  countLive: async (db: Tx): Promise<number> => {
    await sql`select pg_advisory_xact_lock(hashtextextended('ujira.webhook_endpoints|' || ujira.current_project_id()::text, 0))`.execute(
      db,
    );
    const row = await db
      .selectFrom('ujira.webhook_endpoints')
      .select(sql<string>`count(*)::text`.as('count'))
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number.parseInt(row.count, 10);
  },

  get: async (db: Tx, id: string): Promise<WebhookEndpoint | undefined> => {
    const row = await db
      .selectFrom('ujira.webhook_endpoints')
      .select(endpointColumns)
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return row === undefined ? undefined : toEndpoint(row);
  },

  list: async (db: Tx, page: PageRequest): Promise<Page<WebhookEndpoint>> => {
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.webhook_endpoints')
      .select(endpointColumns)
      .where('deleted_at', 'is', null)
      .orderBy('id')
      .limit(limit + 1);
    if (page.after !== undefined) query = query.where('id', '>', page.after);
    return pageOf((await query.execute()).map(toEndpoint), limit, (endpoint) => endpoint.id);
  },

  setStatus: async (db: Tx, id: string, status: WebhookEndpointStatus): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.webhook_endpoints')
      .set({ status })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },

  setEventTypes: async (db: Tx, id: string, eventTypes: readonly string[]): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.webhook_endpoints')
      .set({ event_types: [...eventTypes] })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },

  // A new secret under a new ref. The database keeps the one it replaces for a
  // day, so deliveries are signed with both while the receiver moves over.
  rotateSecret: async (
    db: Tx,
    id: string,
    secret: SealedWebhookSecret,
  ): Promise<WebhookEndpoint | undefined> => {
    const row = await db
      .updateTable('ujira.webhook_endpoints')
      .set({
        secret_ref: secret.secretRef,
        secret_ciphertext: secret.ciphertext,
        secret_nonce: secret.nonce,
      })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .returning(endpointColumns)
      .executeTakeFirst();
    return row === undefined ? undefined : toEndpoint(row);
  },

  // Deleted for good, with whatever it still had waiting called off.
  remove: async (db: Tx, id: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.webhook_endpoints')
      .set({ status: 'disabled', deleted_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) return false;
    await db
      .updateTable('ujira.webhook_dispatches')
      .set({ status: 'cancelled' })
      .where('endpoint_id', '=', id)
      .where('status', 'in', ['pending', 'queued'])
      .execute();
    return true;
  },

  // For the worker, which signs. Under the app or the reader the database
  // refuses the sealed columns, 42501. A lapsed previous secret is left out,
  // and an endpoint with no sealed secret at all, which only an older release
  // could write, reads as having nothing to sign with.
  signingSecrets: async (db: Tx, id: string): Promise<WebhookSigningSecrets | undefined> => {
    const row = await db
      .selectFrom('ujira.webhook_endpoints')
      .select([
        'id',
        'secret_ref',
        'secret_ciphertext',
        'secret_nonce',
        'previous_secret_ref',
        'previous_secret_ciphertext',
        'previous_secret_nonce',
        'previous_secret_expires_at',
        sql<boolean>`previous_secret_expires_at > now()`.as('previous_live'),
      ])
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined || row.secret_ciphertext === null || row.secret_nonce === null) {
      return undefined;
    }
    const previous =
      row.previous_live &&
      row.previous_secret_ref !== null &&
      row.previous_secret_ciphertext !== null &&
      row.previous_secret_nonce !== null &&
      row.previous_secret_expires_at !== null
        ? {
            secretRef: row.previous_secret_ref,
            ciphertext: row.previous_secret_ciphertext,
            nonce: row.previous_secret_nonce,
            expiresAt: row.previous_secret_expires_at,
          }
        : null;
    return {
      endpointId: row.id,
      current: {
        secretRef: row.secret_ref,
        ciphertext: row.secret_ciphertext,
        nonce: row.secret_nonce,
      },
      previous,
    };
  },
};

export type WebhookDeliveryStatus = 'succeeded' | 'failed' | 'dead_letter';

export interface NewWebhookDelivery {
  readonly endpointId: string;
  readonly eventId: string;
  readonly attempt: number;
  readonly status: WebhookDeliveryStatus;
  readonly responseStatus?: number | null;
  // A short code of ours. Never the receiver's response body.
  readonly errorCode?: string | null;
  readonly durationMs?: number | null;
}

export interface WebhookDelivery {
  readonly id: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly attempt: number;
  readonly status: string;
  readonly responseStatus: number | null;
  readonly errorCode: string | null;
  readonly durationMs: number | null;
  readonly createdAt: Date;
}

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  event_id: string;
  // bigint columns, which pg hands back as text. Each is bounded by the table's
  // checks, so the conversion below is exact.
  attempt: string;
  status: string;
  response_status: string | null;
  error_code: string | null;
  duration_ms: string | null;
  created_at: Date;
}

function toDelivery(row: DeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    eventId: row.event_id,
    attempt: Number.parseInt(row.attempt, 10),
    status: row.status,
    responseStatus: row.response_status === null ? null : Number.parseInt(row.response_status, 10),
    errorCode: row.error_code,
    durationMs: row.duration_ms === null ? null : Number.parseInt(row.duration_ms, 10),
    createdAt: row.created_at,
  };
}

export const webhookDeliveries = {
  // One row per attempt. Undefined when this attempt is already recorded, or when
  // the event is not one this tenant can see. The event's own time comes from the
  // event, so a delivery ages with it and retention can remove them together.
  record: async (db: Tx, input: NewWebhookDelivery): Promise<WebhookDelivery | undefined> => {
    const result = await sql<DeliveryRow>`
      insert into ujira.webhook_deliveries (
        principal_id, project_id, endpoint_id, event_id, event_created_at,
        attempt, status, response_status, error_code, duration_ms
      )
      select ujira.current_principal_id(), ujira.current_project_id(), ${input.endpointId}::uuid,
             e.id, e.created_at, ${input.attempt}::bigint, ${input.status},
             ${input.responseStatus ?? null}::bigint, ${input.errorCode ?? null},
             ${input.durationMs ?? null}::bigint
        from ujira.outbox_events as e
       where e.id = ${input.eventId}::uuid
      on conflict (principal_id, project_id, endpoint_id, event_id, attempt) do nothing
      returning id, endpoint_id, event_id, attempt, status, response_status, error_code,
                duration_ms, created_at
    `.execute(db);
    const [row] = result.rows;
    return row === undefined ? undefined : toDelivery(row);
  },

  forEvent: async (
    db: Tx,
    endpointId: string,
    eventId: string,
  ): Promise<readonly WebhookDelivery[]> => {
    const rows = await db
      .selectFrom('ujira.webhook_deliveries')
      .select([
        'id',
        'endpoint_id',
        'event_id',
        'attempt',
        'status',
        'response_status',
        'error_code',
        'duration_ms',
        'created_at',
      ])
      .where('endpoint_id', '=', endpointId)
      .where('event_id', '=', eventId)
      .orderBy('attempt')
      .execute();
    return rows.map(toDelivery);
  },
};

export const WEBHOOK_DISPATCH_STATUSES = [
  'pending',
  'queued',
  'succeeded',
  'dead_letter',
  'cancelled',
] as const;
export type WebhookDispatchStatus = (typeof WEBHOOK_DISPATCH_STATUSES)[number];

/** Where one event's delivery to one endpoint stands. */
export interface WebhookDispatch {
  readonly id: string;
  readonly endpointId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly status: WebhookDispatchStatus;
  readonly attempts: number;
  readonly lastResponseStatus: number | null;
  readonly lastErrorCode: string | null;
  readonly lastAttemptAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The most attempts one dispatch records over all its replays, as the table bounds it. */
export const MAX_DISPATCH_ATTEMPTS = 1000;

/** The task the dispatch sweep queues, and how many times the queue tries each job. */
export const WEBHOOK_DELIVER_TASK = 'webhook.deliver';
export const WEBHOOK_DELIVER_MAX_ATTEMPTS = 12;

const DISPATCH_STATUSES: ReadonlySet<string> = new Set<string>(WEBHOOK_DISPATCH_STATUSES);

function dispatchStatus(value: string): WebhookDispatchStatus {
  if (!DISPATCH_STATUSES.has(value)) {
    throw new Error('a webhook dispatch row holds a status this code does not know');
  }
  return value as WebhookDispatchStatus;
}

interface DispatchRow {
  id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempts: string;
  last_response_status: string | null;
  last_error_code: string | null;
  last_attempt_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toDispatch(row: DispatchRow): WebhookDispatch {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: dispatchStatus(row.status),
    attempts: Number.parseInt(row.attempts, 10),
    lastResponseStatus:
      row.last_response_status === null ? null : Number.parseInt(row.last_response_status, 10),
    lastErrorCode: row.last_error_code,
    lastAttemptAt: row.last_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// The event's type, read under the same policies as the dispatch.
const EVENT_TYPE = sql<string>`(select e.event_type from ujira.outbox_events as e where e.id = event_id)`;

const dispatchColumns = [
  'id',
  'endpoint_id',
  'event_id',
  'status',
  'attempts',
  'last_response_status',
  'last_error_code',
  'last_attempt_at',
  'created_at',
  'updated_at',
] as const;

/** Everything the worker needs to send one dispatch, read in one transaction. */
export interface WebhookDeliveryTarget {
  readonly dispatch: WebhookDispatch;
  readonly url: string;
  readonly endpointStatus: string;
  readonly endpointDeleted: boolean;
  readonly event: {
    readonly id: string;
    readonly type: string;
    readonly payload: unknown;
    readonly createdAt: Date;
  };
}

/** How one attempt went, as the worker records it. */
export interface WebhookAttemptOutcome {
  readonly status: WebhookDeliveryStatus;
  readonly responseStatus: number | null;
  readonly errorCode: string | null;
  readonly durationMs: number;
}

export type ReplayResult = 'replayed' | 'in_flight' | 'limit' | 'not_found';

export const webhookDispatches = {
  // Newest first, optionally of one status.
  list: async (
    db: Tx,
    endpointId: string,
    filter: { readonly status?: WebhookDispatchStatus },
    page: PageRequest,
  ): Promise<Page<WebhookDispatch>> => {
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.webhook_dispatches')
      .select([...dispatchColumns, EVENT_TYPE.as('event_type'), PAGE_TIME.as('page_time')])
      .where('endpoint_id', '=', checkedId(endpointId, 'endpointId'))
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1);
    if (filter.status !== undefined) query = query.where('status', '=', filter.status);
    if (page.after !== undefined) query = query.where(olderThan(page.after));
    const rows = await query.execute();
    const paged = pageOf(rows, limit, pageKey);
    return { items: paged.items.map(toDispatch), next: paged.next };
  },

  get: async (db: Tx, endpointId: string, id: string): Promise<WebhookDispatch | undefined> => {
    const row = await db
      .selectFrom('ujira.webhook_dispatches')
      .select([...dispatchColumns, EVENT_TYPE.as('event_type')])
      .where('id', '=', checkedId(id, 'id'))
      .where('endpoint_id', '=', checkedId(endpointId, 'endpointId'))
      .executeTakeFirst();
    return row === undefined ? undefined : toDispatch(row);
  },

  // Sends a finished dispatch again, as the same event under the same id. One
  // still waiting or under way is left alone.
  replay: async (db: Tx, endpointId: string, id: string): Promise<ReplayResult> => {
    const moved = await db
      .updateTable('ujira.webhook_dispatches')
      .set({ status: 'pending' })
      .where('id', '=', checkedId(id, 'id'))
      .where('endpoint_id', '=', checkedId(endpointId, 'endpointId'))
      .where('status', 'in', ['succeeded', 'dead_letter', 'cancelled'])
      .where('attempts', '<', String(MAX_DISPATCH_ATTEMPTS))
      .executeTakeFirst();
    if (moved.numUpdatedRows > 0n) return 'replayed';
    const found = await db
      .selectFrom('ujira.webhook_dispatches')
      .select(['status', 'attempts'])
      .where('id', '=', id)
      .where('endpoint_id', '=', endpointId)
      .executeTakeFirst();
    if (found === undefined) return 'not_found';
    return found.status === 'pending' || found.status === 'queued' ? 'in_flight' : 'limit';
  },

  // A webhook.test event for one live endpoint, whatever it subscribes to.
  // Undefined when the project has no such endpoint.
  sendTest: async (db: Tx, endpointId: string): Promise<WebhookDispatch | undefined> => {
    const endpoint = await webhookEndpoints.get(db, checkedId(endpointId, 'endpointId'));
    if (endpoint === undefined) return undefined;
    const event = await outbox.append(db, {
      eventType: 'webhook.test',
      payload: { endpointId: endpoint.id },
    });
    // The fan out trigger already wrote it if the endpoint takes test events.
    await sql`
      insert into ujira.webhook_dispatches (
        principal_id, project_id, endpoint_id, event_id, event_created_at
      )
      select ujira.current_principal_id(), ujira.current_project_id(), ${endpoint.id}::uuid,
             e.id, e.created_at
        from ujira.outbox_events as e
       where e.id = ${event.id}::uuid
      on conflict (principal_id, project_id, endpoint_id, event_id) do nothing
    `.execute(db);
    const row = await db
      .selectFrom('ujira.webhook_dispatches')
      .select([...dispatchColumns, EVENT_TYPE.as('event_type')])
      .where('endpoint_id', '=', endpoint.id)
      .where('event_id', '=', event.id)
      .executeTakeFirstOrThrow();
    return toDispatch(row);
  },

  // The worker's half of the sweep: queues a delivery job for each waiting
  // dispatch of this tenant, at most `limit`, and marks them queued in the same
  // transaction, so a dispatch is queued once whatever runs at the same time.
  // Each endpoint's jobs run one at a time on a queue of its own, so a slow
  // receiver holds one worker slot at most. The job's tenant comes from the
  // transaction, as enqueue_payout takes it.
  enqueueDue: async (db: Tx, limit: number): Promise<number> => {
    const bounded = checkedLimit(limit);
    const { rows } = await sql<{ job_id: string }>`
      with due as (
        select d.id
          from ujira.webhook_dispatches as d
         where d.status = 'pending'
         order by d.created_at, d.id
         limit ${bounded}
           for update skip locked
      ), queued as (
        update ujira.webhook_dispatches as d
           set status = 'queued'
          from due
         where d.id = due.id
        returning d.id, d.endpoint_id
      )
      select (graphile_worker.add_job(
               identifier   => ${WEBHOOK_DELIVER_TASK},
               payload      => json_build_object(
                                 'principalId', ujira.current_principal_id()::text,
                                 'projectId', ujira.current_project_id()::text,
                                 'dispatchId', q.id::text
                               ),
               queue_name   => 'webhook:' || q.endpoint_id::text,
               run_at       => clock_timestamp(),
               max_attempts => ${WEBHOOK_DELIVER_MAX_ATTEMPTS}::integer,
               job_key      => ujira.current_project_id()::text || ':webhook:' || q.id::text,
               job_key_mode => 'replace'
             )).id::text as job_id
        from queued as q
    `.execute(db);
    return rows.length;
  },

  // For the worker: the dispatch, its event and where it goes.
  forDelivery: async (db: Tx, id: string): Promise<WebhookDeliveryTarget | undefined> => {
    const { rows } = await sql<
      DispatchRow & {
        url: string;
        endpoint_status: string;
        endpoint_deleted: boolean;
        payload: unknown;
        event_created_at: Date;
      }
    >`
      select d.id, d.endpoint_id, d.event_id, e.event_type, d.status, d.attempts,
             d.last_response_status, d.last_error_code, d.last_attempt_at, d.created_at,
             d.updated_at, e.payload, e.created_at as event_created_at,
             w.url, w.status as endpoint_status, w.deleted_at is not null as endpoint_deleted
        from ujira.webhook_dispatches as d
        join ujira.outbox_events as e on e.id = d.event_id
        join ujira.webhook_endpoints as w on w.id = d.endpoint_id
       where d.id = ${checkedId(id, 'id')}::uuid
    `.execute(db);
    const [row] = rows;
    if (row === undefined) return undefined;
    return {
      dispatch: toDispatch(row),
      url: row.url,
      endpointStatus: row.endpoint_status,
      endpointDeleted: row.endpoint_deleted,
      event: {
        id: row.event_id,
        type: row.event_type,
        payload: row.payload,
        createdAt: row.event_created_at,
      },
    };
  },

  // One attempt: its row in the delivery log and where the dispatch now
  // stands, together. Answers the attempt's number, or undefined when the
  // dispatch is gone or has used every attempt it may record.
  recordAttempt: async (
    db: Tx,
    id: string,
    outcome: WebhookAttemptOutcome,
  ): Promise<number | undefined> => {
    const current = await db
      .selectFrom('ujira.webhook_dispatches')
      .select(['endpoint_id', 'event_id', 'attempts'])
      .where('id', '=', checkedId(id, 'id'))
      .forUpdate()
      .executeTakeFirst();
    if (current === undefined) return undefined;
    const attempt = Number.parseInt(current.attempts, 10) + 1;
    if (attempt > MAX_DISPATCH_ATTEMPTS) return undefined;
    const recorded = await webhookDeliveries.record(db, {
      endpointId: current.endpoint_id,
      eventId: current.event_id,
      attempt,
      status: outcome.status,
      responseStatus: outcome.responseStatus,
      errorCode: outcome.errorCode,
      durationMs: outcome.durationMs,
    });
    if (recorded === undefined) return undefined;
    await db
      .updateTable('ujira.webhook_dispatches')
      .set({
        attempts: attempt,
        status:
          outcome.status === 'succeeded'
            ? 'succeeded'
            : outcome.status === 'dead_letter'
              ? 'dead_letter'
              : 'queued',
        last_response_status: outcome.responseStatus,
        last_error_code: outcome.errorCode,
        last_attempt_at: sql<Date>`now()`,
      })
      .where('id', '=', id)
      .execute();
    return attempt;
  },

  // Calls off a dispatch whose endpoint was disabled or deleted while it waited.
  cancel: async (db: Tx, id: string, errorCode: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.webhook_dispatches')
      .set({ status: 'cancelled', last_error_code: errorCode })
      .where('id', '=', checkedId(id, 'id'))
      .where('status', 'in', ['pending', 'queued'])
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

/** One project with a dispatch waiting, as the sweep finds it. */
export interface WebhookDispatchTarget {
  readonly principalId: string;
  readonly projectId: string;
}

/** The most projects one page of the sweep may hold, as the database bounds it. */
export const MAX_DISPATCH_TARGET_PAGE = 500;

/**
 * The one read across tenants the dispatch sweep makes, inside db.unscoped(),
 * as the worker: a definer function that answers tenant ids and nothing else.
 * What the sweep then reads or writes happens under each tenant's own policies.
 */
export const webhookDispatchTargets = {
  page: async (
    db: Tx,
    request: { readonly after?: WebhookDispatchTarget; readonly limit: number },
  ): Promise<readonly WebhookDispatchTarget[]> => {
    const { after, limit } = request;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DISPATCH_TARGET_PAGE) {
      throw new RepositoryInputError('limit');
    }
    if (after !== undefined) {
      checkedId(after.principalId, 'after');
      checkedId(after.projectId, 'after');
    }
    const { rows } = await sql<{ principal_id: string; project_id: string }>`
      select principal_id, project_id
        from ujira.webhook_dispatch_targets(
          ${after?.principalId ?? null}::uuid,
          ${after?.projectId ?? null}::uuid,
          ${limit}::integer
        )
    `.execute(db);
    return rows.map((row) => ({ principalId: row.principal_id, projectId: row.project_id }));
  },
};

export const outboxRepositories = {
  outbox,
  webhookEndpoints,
  webhookDeliveries,
  webhookDispatches,
} as const;
