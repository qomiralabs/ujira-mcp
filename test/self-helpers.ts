// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A fake Self and the Self flow on an in-memory store that keeps the same
// rules as the database: rows belong to one tenant, a delivery key is taken
// once across every tenant, and one person is verified once per principal.
// Nothing here talks to Self or holds a real credential. The payloads follow
// the fields UJIRA reads; recorded deliveries replace them once they exist.

import { randomBytes, randomUUID } from 'node:crypto';

import type {
  IdentityProviderEvent,
  PendingIdentitySession,
  ProjectContext,
  RecipientIdentity,
  RecipientIdentityUpdate,
  RecipientStatus,
} from '../src/db/index.js';
import {
  selfConfigSchema,
  type SelfConfig,
  type SelfEnvironment,
} from '../src/identity/self/config.js';
import { IdentityConflictError, SelfCreditsExhaustedError } from '../src/identity/self/errors.js';
import type {
  ApplyOutcome,
  ApplyResultInput,
  SelfAlerts,
  SelfClient,
  SelfIdentityStore,
  SelfSessionRequest,
} from '../src/identity/self/ports.js';
import {
  hmacSelfWebhookVerifier,
  SELF_SIGNATURE_HEADER,
  selfSignature,
  type WebhookHeaders,
} from '../src/identity/self/signature.js';
import { createSelfWebhook, type SelfWebhookHandler } from '../src/identity/self/webhook.js';

export const TEST_NOW = new Date('2026-12-04T10:00:00.000Z');
export const TEST_NOW_SECONDS = Math.floor(TEST_NOW.getTime() / 1000);
export const TEST_FLOW = { flowId: 'flow_prekyc', flowVersion: '1' } as const;

export function tenant(principalId: string = randomUUID()): ProjectContext {
  return { principalId, projectId: randomUUID() };
}

const key = (t: ProjectContext): string => `${t.principalId}/${t.projectId}`;

interface StoredRow {
  readonly tenant: ProjectContext;
  row: RecipientIdentity;
}

/** The database's rules, in memory. */
export class MemorySelfStore implements SelfIdentityStore {
  readonly rows = new Map<string, StoredRow>();
  readonly recipients = new Map<string, { tenant: ProjectContext; status: RecipientStatus }>();
  readonly events: (IdentityProviderEvent & { readonly tenant: ProjectContext })[] = [];
  readonly started: { tenant: ProjectContext; identityId: string }[] = [];

  addRecipient(t: ProjectContext, status: RecipientStatus = 'active'): string {
    const id = randomUUID();
    this.recipients.set(id, { tenant: t, status });
    return id;
  }

  /** A row as an admin would plant it, for tests that start from a given state. */
  plant(
    t: ProjectContext,
    recipientId: string,
    over: Partial<RecipientIdentity> = {},
  ): RecipientIdentity {
    const row: RecipientIdentity = {
      id: randomUUID(),
      projectId: t.projectId,
      recipientId,
      provider: 'self',
      status: 'pending',
      assurance: 'none',
      expiresAt: null,
      providerRef: null,
      providerStatus: null,
      flowRef: null,
      nullifierHmac: null,
      pendingSession: null,
      failureReason: null,
      rawSha256: null,
      lastCheckedAt: null,
      createdAt: TEST_NOW,
      updatedAt: TEST_NOW,
      ...over,
    };
    this.rows.set(row.id, { tenant: t, row });
    return row;
  }

  byRecipient(recipientId: string): RecipientIdentity | undefined {
    return [...this.rows.values()].find((s) => s.row.recipientId === recipientId)?.row;
  }

