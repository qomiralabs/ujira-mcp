// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The people in a principal: who is in it with which role and projects, the
// invitations that bring a wallet in, and changing or ending someone's role.
// Storage is a port, so these rules are tested without a database; the
// Postgres side is members-postgres-store.ts.
//
// Deny by default. Only a role that may manage members reaches any of this,
// and every change asks again, inside the transaction that writes it, for the
// actor's own live membership: a person demoted a moment ago cannot use the
// role they no longer hold. Nobody may hand out a role above their own, or
// change or remove someone above them, so an admin can neither make an owner
// nor touch one. The database refuses a change that would leave the principal
// without an active owner, whatever the code above it decided.
//
// Every change also needs a fresh wallet signature on the session (step up),
// because a session cookie can be lifted from a browser and the key cannot.
//
// Log lines carry the request id and row ids. Never an address, a name or a
// token.

import { createHash } from 'node:crypto';

import type {
  InvitationAcceptance,
  Member,
  MemberInvitation,
  MemberProjectGrant,
  MemberRole,
  ProjectContext,
  RateLimitBucket,
} from '../db/index.js';
import { invitationTokenHash, newInvitationToken } from './invitation-token.js';
import { can, memberRoleOf, reaches, seesEveryProject } from './roles.js';

/** How long an invitation link works. */
export const INVITATION_TTL_SECONDS = 72 * 60 * 60;

/**
 * Inviting is a write anyone with the role can repeat, and accepting is
 * guessed at by anyone with a session, so both are limited per person and per
 * client address, as sign in is.
 */
export const MEMBER_LIMITS = {
  invitePerMember: { capacity: 10, refillPerSecond: 1 },
  invitePerClient: { capacity: 20, refillPerSecond: 1 },
  acceptPerMember: { capacity: 5, refillPerSecond: 1 },
  acceptPerClient: { capacity: 20, refillPerSecond: 1 },
} as const;

/** The most projects one invitation or one member may list. */
export const MAX_LISTED_PROJECTS = 1000;

/** Who is acting, as their session and the project they named found them. */
export interface MemberActor extends ProjectContext {
  readonly memberId: string;
  /** The role the session resolved; checked again inside each write. */
  readonly role: string;
  readonly session: { readonly tokenSha256: Buffer };
}

/** Why storage refused a change, decided by the rules here or by the database. */
export type MemberRefusal = 'NOT_FOUND' | 'FORBIDDEN' | 'MEMBER_EXISTS' | 'LAST_OWNER';

export type StoreResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: MemberRefusal };

/** What the members service needs from storage. */
export interface MembersStore {
  /** True when every bucket gave a token; none is taken otherwise. */
  takeTokens(buckets: readonly RateLimitBucket[]): Promise<boolean>;
  /** Every membership, every project grant and every project id of the principal. */
  roster(context: ProjectContext): Promise<{
    readonly members: readonly Member[];
    readonly grants: readonly MemberProjectGrant[];
    readonly projectIds: readonly string[];
  }>;
  openInvitations(context: ProjectContext): Promise<readonly MemberInvitation[]>;
  /**
   * In one transaction: reads the actor's and the wallet's memberships, asks
   * `check`, and only then revokes the wallet's open invitations, writes the
   * new one and its audit row.
   */
  invite(
    context: ProjectContext,
    input: {
      readonly walletAddress: string;
      readonly role: MemberRole;
      readonly projectIds: readonly string[];
      readonly tokenSha256: Buffer;
      readonly actorMemberId: string;
      readonly expiresAt: Date;
    },
    check: (actor: Member | undefined, existing: Member | undefined) => MemberRefusal | undefined,
  ): Promise<StoreResult<MemberInvitation>>;
  /** As invite: reads, asks `check`, then revokes. */
  revokeInvitation(
    context: ProjectContext,
    input: { readonly invitationId: string; readonly actorMemberId: string },
    check: (
      actor: Member | undefined,
      invitation: MemberInvitation | undefined,
    ) => MemberRefusal | undefined,
  ): Promise<StoreResult<MemberInvitation>>;
  /**
   * Reads, asks `check`, then sets the role, replaces the project list when
   * one is given and writes the audit row. LAST_OWNER when the database
   * refuses to leave the principal without an owner.
   */
  changeRole(
    context: ProjectContext,
    input: {
      readonly memberId: string;
      readonly role: MemberRole;
      /** Undefined keeps the list as it is. */
      readonly projectIds: readonly string[] | undefined;
      readonly actorMemberId: string;
    },
    check: (actor: Member | undefined, target: Member | undefined) => MemberRefusal | undefined,
  ): Promise<StoreResult<Member>>;
  /** Reads, asks `check`, then marks the member removed, clears their projects and audits it. */
  remove(
    context: ProjectContext,
    input: { readonly memberId: string; readonly actorMemberId: string },
    check: (actor: Member | undefined, target: Member | undefined) => MemberRefusal | undefined,
  ): Promise<StoreResult<Member>>;
  /** Accepts for the person behind the session; see ujira.member_invitation_accept. */
  accept(sessionTokenSha256: Buffer, invitationTokenSha256: Buffer): Promise<InvitationAcceptance>;
}

