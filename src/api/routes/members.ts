// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The people in an organisation, from the dashboard: listing them, inviting a
// wallet, changing or ending someone's role, withdrawing an invitation, and
// accepting one. Plus step up, the fresh wallet signature every change here
// asks for first.
//
// Each route but accepting names a project in Ujira-Project, like every
// project route, and needs a role that may manage members there; the
// organisation is the project's. An API key never reaches any of them.
//
// The invitation secret is in the answer to its creation and nowhere else:
// not in the database, not in a log, not in a later list.

import { z } from 'zod';

import type { SignIn } from '../../auth/sign-in.js';
import { StepUpError, type StepUp } from '../../auth/step-up.js';
import { MembersError, type MemberActor, type Members } from '../../tenancy/members.js';
import type { V1Context } from '../context.js';
import { ApiError, type ApiErrorCode } from '../errors.js';
import { defineRoute, type Route } from '../route.js';
import {
  clientOf,
  requireProjectSession,
  requireSession,
  type SessionOptions,
} from '../session.js';

export interface MemberRouteOptions extends SessionOptions {
  readonly signIn: SignIn;
  readonly members: Members;
  readonly stepUp: StepUp;
}

/** A refused caller may try again after this many seconds; buckets refill every second. */
const RETRY_AFTER_SECONDS = '1';

const ROLE_NAMES = ['owner', 'admin', 'developer', 'viewer'] as const;

const projectIds = z.array(z.uuid()).max(1000);

const idParams = z.object({ id: z.uuid() }).strict();

const memberView = z
  .object({
    id: z.string(),
    address: z.string(),
    role: z.string(),
    status: z.string(),
    // Null for an owner or an admin, who open every project.
    projectIds: z.array(z.string()).nullable(),
    joinedAt: z.string(),
  })
  .strict();

const invitationView = z
  .object({
    id: z.string(),
    address: z.string(),
    role: z.string(),
    projectIds: z.array(z.string()),
    invitedBy: z.string(),
    expiresAt: z.string(),
    createdAt: z.string(),
    expired: z.boolean(),
  })
  .strict();

const principalView = z.object({ id: z.string(), name: z.string(), role: z.string() }).strict();

function apiErrorOf(error: unknown): unknown {
  if (error instanceof StepUpError) {
    switch (error.code) {
      case 'STEP_UP_REQUIRED':
        return new ApiError('STEP_UP_REQUIRED', 'Confirm this change with your wallet first');
      case 'STEP_UP_FAILED':
        return new ApiError('STEP_UP_FAILED', 'The wallet confirmation did not hold; try again');
      case 'RATE_LIMITED':
        return new ApiError('RATE_LIMITED', 'Too many confirmations; try again shortly', {
          headers: { 'retry-after': RETRY_AFTER_SECONDS },
        });
    }
  }
  if (!(error instanceof MembersError)) return error;
  switch (error.code) {
    case 'ADDRESS_INVALID':
      return new ApiError('INVALID_REQUEST', 'The request does not match the schema', {
        details: [{ path: 'body.address', issue: 'invalid_address' }],
      });
    case 'PROJECTS_INVALID':
      return new ApiError('INVALID_REQUEST', error.message, {
        details: [{ path: 'body.projectIds', issue: 'invalid_projects' }],
      });
    case 'RATE_LIMITED':
      return new ApiError('RATE_LIMITED', error.message, {
        headers: { 'retry-after': RETRY_AFTER_SECONDS },
      });
    case 'INVITATION_INVALID':
      return new ApiError(
        'INVITATION_INVALID',
        error.message,
        error.reason === undefined ? {} : { reason: error.reason },
      );
    // The service's own fixed sentences, which name nothing the caller sent.
    case 'NOT_FOUND':
    case 'FORBIDDEN':
    case 'MEMBER_EXISTS':
    case 'LAST_OWNER':
    case 'SESSION_INVALID':
      return new ApiError(error.code, error.message);
  }
}

async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw apiErrorOf(error);
  }
}

const MANAGE_ERRORS: readonly ApiErrorCode[] = [
  'SESSION_INVALID',
  'ORIGIN_NOT_ALLOWED',
  'FORBIDDEN',
  'NOT_FOUND',
  'DB_UNAVAILABLE',
];

