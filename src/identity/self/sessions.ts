// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Starting a Self Pre-KYC session for a recipient. The identity row's id is
// what Self sends back with the result, so the row exists before the session
// does, and an unexpired session is handed back rather than paid for twice.
//
// Nothing here is reachable over HTTP yet: the step that sends a recipient to
// Self belongs to the onboarding widget, and Self's session API is wired in
// once its account exists. The rules it asks for are fixed in config.ts.

import { z } from 'zod';

import type { ProjectContext } from '../../db/index.js';
import { SELF_SESSION_TTL_SECONDS, selfFlowRules, type SelfConfig } from './config.js';
import {
  SelfCreditsExhaustedError,
  SelfInputError,
  SelfSessionRefusedError,
  SelfUnavailableError,
} from './errors.js';
import type { SelfAlerts, SelfClient, SelfIdentityStore } from './ports.js';

export interface StartSelfSessionRequest {
  readonly recipientId: string;
  readonly returnUrl: string;
}

export interface StartedSelfSession {
  readonly identityId: string;
  readonly sessionId: string;
  /** Self's page the recipient opens. It carries no personal data. */
  readonly url: string;
  readonly expiresAt: Date;
  /** True when an unexpired session was handed back instead of a new one. */
  readonly reused: boolean;
}

export interface SelfSessionPorts {
  readonly store: SelfIdentityStore;
  readonly client: SelfClient;
  readonly alerts: SelfAlerts;
  readonly config: SelfConfig;
  readonly now?: () => Date;
}

export interface SelfSessions {
  start(
    tenant: ProjectContext,
    req: StartSelfSessionRequest,
    correlationId: string,
  ): Promise<StartedSelfSession>;
}

const startSchema = z.strictObject({
  recipientId: z.uuid(),
  returnUrl: z.url({ protocol: /^https$/ }).max(2048),
});

// Settles when the work does or when the signal fires, whichever is first, so
// a client that ignores its signal still cannot hold a request past it.
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(
          error instanceof Error ? error : new Error('the Self client failed', { cause: error }),
        );
      },
    );
  });
}

export function createSelfSessions(ports: SelfSessionPorts): SelfSessions {
  const { config, store } = ports;
  const now = ports.now ?? (() => new Date());

  return {
    async start(tenant, raw, correlationId) {
      const parsed = startSchema.safeParse(raw);
      if (!parsed.success) {
        throw new SelfInputError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
      }
      const { recipientId, returnUrl } = parsed.data;
      const status = await store.recipientStatus(tenant, recipientId);
      if (status === undefined) throw new SelfSessionRefusedError('recipient_not_found');
      if (status !== 'active') throw new SelfSessionRefusedError('recipient_inactive');

      const at = now();
      let row = await store.identity(tenant, recipientId);
      if (row?.status === 'verified' && row.expiresAt !== null && row.expiresAt > at) {
        throw new SelfSessionRefusedError('already_verified');
      }
      if (row?.pendingSession != null && row.pendingSession.expiresAt > at) {
        return { ...row.pendingSession, identityId: row.id, reused: true };
      }
      row ??= await store.createIdentity(tenant, recipientId);

      const signal = AbortSignal.timeout(config.callTimeoutMs);
      let session;
      try {
        session = await bounded(
          ports.client.createSession(
            {
              environment: config.environment,
              flowId: config.flowId,
              flowVersion: config.flowVersion,
              rules: selfFlowRules(config),
              externalUuid: row.id,
              returnUrl,
              ttlSeconds: SELF_SESSION_TTL_SECONDS,
            },
            { correlationId, signal },
          ),
          signal,
        );
      } catch (error) {
        if (error instanceof SelfCreditsExhaustedError) {
          ports.alerts.selfCreditsExhausted({ environment: config.environment, correlationId });
          throw new SelfUnavailableError({ cause: error });
        }
        // Out of time is Self being unavailable; anything else is the
        // client's own error and goes up as it is.
        if (signal.aborted) throw new SelfUnavailableError({ cause: error });
        throw error;
      }
      await store.startAttempt(tenant, row.id, session);
      return { ...session, identityId: row.id, reused: false };
    },
  };
}