/** Asks whether the session stepped up recently, and refuses when it has not. */
export interface StepUpCheck {
  require(session: { readonly tokenSha256: Buffer }): Promise<void>;
}

/** What turns an address into the one form the chain writes it in; throws for anything else. */
export interface AccountParser {
  parseAccount(raw: string): string;
}

export type MembersErrorCode =
  | MemberRefusal
  | 'ADDRESS_INVALID'
  | 'PROJECTS_INVALID'
  | 'RATE_LIMITED'
  | 'INVITATION_INVALID'
  | 'SESSION_INVALID';

/** A refusal the API answers with a fixed message. */
export class MembersError extends Error {
  readonly code: MembersErrorCode;
  /** For INVITATION_INVALID, why, as a fixed upper case code. */
  readonly reason: string | undefined;

  constructor(code: MembersErrorCode, message: string, reason?: string) {
    super(message);
    this.name = 'MembersError';
    this.code = code;
    this.reason = reason;
  }
}

export interface MemberView {
  readonly id: string;
  readonly address: string;
  readonly role: string;
  readonly status: string;
  /** Null for an owner or an admin, who open every project. */
  readonly projectIds: string[] | null;
  readonly joinedAt: string;
}

export interface InvitationView {
  readonly id: string;
  readonly address: string;
  readonly role: string;
  /** Empty for an owner or an admin. */
  readonly projectIds: string[];
  readonly invitedBy: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly expired: boolean;
}

export interface MembersOptions {
  readonly store: MembersStore;
  readonly stepUp: StepUpCheck;
  readonly accounts: AccountParser;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
  /** Fresh secrets; random unless a test fixes them. */
  readonly newToken?: () => string;
}

function bucket(
  kind: string,
  subject: string,
  limit: { readonly capacity: number; readonly refillPerSecond: number },
): RateLimitBucket {
  const digest = createHash('sha256').update(`${kind}\n${subject}`).digest('hex');
  return { key: `${kind}:${digest}`, ...limit };
}

const MESSAGES: Readonly<Record<MemberRefusal, string>> = {
  NOT_FOUND: 'No such member',
  FORBIDDEN: 'Your role cannot make this change',
  MEMBER_EXISTS: 'That wallet is already a member',
  LAST_OWNER: 'An organisation keeps at least one owner',
};

function refused(refusal: MemberRefusal, message?: string): MembersError {
  return new MembersError(refusal, message ?? MESSAGES[refusal]);
}

function unwrap<T>(result: StoreResult<T>, notFound?: string): T {
  if (result.ok) return result.value;
  throw refused(result.refusal, result.refusal === 'NOT_FOUND' ? notFound : undefined);
}

