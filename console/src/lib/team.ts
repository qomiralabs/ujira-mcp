// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The people in an organisation, on /v1: who is in it, inviting a wallet,
// changing or ending someone's role, withdrawing an invitation, accepting
// one, and the wallet confirmation (step up) every change asks for first.
// The server decides every rule again; what is here only keeps a person from
// asking for something it will refuse.

import * as z from 'zod/mini';

import { ApiError } from './api';
import type { V1Transport } from './v1';

const id = z.string().check(z.minLength(1));

export const memberSchema = z.looseObject({
  id,
  address: z.string(),
  role: z.string(),
  status: z.string(),
  // Null for an owner or an admin, who open every project.
  projectIds: z.nullable(z.array(z.string())),
  joinedAt: z.string(),
});
export type TeamMember = z.infer<typeof memberSchema>;

export const invitationSchema = z.looseObject({
  id,
  address: z.string(),
  role: z.string(),
  projectIds: z.array(z.string()),
  invitedBy: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
  expired: z.boolean(),
});
export type Invitation = z.infer<typeof invitationSchema>;

export const teamSchema = z.looseObject({
  members: z.array(memberSchema),
  invitations: z.array(invitationSchema),
});
export type Team = z.infer<typeof teamSchema>;

export const createdInvitationSchema = z.looseObject({
  invitation: invitationSchema,
  token: z.string().check(z.minLength(1)),
  link: z.string().check(z.minLength(1)),
});
export type CreatedInvitation = z.infer<typeof createdInvitationSchema>;

const changedSchema = z.looseObject({ member: memberSchema });
const joinedSchema = z.looseObject({
  principal: z.looseObject({ id, name: z.string(), role: z.string() }),
});
const challengeSchema = z.looseObject({
  challengeId: id,
  message: z.string(),
  expiresAt: z.string(),
});
const steppedSchema = z.looseObject({ steppedUpUntil: z.string() });

export type Role = 'owner' | 'admin' | 'developer' | 'viewer';

/** Every role, highest first, with what it may do in one line. */
export const ROLE_CHOICES: readonly { value: Role; label: string; hint: string }[] = [
  { value: 'owner', label: 'Owner', hint: 'Everything, including other owners' },
  { value: 'admin', label: 'Admin', hint: 'Every project, keys and people, but not owners' },
  { value: 'developer', label: 'Developer', hint: 'Reads and pays in the projects you pick' },
  { value: 'viewer', label: 'Viewer', hint: 'Reads the projects you pick' },
];

const RANK: Readonly<Record<string, number>> = { owner: 4, admin: 3, developer: 2, viewer: 1 };

/** Whether someone with `actor` may hand out `target`, or change someone who holds it. */
export function reaches(actor: string, target: string): boolean {
  const a = RANK[actor];
  const t = RANK[target];
  return a !== undefined && t !== undefined && a >= t;
}

/** Owners and admins manage people; the server refuses everyone else. */
export function canManageTeam(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

/** Owners and admins open every project, so they get no project list. */
export function seesEveryProject(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

export function roleLabel(role: string): string {
  return ROLE_CHOICES.find((r) => r.value === role)?.label ?? role;
}

const INVITE_TOKEN = /^ujinv_[A-Za-z0-9_-]{43}$/;

/** The invitation secret in a link's fragment, `#invite=<token>`, or null. */
export function inviteTokenFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const token = params.get('invite');
  return token !== null && INVITE_TOKEN.test(token) ? token : null;
}

/** True when the server asks for a fresh wallet confirmation first. */
export function needsStepUp(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'STEP_UP_REQUIRED';
}

export interface InviteInput {
  readonly address: string;
  readonly role: Role;
  readonly projectIds?: readonly string[] | undefined;
}

export interface TeamApi {
  list: () => Promise<Team>;
  invite: (input: InviteInput) => Promise<CreatedInvitation>;
  withdraw: (invitationId: string) => Promise<void>;
  changeRole: (
    memberId: string,
    input: { role: Role; projectIds?: readonly string[] | undefined },
  ) => Promise<TeamMember>;
  remove: (memberId: string) => Promise<void>;
  /** Joins the organisation the link names; its id, name and your role there. */
  accept: (token: string) => Promise<{ id: string; name: string; role: string }>;
  /** A one time message for the signed in wallet to sign. */
  stepUpChallenge: () => Promise<{ challengeId: string; message: string }>;
  stepUp: (challengeId: string, signature: string) => Promise<void>;
}

function withProjects(projectIds: readonly string[] | undefined): { projectIds?: string[] } {
  return projectIds === undefined ? {} : { projectIds: [...projectIds] };
}

export function createHttpTeamApi(t: V1Transport): TeamApi {
  return {
    list: () => t.json(teamSchema, { method: 'GET', path: '/v1/members' }),
    invite: (input) =>
      t.json(createdInvitationSchema, {
        method: 'POST',
        path: '/v1/invitations',
        body: { address: input.address, role: input.role, ...withProjects(input.projectIds) },
      }),
    withdraw: (invitationId) =>
      t.send({ method: 'DELETE', path: `/v1/invitations/${encodeURIComponent(invitationId)}` }),
    changeRole: async (memberId, input) =>
      (
        await t.json(changedSchema, {
          method: 'PATCH',
          path: `/v1/members/${encodeURIComponent(memberId)}`,
          body: { role: input.role, ...withProjects(input.projectIds) },
        })
      ).member,
    remove: (memberId) =>
      t.send({ method: 'DELETE', path: `/v1/members/${encodeURIComponent(memberId)}` }),
    accept: async (token) =>
      (
        await t.json(joinedSchema, {
          method: 'POST',
          path: '/v1/invitations/accept',
          body: { token },
        })
      ).principal,
    stepUpChallenge: () =>
      t.json(challengeSchema, { method: 'POST', path: '/v1/auth/step-up/challenge' }),
    stepUp: async (challengeId, signature) => {
      await t.json(steppedSchema, {
        method: 'POST',
        path: '/v1/auth/step-up',
        body: { challengeId, signature },
      });
    },
  };
}