  #owned(t: ProjectContext, id: string): StoredRow | undefined {
    const stored = this.rows.get(id);
    return stored !== undefined && key(stored.tenant) === key(t) ? stored : undefined;
  }

  #write(stored: StoredRow, patch: RecipientIdentityUpdate): RecipientIdentity {
    const next: RecipientIdentity = { ...stored.row, ...patch, updatedAt: TEST_NOW };
    if (next.status === 'verified') {
      for (const other of this.rows.values()) {
        if (
          other.row.id !== next.id &&
          other.tenant.principalId === stored.tenant.principalId &&
          other.row.status === 'verified' &&
          other.row.nullifierHmac === next.nullifierHmac
        ) {
          throw new IdentityConflictError();
        }
      }
    }
    stored.row = next;
    return next;
  }

  tenantOf(identityId: string): Promise<ProjectContext | undefined> {
    return Promise.resolve(this.rows.get(identityId)?.tenant);
  }

  verifiedByNullifier(t: ProjectContext, hmac: string): Promise<RecipientIdentity | undefined> {
    return Promise.resolve(
      [...this.rows.values()].find(
        (s) =>
          s.tenant.principalId === t.principalId &&
          s.row.status === 'verified' &&
          s.row.nullifierHmac === hmac,
      )?.row,
    );
  }

  async applyResult(t: ProjectContext, input: ApplyResultInput): Promise<ApplyOutcome> {
    await Promise.resolve();
    const e = input.event;
    if (
      this.events.some((x) => x.providerAccount === e.providerAccount && x.eventKey === e.eventKey)
    ) {
      return { result: 'duplicate' };
    }
    const stored = this.#owned(t, e.identityId);
    if (stored === undefined) throw new Error('23503: no such identity here');
    const update = input.decide(stored.row);
    // Recorded with the change, or rolled back with it.
    const record = () => {
      this.events.push({
        ...e,
        tenant: t,
        id: randomUUID(),
        projectId: t.projectId,
        receivedAt: TEST_NOW,
      });
    };
    if (update === null) {
      record();
      return { result: 'stale' };
    }
    // A write the unique rule refuses throws before the delivery is recorded.
    const row = this.#write(stored, update);
    record();
    return { result: 'applied', row };
  }

  recipientStatus(t: ProjectContext, recipientId: string): Promise<RecipientStatus | undefined> {
    const found = this.recipients.get(recipientId);
    return Promise.resolve(
      found !== undefined && key(found.tenant) === key(t) ? found.status : undefined,
    );
  }

  identity(t: ProjectContext, recipientId: string): Promise<RecipientIdentity | undefined> {
    return Promise.resolve(
      [...this.rows.values()].find(
        (s) => key(s.tenant) === key(t) && s.row.recipientId === recipientId,
      )?.row,
    );
  }

  createIdentity(t: ProjectContext, recipientId: string): Promise<RecipientIdentity> {
    return Promise.resolve(this.plant(t, recipientId));
  }

  startAttempt(
    t: ProjectContext,
    identityId: string,
    session: PendingIdentitySession,
  ): Promise<void> {
    const stored = this.#owned(t, identityId);
    if (stored !== undefined) {
      this.#write(stored, {
        status: 'pending',
        assurance: 'none',
        expiresAt: null,
        failureReason: null,
        pendingSession: session,
      });
      this.started.push({ tenant: t, identityId });
    }
    return Promise.resolve();
  }
}

export class RecordingAlerts implements SelfAlerts {
  readonly credits: Parameters<SelfAlerts['selfCreditsExhausted']>[0][] = [];
  readonly duplicates: Parameters<SelfAlerts['duplicatePerson']>[0][] = [];

  selfCreditsExhausted(e: Parameters<SelfAlerts['selfCreditsExhausted']>[0]): void {
    this.credits.push(e);
  }

  duplicatePerson(e: Parameters<SelfAlerts['duplicatePerson']>[0]): void {
    this.duplicates.push(e);
  }
}

export class FakeSelfClient implements SelfClient {
  readonly requests: SelfSessionRequest[] = [];
  failure: 'credits_exhausted' | 'hang' | Error | null = null;
  #next = 0;

  createSession(req: SelfSessionRequest): Promise<PendingIdentitySession> {
    if (this.failure === 'hang') return new Promise<PendingIdentitySession>(() => undefined);
    if (this.failure === 'credits_exhausted')
      return Promise.reject(new SelfCreditsExhaustedError());
    if (this.failure !== null) return Promise.reject(this.failure);
    this.requests.push(req);
    this.#next += 1;
    const sessionId = `sess_${String(this.#next)}`;
    return Promise.resolve({
      sessionId,
      url: `https://self.test/session/${sessionId}`,
      expiresAt: new Date(TEST_NOW.getTime() + req.ttlSeconds * 1000),
    });
  }
}

export type SelfOutcome = 'valid' | 'invalid' | 'error' | 'expired';

