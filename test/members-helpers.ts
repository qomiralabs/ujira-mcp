// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Members, invitations and step up on /v1 in memory: the tenancy store from
// tenancy-helpers.ts with the database's member rules added. A member below
// admin resolves only the projects listed for them; an invitation is found by
// its hash, accepted once, by its own wallet, while it is live and its sender
// still may grant its role; a change that leaves a principal with no active
// owner is refused, as the trigger refuses it. The same routes run against
// Postgres in members-routes.db.test.ts.

import { randomUUID } from 'node:crypto';

import type { Keypair } from '@stellar/stellar-sdk';

import { createV1App, type V1App } from '../src/api/app.js';
import { authRoutes } from '../src/api/routes/auth.js';
import { memberRoutes } from '../src/api/routes/members.js';
import { tenancyRoutes } from '../src/api/routes/tenancy.js';
import { SignIn } from '../src/auth/sign-in.js';
import { StepUp, type StepUpStore } from '../src/auth/step-up.js';
import type {
  InvitationAcceptance,
  Member,
  MemberInvitation,
  MemberProjectGrant,
  MemberRole,
  ProjectContext,
  ResolvedSession,
  SessionProject,
} from '../src/db/index.js';
import {
  Members,
  type MemberRefusal,
  type MembersStore,
  type StoreResult,
} from '../src/tenancy/members.js';
import { Tenancy } from '../src/tenancy/tenancy.js';
import {
  clientFor,
  ORIGIN,
  signBase64,
  START,
  verifier,
  type Answer,
  type Call,
  type Clock,
} from './sign-in-helpers.js';
import { MemoryTenancyStore } from './tenancy-helpers.js';

interface StoredInvitation extends MemberInvitation {
  readonly tokenHex: string;
}

const sees = (role: string): boolean => role === 'owner' || role === 'admin';

export class MemoryMembersStore extends MemoryTenancyStore implements MembersStore, StepUpStore {
  readonly invitations: StoredInvitation[] = [];
  /** principal|member to the projects they may open. */
  readonly grants = new Map<string, Set<string>>();
  /** principal|member of people removed, with the role they held. */
  readonly removed = new Map<string, string>();
  readonly joined = new Map<string, Date>();
  readonly stepped = new Map<string, number>();
  readonly auditActions: string[] = [];

  private walletOf(memberId: string): string {
    for (const [wallet, id] of this.members) if (id === memberId) return wallet;
    throw new Error('no such member');
  }

  private grantKey(principalId: string, memberId: string): string {
    return `${principalId}|${memberId}`;
  }

  private membersOf(principalId: string): Member[] {
    const found: Member[] = [];
    for (const [memberId, list] of this.memberships) {
      const membership = list.find((p) => p.principalId === principalId);
      if (membership === undefined) continue;
      found.push({
        memberId,
        walletAddress: this.walletOf(memberId),
        role: membership.role as MemberRole,
        status: 'active',
        createdAt: this.joined.get(this.grantKey(principalId, memberId)) ?? new Date(START),
      });
    }
    for (const [key, role] of this.removed) {
      const [principal, memberId] = key.split('|');
      if (principal !== principalId || memberId === undefined) continue;
      found.push({
        memberId,
        walletAddress: this.walletOf(memberId),
        role: role as MemberRole,
        status: 'removed',
        createdAt: new Date(START),
      });
    }
    return found.sort((a, b) => a.memberId.localeCompare(b.memberId));
  }

  private memberIn(principalId: string, memberId: string): Member | undefined {
    return this.membersOf(principalId).find((m) => m.memberId === memberId);
  }

  private setRole(principalId: string, memberId: string, role: string): void {
    this.memberships.set(
      memberId,
      (this.memberships.get(memberId) ?? []).map((p) =>
        p.principalId === principalId ? { ...p, role } : p,
      ),
    );
  }

  private ownersLeft(principalId: string, without: string, newRole?: string): boolean {
    return this.membersOf(principalId).some(
      (m) =>
        m.status === 'active' &&
        (m.memberId === without ? newRole === 'owner' : m.role === 'owner'),
    );
  }

