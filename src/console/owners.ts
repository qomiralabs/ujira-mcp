// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Who may act for a console mandate once sign in is on. The console was built
// without a login, so its payout routes and mandate MCP answered anyone who
// knew a contract id, and the agent key it signs with is shared. With sign in
// on, a mandate answers in full only to a session that may act for it: the
// wallet that owns it on chain, signed in, or a member of the project the
// store filed it under whose role allows the action, the rule /v1 applies.
//
// The session comes from the same cookie and the same sign in service as
// /v1, so a session that ends there ends here too.

import type { IncomingMessage } from 'node:http';

import { SignInError, type ActiveSession, type SignIn } from '../auth/sign-in.js';
import { SESSION_COOKIE } from '../auth/session-token.js';
import { can } from '../tenancy/roles.js';
import type { MandateEntry } from './registry.js';

export type OwnerAction = 'read' | 'write';

/** A live session, asked about one mandate at a time. */
export interface OwnerSession {
  mayAct(mandate: Pick<MandateEntry, 'id' | 'principal'>, action: OwnerAction): Promise<boolean>;
}

export interface ConsoleOwners {
  /** The live session the request carries, or undefined when it carries none. */
  sessionOf(req: IncomingMessage): Promise<OwnerSession | undefined>;
}

export interface SessionOwnersOptions {
  readonly signIn: Pick<SignIn, 'resolve'>;
  /** The app origin, such as https://ujira.co. */
  readonly origin: string;
  /** The project a console mandate is filed under, when the store keeps tenants. */
  readonly tenantOf?: (contract: string) => Promise<{ readonly projectId: string } | undefined>;
}

/** The session cookie's value, the first one when a browser sends two, or undefined. */
export function sessionCookie(header: string | undefined): string | undefined {
  for (const pair of (header ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at < 0 || pair.slice(0, at).trim() !== SESSION_COOKIE) continue;
    const value = pair.slice(at + 1).trim();
    return value === '' ? undefined : value;
  }
  return undefined;
}

async function resolved(
  signIn: Pick<SignIn, 'resolve'>,
  token: string,
  projectId: string | null,
): Promise<ActiveSession | undefined> {
  try {
    return await signIn.resolve(token, projectId);
  } catch (error) {
    // A refusal means no session; anything else, such as the database being
    // down, is a failure the caller must see rather than a quiet no.
    if (error instanceof SignInError) return undefined;
    throw error;
  }
}

export function sessionOwners(o: SessionOwnersOptions): ConsoleOwners {
  return {
    async sessionOf(req) {
      const token = sessionCookie(req.headers.cookie);
      if (token === undefined) return undefined;
      const session = await resolved(o.signIn, token, null);
      if (session === undefined) return undefined;
      // Browsers send Origin on every write, so a write naming another site
      // is a forged one; a client with no Origin is not a browser, and only
      // holds the cookie if the person gave it to them.
      const origin = req.headers.origin;
      const sameSite = origin === undefined || origin === o.origin;
      // A wallet's mandates share one project, so a list asks once, not per mandate.
      const inProject = new Map<string, Promise<ActiveSession | undefined>>();
      return {
        async mayAct(mandate, action) {
          if (action === 'write' && !sameSite) return false;
          if (session.walletAddress === mandate.principal) return true;
          const tenant = await o.tenantOf?.(mandate.id);
          if (tenant === undefined) return false;
          let scoped = inProject.get(tenant.projectId);
          if (scoped === undefined) {
            scoped = resolved(o.signIn, token, tenant.projectId);
            inProject.set(tenant.projectId, scoped);
          }
          const access = (await scoped)?.access;
          return access?.projectId === tenant.projectId && can(access.role, action);
        },
      };
    },
  };
}