export interface SelfEventFields {
  readonly externalUuid: string;
  readonly status: SelfOutcome;
  readonly verificationId?: string;
  readonly nullifier?: string | null;
  readonly errorCode?: string | null;
  /** Whole seconds since the epoch. */
  readonly completedAt?: number;
  readonly environment?: SelfEnvironment;
  readonly flowId?: string;
  readonly flowVersion?: string;
}

/** What a webhook POST carries: the exact bytes and the headers. */
export interface SelfDelivery {
  readonly rawBody: Uint8Array;
  readonly headers: WebhookHeaders;
}

/**
 * Builds and signs deliveries as Self would. The proof and the user context
 * fields carry marker values, so a test can prove none of them is stored.
 */
export class FakeSelfProvider {
  /** Made per instance; never a real secret. */
  readonly secret: Buffer = randomBytes(32);
  #count = 0;

  nextVerificationId(): string {
    this.#count += 1;
    return `ver_${String(this.#count)}_${randomBytes(4).toString('hex')}`;
  }

  body(fields: SelfEventFields): Record<string, unknown> {
    return {
      type: 'verification.completed',
      environment: fields.environment ?? 'test',
      flow_id: fields.flowId ?? TEST_FLOW.flowId,
      flow_version: fields.flowVersion ?? TEST_FLOW.flowVersion,
      verification_id: fields.verificationId ?? this.nextVerificationId(),
      external_uuid: fields.externalUuid,
      status: fields.status,
      nullifier:
        fields.nullifier === undefined
          ? fields.status === 'valid'
            ? `nullifier-${randomBytes(8).toString('hex')}`
            : null
          : fields.nullifier,
      error_code: fields.errorCode ?? null,
      completed_at: fields.completedAt ?? TEST_NOW_SECONDS,
      proof: { publicSignals: ['PROOF-MARKER-1', 'PROOF-MARKER-2'], pi_a: ['PROOF-MARKER-3'] },
      user_context_data: 'CONTEXT-MARKER',
    };
  }

  /** Signs the exact bytes at the given time, with this provider's secret unless told otherwise. */
  sign(
    body: unknown,
    time: number = TEST_NOW_SECONDS,
    options: { readonly secret?: Uint8Array; readonly raw?: string } = {},
  ): SelfDelivery {
    const rawBody = new TextEncoder().encode(options.raw ?? JSON.stringify(body));
    const signature = selfSignature(options.secret ?? this.secret, time, rawBody);
    return {
      rawBody,
      headers: { [SELF_SIGNATURE_HEADER]: `t=${String(time)},v1=${signature}` },
    };
  }

  deliver(fields: SelfEventFields, time: number = TEST_NOW_SECONDS): SelfDelivery {
    return this.sign(this.body(fields), time);
  }
}

export const TEST_SELF_CONFIG: SelfConfig = selfConfigSchema.parse(TEST_FLOW);

export interface SelfWorldOptions {
  readonly store?: MemorySelfStore;
  readonly provider?: FakeSelfProvider;
  readonly nullifierKey?: Uint8Array;
  readonly tenant?: ProjectContext;
}

/** One active recipient in one tenant, and the webhook on the memory store. */
export function selfWorld(options: SelfWorldOptions = {}) {
  const store = options.store ?? new MemorySelfStore();
  const provider = options.provider ?? new FakeSelfProvider();
  const alerts = new RecordingAlerts();
  const nullifierKey = options.nullifierKey ?? randomBytes(32);
  const t = options.tenant ?? tenant();
  const recipientId = store.addRecipient(t);
  const lines: string[] = [];
  const handler: SelfWebhookHandler = createSelfWebhook({
    store,
    verifier: hmacSelfWebhookVerifier([provider.secret], TEST_SELF_CONFIG.webhookToleranceSeconds),
    alerts,
    config: TEST_SELF_CONFIG,
    nullifierKey,
    now: () => TEST_NOW,
    log: (line) => lines.push(line),
  });
  return {
    store,
    provider,
    alerts,
    nullifierKey,
    tenant: t,
    recipientId,
    lines,
    handler,
    /** A pending Self row for the recipient, as a started session leaves it. */
    pending(recipient: string = recipientId): RecipientIdentity {
      return store.plant(t, recipient);
    },
    webhook(delivery: SelfDelivery) {
      return handler.handle({ ...delivery, correlationId: 'trace-webhook' });
    },
  };
}

export type SelfWorld = ReturnType<typeof selfWorld>;