const CHANGE_ERRORS: readonly ApiErrorCode[] = [...MANAGE_ERRORS, 'STEP_UP_REQUIRED'];

export function memberRoutes(o: MemberRouteOptions): Route[] {
  const session: SessionOptions = { signIn: o.signIn, origin: o.origin };

  async function manager(c: V1Context, write: boolean): Promise<MemberActor> {
    const caller = await requireProjectSession(c, session, {
      write,
      permission: 'manage_members',
    });
    return {
      principalId: caller.principalId,
      projectId: caller.projectId,
      memberId: caller.memberId,
      role: caller.role,
      session: caller.session,
    };
  }

  const list = defineRoute({
    method: 'get',
    path: '/v1/members',
    operationId: 'listMembers',
    summary: 'List the members and open invitations of the organisation',
    description:
      'Owners and admins of the project named in Ujira-Project see every member of its organisation, the projects each one below admin may open, and every invitation not yet accepted or withdrawn.',
    tags: ['members'],
    response: z
      .object({ members: z.array(memberView), invitations: z.array(invitationView) })
      .strict(),
    errors: [...MANAGE_ERRORS],
    handler: async (_input, c) => {
      const actor = await manager(c, false);
      return call(() => o.members.list(actor));
    },
  });

  const invite = defineRoute({
    method: 'post',
    path: '/v1/invitations',
    operationId: 'createInvitation',
    summary: 'Invite a wallet into the organisation',
    description:
      'Makes a single use invitation for one wallet, with a role at or below your own and, below admin, the projects it may open. The link works for 72 hours, only for that wallet, and is shown in this answer alone. A new invitation for the same wallet withdraws the one before. Needs a step up.',
    tags: ['members'],
    body: z
      .object({
        address: z.string().min(1).max(128),
        role: z.enum(ROLE_NAMES),
        projectIds: projectIds.optional(),
      })
      .strict(),
    status: 201,
    response: z
      .object({
        invitation: invitationView,
        /** The secret. This answer is the only time anyone sees it. */
        token: z.string(),
        link: z.string(),
      })
      .strict(),
    errors: [...CHANGE_ERRORS, 'MEMBER_EXISTS', 'RATE_LIMITED'],
    handler: async ({ body }, c) => {
      const actor = await manager(c, true);
      const created = await call(() =>
        o.members.invite(
          actor,
          { address: body.address, role: body.role, projectIds: body.projectIds },
          clientOf(c),
          c.get('requestId'),
        ),
      );
      // The secret goes in the fragment, which a browser never sends to a
      // server, so no access log or proxy sees it.
      return { ...created, link: `${o.origin}/app/team#invite=${created.token}` };
    },
  });

  const revoke = defineRoute({
    method: 'delete',
    path: '/v1/invitations/{id}',
    operationId: 'revokeInvitation',
    summary: 'Withdraw an invitation',
    description:
      'The link stops working at once. An invitation already accepted or withdrawn answers NOT_FOUND. Needs a step up.',
    tags: ['members'],
    params: idParams,
    response: z.object({ revoked: z.literal(true) }).strict(),
    errors: [...CHANGE_ERRORS],
    handler: async ({ params }, c) => {
      const actor = await manager(c, true);
      await call(() => o.members.revokeInvitation(actor, params.id, c.get('requestId')));
      return { revoked: true as const };
    },
  });

  const change = defineRoute({
    method: 'patch',
    path: '/v1/members/{id}',
    operationId: 'changeMemberRole',
    summary: "Change a member's role and projects",
    description:
      'Gives a member a role at or below your own; a member above you cannot be changed. Below admin, projectIds replaces the projects they may open, and leaving it out keeps them. The last owner cannot be demoted. Needs a step up.',
    tags: ['members'],
    params: idParams,
    body: z.object({ role: z.enum(ROLE_NAMES), projectIds: projectIds.optional() }).strict(),
    response: z.object({ member: memberView }).strict(),
    errors: [...CHANGE_ERRORS, 'LAST_OWNER'],
    handler: async ({ params, body }, c) => {
      const actor = await manager(c, true);
      const member = await call(() =>
        o.members.changeRole(
          actor,
          params.id.toLowerCase(),
          { role: body.role, projectIds: body.projectIds },
          c.get('requestId'),
        ),
      );
      return { member };
    },
  });

  const remove = defineRoute({
    method: 'delete',
    path: '/v1/members/{id}',
    operationId: 'removeMember',
    summary: 'Remove a member',
    description:
      'Ends their access to every project of the organisation on their next request. A member above you cannot be removed, and neither can the last owner. Needs a step up.',
    tags: ['members'],
    params: idParams,
    response: z.object({ removed: z.literal(true) }).strict(),
    errors: [...CHANGE_ERRORS, 'LAST_OWNER'],
    handler: async ({ params }, c) => {
      const actor = await manager(c, true);
      await call(() => o.members.remove(actor, params.id.toLowerCase(), c.get('requestId')));
      return { removed: true as const };
    },
  });

  const accept = defineRoute({
    method: 'post',
    path: '/v1/invitations/accept',
    operationId: 'acceptInvitation',
    summary: 'Join an organisation with an invitation',
    description:
      'For the signed in person, who must hold the invited wallet. Spends the invitation. A link that is unknown, withdrawn, used, lapsed or for another wallet answers INVITATION_INVALID with a reason, and stays as it was.',
    tags: ['members'],
    body: z.object({ token: z.string().min(1).max(128) }).strict(),
    response: z.object({ principal: principalView }).strict(),
    errors: ['SESSION_INVALID', 'ORIGIN_NOT_ALLOWED', 'INVITATION_INVALID', 'RATE_LIMITED'],
    handler: async ({ body }, c) => {
      const active = await requireSession(c, session, { write: true });
      const joined = await call(() =>
        o.members.accept(active, body.token, clientOf(c), c.get('requestId')),
      );
      const principal = (await o.signIn.principals(active)).find(
        (p) => p.principalId === joined.principalId,
      );
      return {
        principal: {
          id: joined.principalId,
          name: principal?.name ?? '',
          role: joined.role,
        },
      };
    },
  });

  const stepUpChallenge = defineRoute({
    method: 'post',
    path: '/v1/auth/step-up/challenge',
    operationId: 'createStepUpChallenge',
    summary: 'Get a one time message to confirm a sensitive change',
    description:
      'For the signed in wallet to sign. It lapses after 10 minutes and can be used once.',
    tags: ['auth'],
    status: 201,
    response: z
      .object({ challengeId: z.string(), message: z.string(), expiresAt: z.string() })
      .strict(),
    errors: ['SESSION_INVALID', 'ORIGIN_NOT_ALLOWED', 'RATE_LIMITED', 'DB_UNAVAILABLE'],
    handler: async (_input, c) => {
      const active = await requireSession(c, session, { write: true });
      return call(() => o.stepUp.challenge(active, clientOf(c)));
    },
  });

  const stepUp = defineRoute({
    method: 'post',
    path: '/v1/auth/step-up',
    operationId: 'stepUp',
    summary: 'Confirm with the wallet before a sensitive change',
    description:
      'Trades the signed step up message for five minutes in which this session may change members and invitations. A reused, lapsed or wrongly signed message answers STEP_UP_FAILED.',
    tags: ['auth'],
    body: z
      .object({
        challengeId: z.uuid(),
        // A 64 byte signature in base64 or hex; the verifier checks which.
        signature: z.string().min(1).max(256),
      })
      .strict(),
    response: z.object({ steppedUpUntil: z.string() }).strict(),
    errors: [
      'SESSION_INVALID',
      'ORIGIN_NOT_ALLOWED',
      'STEP_UP_FAILED',
      'RATE_LIMITED',
      'DB_UNAVAILABLE',
    ],
    handler: async ({ body }, c) => {
      const active = await requireSession(c, session, { write: true });
      const confirmed = await call(() => o.stepUp.confirm(active, body, c.get('requestId')));
      return { steppedUpUntil: confirmed.validUntil.toISOString() };
    },
  });

  return [list, invite, revoke, change, remove, accept, stepUpChallenge, stepUp];
}