  /** Lists projects for a member below admin, as member_access_replace would. */
  grantProjects(principalId: string, memberId: string, projectIds: readonly string[]): void {
    this.grants.set(this.grantKey(principalId, memberId), new Set(projectIds));
  }

  private allowed(principalId: string, memberId: string, role: string, projectId: string): boolean {
    return (
      sees(role) || (this.grants.get(this.grantKey(principalId, memberId))?.has(projectId) ?? false)
    );
  }

  override addMember(walletAddress: string, principalId: string, role: MemberRole): void {
    super.addMember(walletAddress, principalId, role);
    this.joined.set(
      this.grantKey(principalId, this.memberOf(walletAddress)),
      new Date(this.clock.now),
    );
  }

  override async resolveSession(
    tokenSha256: Buffer,
    projectId: string | null = null,
  ): Promise<ResolvedSession | undefined> {
    const resolved = await super.resolveSession(tokenSha256, projectId);
    const access = resolved?.access;
    if (resolved === undefined || access === null || access === undefined) return resolved;
    return this.allowed(access.principalId, resolved.memberId, access.role, access.projectId)
      ? resolved
      : { ...resolved, access: null };
  }

  override async projects(tokenSha256: Buffer): Promise<SessionProject[]> {
    const listed = await super.projects(tokenSha256);
    const row = this.live(tokenSha256);
    if (row === undefined) return [];
    const roles = new Map(
      (this.memberships.get(row.memberId) ?? []).map((p) => [p.principalId, p.role]),
    );
    return listed.filter((p) =>
      this.allowed(p.principalId, row.memberId, roles.get(p.principalId) ?? '', p.projectId),
    );
  }

  // Step up.
  markSteppedUp(tokenSha256: Buffer): Promise<boolean> {
    this.check();
    if (this.live(tokenSha256) === undefined) return Promise.resolve(false);
    this.stepped.set(tokenSha256.toString('hex'), this.clock.now);
    return Promise.resolve(true);
  }

  steppedUpWithin(tokenSha256: Buffer, seconds: number): Promise<boolean> {
    this.check();
    const at = this.stepped.get(tokenSha256.toString('hex'));
    return Promise.resolve(
      this.live(tokenSha256) !== undefined &&
        at !== undefined &&
        at > this.clock.now - seconds * 1000,
    );
  }

  // Members.
  roster(context: ProjectContext) {
    this.check();
    const grants: MemberProjectGrant[] = [];
    for (const [key, projects] of this.grants) {
      const [principal, memberId] = key.split('|');
      if (principal !== context.principalId || memberId === undefined) continue;
      for (const projectId of projects) {
        grants.push({ memberId, projectId, grantedBy: null, createdAt: new Date(START) });
      }
    }
    return Promise.resolve({
      members: this.membersOf(context.principalId),
      grants,
      projectIds: [...this.projectRows.values()]
        .filter((p) => p.principalId === context.principalId)
        .map((p) => p.id),
    });
  }

  openInvitations(context: ProjectContext): Promise<readonly MemberInvitation[]> {
    this.check();
    return Promise.resolve(
      this.invitations.filter(
        (i) =>
          i.principalId === context.principalId && i.acceptedAt === null && i.revokedAt === null,
      ),
    );
  }

