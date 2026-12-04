// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Members storage on Postgres, through the repository layer.
//
// Reading the roster spans every project of the principal, so it runs under
// db.principal(), read only, as the reader. Each change runs in one tenant
// transaction naming the actor's project: it reads the actor and the target
// there, asks the service's check, and only then writes, with the audit row
// in the same transaction, so a rule is never decided on a read the write did
// not see. A change the database refuses rolls the whole transaction back.
//
// An invitation is accepted by someone who is not a member yet, so that runs
// unscoped, through the one definer function bound to their session.

import {
  audit,
  invitationAcceptance,
  memberAccess,
  memberInvitations,
  members,
  MEMBERSHIP_LIST_LIMIT,
  projects,
  rateLimits,
  type Database,
  type Member,
  type MemberInvitation,
} from '../db/index.js';
import type { MemberRefusal, MembersStore, StoreResult } from './members.js';

type Tx = Parameters<Parameters<ReturnType<Database['tenant']>['transaction']>[0]>[0];

/** Thrown inside a transaction to roll it back with a refusal; never leaves this file. */
class Refused extends Error {
  override readonly name = 'Refused';

  constructor(readonly refusal: MemberRefusal) {
    super(refusal);
  }
}

const PAGE = 100;

async function everyMember(tx: Tx): Promise<Member[]> {
  const found: Member[] = [];
  let after: string | undefined;
  do {
    const page = await members.list(tx, { limit: PAGE, ...(after === undefined ? {} : { after }) });
    found.push(...page.items);
    after = page.next ?? undefined;
  } while (after !== undefined && found.length < MEMBERSHIP_LIST_LIMIT);
  return found;
}

async function everyProjectId(tx: Tx): Promise<string[]> {
  const found: string[] = [];
  let after: string | undefined;
  do {
    const page = await projects.list(tx, {
      limit: PAGE,
      ...(after === undefined ? {} : { after }),
    });
    found.push(...page.items.map((p) => p.id));
    after = page.next ?? undefined;
  } while (after !== undefined && found.length < MEMBERSHIP_LIST_LIMIT);
  return found;
}

// The database's last word on an owner: the trigger refuses, with UJ015, any
// change that leaves the principal without one.
function lastOwner(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'UJ015';
}

async function settled<T>(work: () => Promise<T>): Promise<StoreResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal };
    if (lastOwner(error)) return { ok: false, refusal: 'LAST_OWNER' };
    throw error;
  }
}

function check(refusal: MemberRefusal | undefined): void {
  if (refusal !== undefined) throw new Refused(refusal);
}

async function readBack(tx: Tx, memberId: string): Promise<Member> {
  const member = await members.get(tx, memberId);
  // Changed under this very context, so the row is visible to it; anything
  // else is a broken policy, worth failing on.
  if (member === undefined) throw new Error('a member just changed cannot be read back');
  return member;
}

export function postgresMembersStore(db: Database): MembersStore {
  return {
    takeTokens: async (buckets) => {
      const taken = await db.unscoped((tx) => rateLimits.take(tx, buckets));
      return taken.length === buckets.length && taken.every((t) => t.allowed);
    },

    roster: (context) =>
      db.principal(context).transaction(async (tx) => ({
        members: await everyMember(tx),
        grants: await memberAccess.list(tx),
        projectIds: await everyProjectId(tx),
      })),

    openInvitations: (context) =>
      db.tenant(context).transaction((tx) => memberInvitations.listOpen(tx)),

    invite: (context, input, decide) =>
      settled(() =>
        db.tenant(context).transaction(async (tx): Promise<MemberInvitation> => {
          await memberInvitations.lockWallet(tx, input.walletAddress);
          const actor = await members.get(tx, input.actorMemberId);
          const existing = (await everyMember(tx)).find(
            (m) => m.walletAddress === input.walletAddress,
          );
          check(decide(actor, existing));
          await memberInvitations.revokeOpenFor(tx, input.walletAddress);
          const invitation = await memberInvitations.create(tx, {
            walletAddress: input.walletAddress,
            role: input.role,
            projectIds: input.projectIds,
            tokenSha256: input.tokenSha256,
            invitedBy: input.actorMemberId,
            expiresAt: input.expiresAt,
          });
          await audit.record(tx, {
            action: 'member.invited',
            actor: { kind: 'member', id: input.actorMemberId },
            metadata: {
              target_type: 'invitation',
              target_id: invitation.id,
              new_value: input.role,
            },
          });
          return invitation;
        }),
      ),

    revokeInvitation: (context, input, decide) =>
      settled(() =>
        db.tenant(context).transaction(async (tx): Promise<MemberInvitation> => {
          const actor = await members.get(tx, input.actorMemberId);
          const invitation = await memberInvitations.get(tx, input.invitationId);
          check(decide(actor, invitation));
          // A concurrent accept or revoke got there first.
          if (invitation === undefined || !(await memberInvitations.revoke(tx, invitation.id))) {
            throw new Refused('NOT_FOUND');
          }
          return invitation;
        }),
      ),

    changeRole: (context, input, decide) =>
      settled(() =>
        db.tenant(context).transaction(async (tx): Promise<Member> => {
          const actor = await members.get(tx, input.actorMemberId);
          const target = await members.get(tx, input.memberId);
          check(decide(actor, target));
          if (target === undefined) throw new Refused('NOT_FOUND');
          await members.changeRole(tx, input.memberId, input.role);
          if (input.projectIds !== undefined) {
            await memberAccess.replace(tx, {
              memberId: input.memberId,
              projectIds: input.projectIds,
              grantedBy: input.actorMemberId,
            });
          }
          await audit.record(tx, {
            action: 'member.role_changed',
            actor: { kind: 'member', id: input.actorMemberId },
            metadata: {
              target_type: 'member',
              target_id: input.memberId,
              old_value: target.role,
              new_value: input.role,
            },
          });
          return readBack(tx, input.memberId);
        }),
      ),

    remove: (context, input, decide) =>
      settled(() =>
        db.tenant(context).transaction(async (tx): Promise<Member> => {
          const actor = await members.get(tx, input.actorMemberId);
          const target = await members.get(tx, input.memberId);
          check(decide(actor, target));
          if (target === undefined) throw new Refused('NOT_FOUND');
          await members.setStatus(tx, input.memberId, 'removed');
          await memberAccess.replace(tx, {
            memberId: input.memberId,
            projectIds: [],
            grantedBy: input.actorMemberId,
          });
          await audit.record(tx, {
            action: 'member.removed',
            actor: { kind: 'member', id: input.actorMemberId },
            metadata: { target_type: 'member', target_id: input.memberId, old_value: target.role },
          });
          return readBack(tx, input.memberId);
        }),
      ),

    accept: (sessionTokenSha256, invitationTokenSha256) =>
      db.unscoped((tx) =>
        invitationAcceptance.accept(tx, sessionTokenSha256, invitationTokenSha256),
      ),
  };
}
