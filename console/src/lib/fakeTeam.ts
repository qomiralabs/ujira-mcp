// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// An in-memory stand in for the /v1 member routes, for mock mode and the
// tests. It keeps the rules a person can meet on the screen: only owners and
// admins manage people, nobody hands out a role above their own, the last
// owner stays, a link works once, and every change needs a wallet
// confirmation from the last five minutes. The server checks all of it again.

import { ApiError } from './api';
import type { FakeAuthApi } from './fakeAuth';
import {
  canManageTeam,
  reaches,
  seesEveryProject,
  type CreatedInvitation,
  type Invitation,
  type TeamApi,
  type TeamMember,
} from './team';
import { v1ErrorText } from './v1';

const STEP_UP_MS = 5 * 60 * 1000;
const INVITE_MS = 72 * 60 * 60 * 1000;

function fail(code: string, status: number, message = '', reason?: string): ApiError {
  return new ApiError(code, v1ErrorText(code, message), status, undefined, undefined, reason);
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return `ujinv_${btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function randomId(): string {
  return crypto.randomUUID();
}

interface Stored extends Invitation {
  readonly principalId: string;
  readonly token: string;
  readonly accepted: boolean;
  readonly revoked: boolean;
}

export interface FakeTeamOptions {
  readonly now?: () => number;
  readonly origin?: string;
}

export function createFakeTeamApi(auth: FakeAuthApi, options: FakeTeamOptions = {}): TeamApi {
  const now = options.now ?? (() => Date.now());
  const origin = options.origin ?? location.origin;
  const others = new Map<string, TeamMember[]>();
  const invitations: Stored[] = [];
  let steppedAt = Number.NEGATIVE_INFINITY;

  function manager() {
    const t = auth.tenant();
    if (!canManageTeam(t.role)) throw fail('FORBIDDEN', 403);
    return t;
  }

  function changing() {
    const t = manager();
    if (now() - steppedAt > STEP_UP_MS) {
      throw fail('STEP_UP_REQUIRED', 403, 'Confirm this change with your wallet first.');
    }
    return t;
  }

  function membersOf(principalId: string): TeamMember[] {
    return others.get(principalId) ?? [];
  }

  function self(): TeamMember {
    const t = auth.tenant();
    return {
      id: t.memberId,
      address: t.address,
      role: t.role,
      status: 'active',
      projectIds: seesEveryProject(t.role) ? null : [t.projectId],
      joinedAt: new Date(0).toISOString(),
    };
  }

  function view(i: Stored): Invitation {
    return {
      id: i.id,
      address: i.address,
      role: i.role,
      projectIds: i.projectIds,
      invitedBy: i.invitedBy,
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
      expired: Date.parse(i.expiresAt) <= now(),
    };
  }

  return {
    list: () => {
      const t = manager();
      return Promise.resolve({
        members: [self(), ...membersOf(t.principalId)],
        invitations: invitations
          .filter((i) => i.principalId === t.principalId && !i.accepted && !i.revoked)
          .map(view),
      });
    },
    invite: (input) => {
      const t = changing();
      if (!reaches(t.role, input.role)) return Promise.reject(fail('FORBIDDEN', 403));
      if (
        input.address === t.address ||
        membersOf(t.principalId).some((m) => m.address === input.address)
      ) {
        return Promise.reject(fail('MEMBER_EXISTS', 409, 'That wallet is already a member'));
      }
      const token = randomToken();
      const stored: Stored = {
        id: randomId(),
        principalId: t.principalId,
        address: input.address,
        role: input.role,
        projectIds: seesEveryProject(input.role) ? [] : [...(input.projectIds ?? [])],
        invitedBy: t.memberId,
        expiresAt: new Date(now() + INVITE_MS).toISOString(),
        createdAt: new Date(now()).toISOString(),
        expired: false,
        token,
        accepted: false,
        revoked: false,
      };
      for (const [at, open] of invitations.entries()) {
        if (open.principalId === t.principalId && open.address === input.address) {
          invitations[at] = { ...open, revoked: true };
        }
      }
      invitations.push(stored);
      const created: CreatedInvitation = {
        invitation: view(stored),
        token,
        link: `${origin}/app/team#invite=${token}`,
      };
      return Promise.resolve(created);
    },
    withdraw: (invitationId) => {
      const t = changing();
      const at = invitations.findIndex(
        (i) =>
          i.id === invitationId && i.principalId === t.principalId && !i.accepted && !i.revoked,
      );
      const found = invitations[at];
      if (found === undefined) return Promise.reject(fail('NOT_FOUND', 404));
      invitations[at] = { ...found, revoked: true };
      return Promise.resolve();
    },
    changeRole: (memberId, input) => {
      const t = changing();
      if (!reaches(t.role, input.role)) return Promise.reject(fail('FORBIDDEN', 403));
      if (memberId === t.memberId) {
        return Promise.reject(fail('LAST_OWNER', 409, 'An organisation keeps at least one owner'));
      }
      const list = membersOf(t.principalId);
      const at = list.findIndex((m) => m.id === memberId);
      const found = list[at];
      if (found === undefined) return Promise.reject(fail('NOT_FOUND', 404));
      if (!reaches(t.role, found.role)) return Promise.reject(fail('FORBIDDEN', 403));
      const changed: TeamMember = {
        ...found,
        role: input.role,
        projectIds: seesEveryProject(input.role)
          ? null
          : [...(input.projectIds ?? found.projectIds ?? [])],
      };
      list[at] = changed;
      return Promise.resolve(changed);
    },
    remove: (memberId) => {
      const t = changing();
      if (memberId === t.memberId) {
        return Promise.reject(fail('LAST_OWNER', 409, 'An organisation keeps at least one owner'));
      }
      const list = membersOf(t.principalId);
      const found = list.find((m) => m.id === memberId);
      if (found === undefined) return Promise.reject(fail('NOT_FOUND', 404));
      if (!reaches(t.role, found.role)) return Promise.reject(fail('FORBIDDEN', 403));
      others.set(
        t.principalId,
        list.filter((m) => m.id !== memberId),
      );
      return Promise.resolve();
    },
    accept: (token) => {
      const at = invitations.findIndex((i) => i.token === token);
      const found = invitations[at];
      const refuse = (reason: string, message: string) =>
        Promise.reject(fail('INVITATION_INVALID', 422, message, reason));
      if (found === undefined) return refuse('UNKNOWN', 'This invitation link is not valid');
      if (found.revoked) return refuse('REVOKED', 'This invitation was withdrawn');
      if (found.accepted) return refuse('USED', 'This invitation was already used');
      if (Date.parse(found.expiresAt) <= now()) {
        return refuse('EXPIRED', 'This invitation has expired; ask for a new one');
      }
      invitations[at] = { ...found, accepted: true };
      const list = membersOf(found.principalId);
      list.push({
        id: randomId(),
        address: found.address,
        role: found.role,
        status: 'active',
        projectIds: seesEveryProject(found.role) ? null : found.projectIds,
        joinedAt: new Date(now()).toISOString(),
      });
      others.set(found.principalId, list);
      return Promise.resolve({
        id: found.principalId,
        name: 'Your organisation',
        role: found.role,
      });
    },
    stepUpChallenge: () => {
      const t = auth.tenant();
      return Promise.resolve({
        challengeId: randomId(),
        message: `${new URL(origin).host} asks you to confirm a sensitive change with your wallet.\nAddress: ${t.address}`,
      });
    },
    stepUp: (_challengeId, signature) => {
      if (signature === '') return Promise.reject(fail('STEP_UP_FAILED', 422));
      steppedAt = now();
      return Promise.resolve();
    },
  };
}