  invite(
    context: ProjectContext,
    input: Parameters<MembersStore['invite']>[1],
    decide: Parameters<MembersStore['invite']>[2],
  ): Promise<StoreResult<MemberInvitation>> {
    this.check();
    const all = this.membersOf(context.principalId);
    const refusal = decide(
      all.find((m) => m.memberId === input.actorMemberId),
      all.find((m) => m.walletAddress === input.walletAddress),
    );
    if (refusal !== undefined) return Promise.resolve({ ok: false, refusal });
    const now = new Date(this.clock.now);
    for (const [at, open] of this.invitations.entries()) {
      if (
        open.principalId === context.principalId &&
        open.walletAddress === input.walletAddress &&
        open.acceptedAt === null &&
        open.revokedAt === null
      ) {
        this.invitations[at] = { ...open, revokedAt: now };
      }
    }
    const invitation: StoredInvitation = {
      id: randomUUID(),
      principalId: context.principalId,
      projectId: context.projectId,
      walletAddress: input.walletAddress,
      role: input.role,
      projectIds: [...input.projectIds],
      invitedBy: input.actorMemberId,
      expiresAt: input.expiresAt,
      acceptedAt: null,
      acceptedMemberId: null,
      revokedAt: null,
      createdAt: now,
      tokenHex: input.tokenSha256.toString('hex'),
    };
    this.invitations.push(invitation);
    this.auditActions.push('member.invited');
    return Promise.resolve({ ok: true, value: invitation });
  }

  revokeInvitation(
    context: ProjectContext,
    input: Parameters<MembersStore['revokeInvitation']>[1],
    decide: Parameters<MembersStore['revokeInvitation']>[2],
  ): Promise<StoreResult<MemberInvitation>> {
    this.check();
    const at = this.invitations.findIndex(
      (i) => i.id === input.invitationId && i.principalId === context.principalId,
    );
    const invitation = this.invitations[at];
    const refusal = decide(this.memberIn(context.principalId, input.actorMemberId), invitation);
    if (refusal !== undefined) return Promise.resolve({ ok: false, refusal });
    if (invitation === undefined) return Promise.resolve({ ok: false, refusal: 'NOT_FOUND' });
    const revoked = { ...invitation, revokedAt: new Date(this.clock.now) };
    this.invitations[at] = revoked;
    return Promise.resolve({ ok: true, value: revoked });
  }

  changeRole(
    context: ProjectContext,
    input: Parameters<MembersStore['changeRole']>[1],
    decide: Parameters<MembersStore['changeRole']>[2],
  ): Promise<StoreResult<Member>> {
    this.check();
    const target = this.memberIn(context.principalId, input.memberId);
    const refusal: MemberRefusal | undefined = decide(
      this.memberIn(context.principalId, input.actorMemberId),
      target,
    );
    if (refusal !== undefined) return Promise.resolve({ ok: false, refusal });
    if (target === undefined) return Promise.resolve({ ok: false, refusal: 'NOT_FOUND' });
    if (!this.ownersLeft(context.principalId, input.memberId, input.role)) {
      return Promise.resolve({ ok: false, refusal: 'LAST_OWNER' });
    }
    this.setRole(context.principalId, input.memberId, input.role);
    if (input.projectIds !== undefined) {
      this.grantProjects(context.principalId, input.memberId, input.projectIds);
    }
    this.auditActions.push('member.role_changed');
    return Promise.resolve({ ok: true, value: { ...target, role: input.role } });
  }

  remove(
    context: ProjectContext,
    input: Parameters<MembersStore['remove']>[1],
    decide: Parameters<MembersStore['remove']>[2],
  ): Promise<StoreResult<Member>> {
    this.check();
    const target = this.memberIn(context.principalId, input.memberId);
    const refusal = decide(this.memberIn(context.principalId, input.actorMemberId), target);
    if (refusal !== undefined) return Promise.resolve({ ok: false, refusal });
    if (target === undefined) return Promise.resolve({ ok: false, refusal: 'NOT_FOUND' });
    if (!this.ownersLeft(context.principalId, input.memberId)) {
      return Promise.resolve({ ok: false, refusal: 'LAST_OWNER' });
    }
    this.removeMember(target.walletAddress, context.principalId);
    this.removed.set(this.grantKey(context.principalId, input.memberId), target.role);
    this.grants.delete(this.grantKey(context.principalId, input.memberId));
    this.auditActions.push('member.removed');
    return Promise.resolve({ ok: true, value: { ...target, status: 'removed' } });
  }