/** The actor as the transaction just read them: live, and allowed to manage members. */
function actorRefusal(actor: Member | undefined): MemberRefusal | undefined {
  if (actor?.status !== 'active' || !can(actor.role, 'manage_members')) return 'FORBIDDEN';
  return undefined;
}

function invitationView(invitation: MemberInvitation, now: Date): InvitationView {
  return {
    id: invitation.id,
    address: invitation.walletAddress,
    role: invitation.role,
    projectIds: [...invitation.projectIds],
    invitedBy: invitation.invitedBy,
    expiresAt: invitation.expiresAt.toISOString(),
    createdAt: invitation.createdAt.toISOString(),
    expired: invitation.expiresAt.getTime() <= now.getTime(),
  };
}

const ACCEPT_REASONS: Readonly<
  Record<Exclude<InvitationAcceptance['outcome'], 'accepted'>, string>
> = {
  session_invalid: 'SESSION_INVALID',
  unknown: 'UNKNOWN',
  revoked: 'REVOKED',
  used: 'USED',
  expired: 'EXPIRED',
  wallet_mismatch: 'WALLET_MISMATCH',
  already_member: 'ALREADY_MEMBER',
};

const ACCEPT_MESSAGES: Readonly<Record<string, string>> = {
  UNKNOWN: 'This invitation link is not valid',
  REVOKED: 'This invitation was withdrawn',
  USED: 'This invitation was already used',
  EXPIRED: 'This invitation has expired; ask for a new one',
  WALLET_MISMATCH: 'This invitation is for another wallet; sign in with the invited wallet',
  ALREADY_MEMBER: 'You are already a member of this organisation',
};

export class Members {
  private readonly log: (line: string) => void;
  private readonly now: () => Date;
  private readonly newToken: () => string;

  constructor(private readonly o: MembersOptions) {
    this.log = o.log ?? (() => undefined);
    this.now = o.now ?? (() => new Date());
    this.newToken = o.newToken ?? newInvitationToken;
  }

  private ensureManager(actor: MemberActor): void {
    if (!can(actor.role, 'manage_members')) throw refused('FORBIDDEN');
  }

  private async limit(buckets: readonly RateLimitBucket[]): Promise<void> {
    if (!(await this.o.store.takeTokens(buckets))) {
      throw new MembersError('RATE_LIMITED', 'Too many requests; try again shortly');
    }
  }

  private address(raw: string): string {
    try {
      return this.o.accounts.parseAccount(raw);
    } catch {
      throw new MembersError('ADDRESS_INVALID', 'The address is not a valid account');
    }
  }

  // Owners and admins open every project, so a list for them is a mistake
  // rather than a wish to narrow them; below admin, every id must be one of
  // the principal's projects.
  private async projectList(
    actor: MemberActor,
    role: MemberRole,
    projectIds: readonly string[] | undefined,
  ): Promise<readonly string[] | undefined> {
    if (seesEveryProject(role)) {
      if (projectIds !== undefined && projectIds.length > 0) {
        throw new MembersError(
          'PROJECTS_INVALID',
          'Owners and admins open every project; leave the project list out',
        );
      }
      return [];
    }
    if (projectIds === undefined) return undefined;
    const wanted = [...new Set(projectIds.map((id) => id.toLowerCase()))];
    if (wanted.length > MAX_LISTED_PROJECTS) {
      throw new MembersError('PROJECTS_INVALID', 'Too many projects in one list');
    }
    const known = new Set((await this.o.store.roster(actor)).projectIds);
    if (!wanted.every((id) => known.has(id))) {
      throw new MembersError(
        'PROJECTS_INVALID',
        'A project in the list is not in this organisation',
      );
    }
    return wanted;
  }

