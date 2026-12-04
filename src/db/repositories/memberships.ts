// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Who besides the owner may act in a principal: the projects each member
// below admin may open, and the invitations that bring a wallet in.
//
// Project access spans the principal, while a tenant transaction writes one
// project, so the list is replaced through a definer function that takes the
// principal from the context and refuses scope all. It is read under
// db.principal(), which sees every project of the principal, or under one
// project, which sees only that project's grants.
//
// An invitation belongs to the whole principal. Its secret never comes here,
// only the secret's SHA-256, and the app cannot read even that back. It is
// accepted by the person it names, who is not a member yet, so acceptance
// runs in db.unscoped() through one definer function bound to their session.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import type { MemberRole } from './tenancy.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

/** A project a member below admin may open. */
export interface MemberProjectGrant {
  readonly memberId: string;
  readonly projectId: string;
  readonly grantedBy: string | null;
  readonly createdAt: Date;
}

export interface MemberInvitation {
  readonly id: string;
  readonly principalId: string;
  /** The project it was sent from. */
  readonly projectId: string;
  readonly walletAddress: string;
  readonly role: string;
  readonly projectIds: readonly string[];
  readonly invitedBy: string;
  readonly expiresAt: Date;
  readonly acceptedAt: Date | null;
  readonly acceptedMemberId: string | null;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export interface NewMemberInvitation {
  readonly walletAddress: string;
  readonly role: MemberRole;
  /** Empty for an owner or an admin; the database refuses a list for them. */
  readonly projectIds: readonly string[];
  /** SHA-256 of the secret, 32 bytes. */
  readonly tokenSha256: Buffer;
  readonly invitedBy: string;
  readonly expiresAt: Date;
}

/** What accepting came to. Anything but accepted wrote nothing. */
export type InvitationOutcome =
  | 'accepted'
  | 'session_invalid'
  | 'unknown'
  | 'revoked'
  | 'used'
  | 'expired'
  | 'wallet_mismatch'
  | 'already_member';

const OUTCOMES: ReadonlySet<string> = new Set<InvitationOutcome>([
  'accepted',
  'session_invalid',
  'unknown',
  'revoked',
  'used',
  'expired',
  'wallet_mismatch',
  'already_member',
]);

export type InvitationAcceptance =
  | {
      readonly outcome: 'accepted';
      readonly principalId: string;
      readonly memberId: string;
      readonly role: string;
    }
  | { readonly outcome: Exclude<InvitationOutcome, 'accepted'> };

const invitationColumns = [
  'id',
  'principal_id',
  'project_id',
  'wallet_address',
  'role',
  'project_ids',
  'invited_by',
  'expires_at',
  'accepted_at',
  'accepted_member_id',
  'revoked_at',
  'created_at',
] as const;

function toInvitation(row: {
  id: string;
  principal_id: string;
  project_id: string;
  wallet_address: string;
  role: string;
  project_ids: string[];
  invited_by: string;
  expires_at: Date;
  accepted_at: Date | null;
  accepted_member_id: string | null;
  revoked_at: Date | null;
  created_at: Date;
}): MemberInvitation {
  return {
    id: row.id,
    principalId: row.principal_id,
    projectId: row.project_id,
    walletAddress: row.wallet_address,
    role: row.role,
    projectIds: row.project_ids,
    invitedBy: row.invited_by,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedMemberId: row.accepted_member_id,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

/** The most rows one listing reads: far past any real team, and a bound on a hostile one. */
export const MEMBERSHIP_LIST_LIMIT = 1000;

export const memberAccess = {
  // Every grant the transaction can see, by member. Under one project that is
  // the grants of that project alone.
  list: async (db: Tx): Promise<MemberProjectGrant[]> => {
    const rows = await db
      .selectFrom('ujira.member_projects')
      .select(['member_id', 'project_id', 'granted_by', 'created_at'])
      .orderBy('member_id')
      .orderBy('project_id')
      .limit(MEMBERSHIP_LIST_LIMIT * 10)
      .execute();
    return rows.map((row) => ({
      memberId: row.member_id,
      projectId: row.project_id,
      grantedBy: row.granted_by,
      createdAt: row.created_at,
    }));
  },

  // Replaces the member's projects with these, all or none. A member or a
  // project of another principal is refused with UJ016; scope all with 42501.
  replace: async (
    db: Tx,
    input: {
      readonly memberId: string;
      readonly projectIds: readonly string[];
      readonly grantedBy: string;
    },
  ): Promise<number> => {
    const result = await sql<{ granted: number }>`
      select ujira.member_access_replace(
        ${input.memberId}::uuid, ${[...input.projectIds]}::uuid[], ${input.grantedBy}::uuid
      ) as granted
    `.execute(db);
    return result.rows[0]?.granted ?? 0;
  },
};

export const memberInvitations = {
  // Puts the invitations of one wallet to the transaction's principal in
  // order until the transaction ends, so two at once cannot both find none
  // pending. Takes no row and reads nothing.
  lockWallet: async (db: Tx, walletAddress: string): Promise<void> => {
    await sql`
      select pg_advisory_xact_lock(
        hashtextextended(
          ${'ujira.member_invitation|'}::text || ujira.current_principal_id()::text
            || ${`|${walletAddress}`}::text,
          0
        )
      )
    `.execute(db);
  },

  create: async (db: Tx, input: NewMemberInvitation): Promise<MemberInvitation> => {
    const row = await db
      .insertInto('ujira.member_invitations')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        wallet_address: input.walletAddress,
        role: input.role,
        project_ids: [...input.projectIds],
        token_sha256: input.tokenSha256,
        invited_by: input.invitedBy,
        expires_at: input.expiresAt,
      })
      .returning(invitationColumns)
      .executeTakeFirstOrThrow();
    return toInvitation(row);
  },

  get: async (db: Tx, id: string): Promise<MemberInvitation | undefined> => {
    const row = await db
      .selectFrom('ujira.member_invitations')
      .select(invitationColumns)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toInvitation(row);
  },

  // Neither accepted nor revoked, newest first, lapsed ones included so a
  // screen can say so.
  listOpen: async (db: Tx): Promise<MemberInvitation[]> => {
    const rows = await db
      .selectFrom('ujira.member_invitations')
      .select(invitationColumns)
      .where('accepted_at', 'is', null)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MEMBERSHIP_LIST_LIMIT)
      .execute();
    return rows.map(toInvitation);
  },