  accept(sessionTokenSha256: Buffer, invitationTokenSha256: Buffer): Promise<InvitationAcceptance> {
    this.check();
    const row = this.live(sessionTokenSha256);
    if (row === undefined) return Promise.resolve({ outcome: 'session_invalid' });
    const at = this.invitations.findIndex(
      (i) => i.tokenHex === invitationTokenSha256.toString('hex'),
    );
    const invitation = this.invitations[at];
    if (invitation === undefined) return Promise.resolve({ outcome: 'unknown' });
    if (invitation.revokedAt !== null) return Promise.resolve({ outcome: 'revoked' });
    if (invitation.acceptedAt !== null) return Promise.resolve({ outcome: 'used' });
    if (invitation.expiresAt.getTime() <= this.clock.now)
      return Promise.resolve({ outcome: 'expired' });
    if (invitation.walletAddress !== row.wallet)
      return Promise.resolve({ outcome: 'wallet_mismatch' });
    const sender = this.memberIn(invitation.principalId, invitation.invitedBy);
    const senderMay =
      sender?.status === 'active' &&
      (sender.role === 'owner' || (sender.role === 'admin' && invitation.role !== 'owner'));
    if (!senderMay) return Promise.resolve({ outcome: 'revoked' });
    const existing = this.memberIn(invitation.principalId, row.memberId);
    if (existing !== undefined && existing.status !== 'removed') {
      return Promise.resolve({ outcome: 'already_member' });
    }
    this.removed.delete(this.grantKey(invitation.principalId, row.memberId));
    this.addMember(row.wallet, invitation.principalId, invitation.role as MemberRole);
    const projects = new Set(
      [...this.projectRows.values()]
        .filter((p) => p.principalId === invitation.principalId)
        .map((p) => p.id),
    );
    this.grantProjects(
      invitation.principalId,
      row.memberId,
      sees(invitation.role) ? [] : invitation.projectIds.filter((id) => projects.has(id)),
    );
    this.invitations[at] = {
      ...invitation,
      acceptedAt: new Date(this.clock.now),
      acceptedMemberId: row.memberId,
    };
    this.auditActions.push('member.added');
    return Promise.resolve({
      outcome: 'accepted',
      principalId: invitation.principalId,
      memberId: row.memberId,
      role: invitation.role,
    });
  }
}

export interface MembersHarness {
  readonly clock: Clock;
  readonly store: MemoryMembersStore;
  readonly lines: string[];
  readonly v1: V1App;
  readonly call: Call;
}

export function membersHarness(): MembersHarness {
  const clock: Clock = { now: START };
  const store = new MemoryMembersStore(clock);
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
  };
  const now = () => new Date(clock.now);
  const signIn = new SignIn({ store, verifier, origin: ORIGIN, log, now });
  const stepUp = new StepUp({ store, verifier, origin: ORIGIN, log, now });
  const tenancy = new Tenancy({ store, log });
  const members = new Members({ store, stepUp, accounts: verifier, log, now });
  const session = { signIn, origin: ORIGIN };
  const v1 = createV1App({
    routes: [
      ...authRoutes({ ...session, now }),
      ...tenancyRoutes({ ...session, tenancy }),
      ...memberRoutes({ ...session, members, stepUp }),
    ],
    log,
  });
  return { clock, store, lines, v1, call: clientFor(v1.app) };
}

/** Asks for a step up challenge and signs it with the session's wallet. */
export async function stepUpWith(
  call: Call,
  kp: Keypair,
  cookie: string,
  o: { readonly client?: string } = {},
): Promise<Answer> {
  const challenge = await call('POST', '/v1/auth/step-up/challenge', {
    cookie,
    ...(o.client === undefined ? {} : { client: o.client }),
  });
  if (challenge.status !== 201) return challenge;
  const message = String(challenge.json?.['message']);
  return call('POST', '/v1/auth/step-up', {
    cookie,
    body: {
      challengeId: String(challenge.json?.['challengeId']),
      signature: signBase64(kp, message),
    },
    ...(o.client === undefined ? {} : { client: o.client }),
  });
}