  /** Every member and every open invitation of the actor's principal. */
  async list(
    actor: MemberActor,
  ): Promise<{ members: MemberView[]; invitations: InvitationView[] }> {
    this.ensureManager(actor);
    const [roster, invitations] = await Promise.all([
      this.o.store.roster(actor),
      this.o.store.openInvitations(actor),
    ]);
    const byMember = new Map<string, string[]>();
    for (const grant of roster.grants) {
      byMember.set(grant.memberId, [...(byMember.get(grant.memberId) ?? []), grant.projectId]);
    }
    const now = this.now();
    return {
      members: roster.members
        .filter((m) => m.status !== 'removed')
        .map((m) => ({
          id: m.memberId,
          address: m.walletAddress,
          role: m.role,
          status: m.status,
          projectIds: seesEveryProject(m.role) ? null : (byMember.get(m.memberId) ?? []),
          joinedAt: m.createdAt.toISOString(),
        })),
      invitations: invitations.map((i) => invitationView(i, now)),
    };
  }

  /**
   * An invitation for a wallet, replacing any open one it already has. The
   * token is returned here once and never again.
   */
  async invite(
    actor: MemberActor,
    input: {
      readonly address: string;
      readonly role: string;
      readonly projectIds?: readonly string[] | undefined;
    },
    client: string,
    requestId: string,
  ): Promise<{ invitation: InvitationView; token: string }> {
    this.ensureManager(actor);
    const role = memberRoleOf(input.role);
    if (role === undefined || !reaches(actor.role, role)) throw refused('FORBIDDEN');
    await this.limit([
      bucket('invite_member', actor.memberId, MEMBER_LIMITS.invitePerMember),
      bucket('invite_client', client, MEMBER_LIMITS.invitePerClient),
    ]);
    await this.o.stepUp.require(actor.session);
    const walletAddress = this.address(input.address);
    const projectIds = (await this.projectList(actor, role, input.projectIds)) ?? [];
    const token = this.newToken();
    const tokenSha256 = invitationTokenHash(token);
    /* v8 ignore next -- newInvitationToken only makes tokens invitationTokenHash accepts. */
    if (tokenSha256 === undefined) throw new Error('a new invitation token did not hash');
    const now = this.now();
    const created = unwrap(
      await this.o.store.invite(
        actor,
        {
          walletAddress,
          role,
          projectIds,
          tokenSha256,
          actorMemberId: actor.memberId,
          expiresAt: new Date(now.getTime() + INVITATION_TTL_SECONDS * 1000),
        },
        (me, existing) => {
          const refusal = actorRefusal(me);
          if (refusal !== undefined || me === undefined) return refusal ?? 'FORBIDDEN';
          if (!reaches(me.role, role)) return 'FORBIDDEN';
          if (existing !== undefined && existing.status !== 'removed') return 'MEMBER_EXISTS';
          return undefined;
        },
      ),
    );
    this.log(
      `event=member_invited requestId=${requestId} principal=${actor.principalId} invitation=${created.id} member=${actor.memberId} role=${role}`,
    );
    return { invitation: invitationView(created, now), token };
  }

  async revokeInvitation(
    actor: MemberActor,
    invitationId: string,
    requestId: string,
  ): Promise<void> {
    this.ensureManager(actor);
    await this.o.stepUp.require(actor.session);
    unwrap(
      await this.o.store.revokeInvitation(
        actor,
        { invitationId, actorMemberId: actor.memberId },
        (me, invitation) => {
          const refusal = actorRefusal(me);
          if (refusal !== undefined || me === undefined) return refusal ?? 'FORBIDDEN';
          if (
            invitation === undefined ||
            invitation.acceptedAt !== null ||
            invitation.revokedAt !== null
          ) {
            return 'NOT_FOUND';
          }
          return reaches(me.role, invitation.role) ? undefined : 'FORBIDDEN';
        },
      ),
      'No such invitation',
    );
    this.log(
      `event=invitation_revoked requestId=${requestId} principal=${actor.principalId} invitation=${invitationId} member=${actor.memberId}`,
    );
  }