  // Revokes every open invitation of this wallet, so a new one replaces it.
  // How many it revoked.
  revokeOpenFor: async (db: Tx, walletAddress: string): Promise<bigint> => {
    const result = await db
      .updateTable('ujira.member_invitations')
      .set({ revoked_at: sql<Date>`now()` })
      .where('wallet_address', '=', walletAddress)
      .where('accepted_at', 'is', null)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows;
  },

  // True when an open invitation was found and revoked.
  revoke: async (db: Tx, id: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.member_invitations')
      .set({ revoked_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('accepted_at', 'is', null)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

// Acceptance, in db.unscoped(): the person is not a member yet, so no tenant
// context could name them. The definer function finds the invitation by its
// hash and the person by their session's, and decides the rest itself.
export const invitationAcceptance = {
  accept: async (
    db: Tx,
    sessionTokenSha256: Buffer,
    invitationTokenSha256: Buffer,
  ): Promise<InvitationAcceptance> => {
    const result = await sql<{
      outcome: string;
      principal_id: string | null;
      member_id: string | null;
      role: string | null;
    }>`
      select outcome, principal_id, member_id, role
        from ujira.member_invitation_accept(${sessionTokenSha256}, ${invitationTokenSha256})
    `.execute(db);
    const row = result.rows[0];
    if (row === undefined || !OUTCOMES.has(row.outcome)) {
      throw new Error('member_invitation_accept answered with no known outcome');
    }
    const outcome = row.outcome as InvitationOutcome;
    if (outcome !== 'accepted') return { outcome };
    if (row.principal_id === null || row.member_id === null || row.role === null) {
      throw new Error('an accepted invitation came back without its membership');
    }
    return {
      outcome,
      principalId: row.principal_id,
      memberId: row.member_id,
      role: row.role,
    };
  },
};