  async changeRole(
    actor: MemberActor,
    memberId: string,
    input: { readonly role: string; readonly projectIds?: readonly string[] | undefined },
    requestId: string,
  ): Promise<MemberView> {
    this.ensureManager(actor);
    const role = memberRoleOf(input.role);
    if (role === undefined || !reaches(actor.role, role)) throw refused('FORBIDDEN');
    await this.o.stepUp.require(actor.session);
    const projectIds = await this.projectList(actor, role, input.projectIds);
    const changed = unwrap(
      await this.o.store.changeRole(
        actor,
        { memberId, role, projectIds, actorMemberId: actor.memberId },
        (me, target) => {
          const refusal = actorRefusal(me);
          if (refusal !== undefined || me === undefined) return refusal ?? 'FORBIDDEN';
          if (target === undefined || target.status === 'removed') return 'NOT_FOUND';
          if (!reaches(me.role, target.role) || !reaches(me.role, role)) return 'FORBIDDEN';
          return undefined;
        },
      ),
    );
    this.log(
      `event=member_role_changed requestId=${requestId} principal=${actor.principalId} target=${memberId} member=${actor.memberId} role=${role}`,
    );
    const roster = await this.o.store.roster(actor);
    return {
      id: changed.memberId,
      address: changed.walletAddress,
      role: changed.role,
      status: changed.status,
      projectIds: seesEveryProject(changed.role)
        ? null
        : roster.grants.filter((g) => g.memberId === changed.memberId).map((g) => g.projectId),
      joinedAt: changed.createdAt.toISOString(),
    };
  }

  async remove(actor: MemberActor, memberId: string, requestId: string): Promise<void> {
    this.ensureManager(actor);
    await this.o.stepUp.require(actor.session);
    unwrap(
      await this.o.store.remove(
        actor,
        { memberId, actorMemberId: actor.memberId },
        (me, target) => {
          const refusal = actorRefusal(me);
          if (refusal !== undefined || me === undefined) return refusal ?? 'FORBIDDEN';
          if (target === undefined || target.status === 'removed') return 'NOT_FOUND';
          return reaches(me.role, target.role) ? undefined : 'FORBIDDEN';
        },
      ),
    );
    this.log(
      `event=member_removed requestId=${requestId} principal=${actor.principalId} target=${memberId} member=${actor.memberId}`,
    );
  }

  /**
   * Joins the principal an invitation names, as the signed in person, who
   * must hold the invited wallet. Every refusal is INVITATION_INVALID with a
   * reason, and none of them spends the invitation.
   */
  async accept(
    session: { readonly memberId: string; readonly tokenSha256: Buffer },
    token: string,
    client: string,
    requestId: string,
  ): Promise<{ principalId: string; role: string }> {
    await this.limit([
      bucket('accept_member', session.memberId, MEMBER_LIMITS.acceptPerMember),
      bucket('accept_client', client, MEMBER_LIMITS.acceptPerClient),
    ]);
    const tokenSha256 = invitationTokenHash(token.trim());
    const result =
      tokenSha256 === undefined
        ? ({ outcome: 'unknown' } as const)
        : await this.o.store.accept(session.tokenSha256, tokenSha256);
    if (result.outcome === 'accepted') {
      this.log(
        `event=invitation_accepted requestId=${requestId} principal=${result.principalId} member=${result.memberId}`,
      );
      return { principalId: result.principalId, role: result.role };
    }
    const reason = ACCEPT_REASONS[result.outcome];
    this.log(`event=invitation_refused requestId=${requestId} reason=${reason}`);
    if (result.outcome === 'session_invalid') {
      throw new MembersError('SESSION_INVALID', 'Sign in again');
    }
    throw new MembersError(
      'INVITATION_INVALID',
      ACCEPT_MESSAGES[reason] ?? 'This invitation link is not valid',
      reason,
    );
  }
}
