// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Principals and their projects, as a signed in person sees and makes them.
// Storage is a port, so these rules are tested without a database; the
// Postgres side is postgres-store.ts.
//
// Who may act comes from the person's live memberships, read through their
// session every time, never from anything the request claims. A principal the
// person does not belong to is not found, the same answer as one that does not
// exist, so ids cannot be probed.
//
// A free wallet can sign in, so how many principals one wallet owns and how
// many projects one principal has are capped. Each count and the write it
// allows happen in one transaction under a lock, so racing creates cannot both
// slip under a cap. Making a project costs nothing outside the database: its
// agent key is made the first time a mandate needs it, not here.
//
// Log lines carry the request id and row ids. Never a name: an organisation
// is often named after the person who runs it.

import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import type { Project, ProjectContext, SessionPrincipal, SessionProject } from '../db/index.js';
import { EngineError } from '../errors.js';
import { can } from './roles.js';

/** The project every new principal starts with. The console names it the same. */
export const FIRST_PROJECT_NAME = 'Main';

/** The person acting, as their live session found them. */
export interface Actor {
  readonly memberId: string;
  /** Already canonical: the adapter parsed it when the person signed in. */
  readonly walletAddress: string;
  /** SHA-256 of the session cookie, which is how storage finds their memberships. */
  readonly tokenSha256: Buffer;
}

export interface CreatedPrincipalView {
  readonly principal: { readonly id: string; readonly name: string; readonly role: string };
  readonly project: SessionProject;
}

/** What creating a principal came to in storage. */
export type PrincipalCreation =
  | {
      readonly kind: 'created';
      readonly principalId: string;
      readonly project: SessionProject;
    }
  /** The session ended before the work committed; nothing was written. */
  | { readonly kind: 'session_ended' }
  /** The wallet already owns as many principals as it may; nothing was written. */
  | { readonly kind: 'limit_reached' };

/** What tenancy needs from storage. */
export interface TenancyStore {
  /**
   * The principal, its first project, the owner's membership and the audit
   * row, all or none, unless the owner wallet already owns `maxOwned`
   * principals.
   */
  createPrincipal(input: {
    readonly tokenSha256: Buffer;
    readonly ownerWallet: string;
    readonly name: string;
    readonly projectName: string;
    readonly maxOwned: number;
  }): Promise<PrincipalCreation>;
  principals(tokenSha256: Buffer): Promise<SessionPrincipal[]>;
  projects(tokenSha256: Buffer): Promise<SessionProject[]>;
  /**
   * The project and its audit row in one tenant transaction naming the new
   * project. Undefined, with nothing written, when the principal already has
   * `maxProjects` projects.
   */
  createProject(
    context: ProjectContext,
    input: { readonly name: string; readonly actorMemberId: string; readonly maxProjects: number },
  ): Promise<Project | undefined>;
}

export type TenancyErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'SESSION_INVALID'
  | 'PRINCIPAL_LIMIT_REACHED'
  | 'PROJECT_LIMIT_REACHED';

/** A refusal the API answers with a fixed message. */
export class TenancyError extends Error {
  readonly code: TenancyErrorCode;

  constructor(code: TenancyErrorCode, message: string) {
    super(message);
    this.name = 'TenancyError';
    this.code = code;
  }
}

/** How much one wallet and one principal may make. */
export interface TenancyLimits {
  /** Principals one wallet may own. */
  readonly principalsPerMember: number;
  /** Projects one principal may have, its first one included. */
  readonly projectsPerPrincipal: number;
}

// Room for a person to try UJIRA with a few organisations on testnet, and few
// enough that one wallet cannot fan out into hundreds of fee allowances.
export const DEFAULT_TENANCY_LIMITS: TenancyLimits = {
  principalsPerMember: 3,
  projectsPerPrincipal: 10,
};

type Env = Readonly<Record<string, string | undefined>>;

const limit = z
  .string()
  .regex(/^\d{1,5}$/)
  .transform((s) => Number.parseInt(s, 10))
  .refine((n) => n >= 1 && n <= 10_000);

const limitsSchema = z.object({
  UJIRA_MAX_PRINCIPALS_PER_MEMBER: limit.optional(),
  UJIRA_MAX_PROJECTS_PER_PRINCIPAL: limit.optional(),
});

/** The limits from the environment, the defaults for any left unset. */
export function loadTenancyLimits(env: Env = process.env): TenancyLimits {
  const present = Object.fromEntries(
    Object.keys(limitsSchema.shape).flatMap((k) =>
      env[k] === undefined || env[k] === '' ? [] : [[k, env[k]]],
    ),
  );
  const parsed = limitsSchema.safeParse(present);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(', ');
    throw new EngineError('config_invalid', `${names} must be a whole number from 1 to 10000`);
  }
  return {
    principalsPerMember:
      parsed.data.UJIRA_MAX_PRINCIPALS_PER_MEMBER ?? DEFAULT_TENANCY_LIMITS.principalsPerMember,
    projectsPerPrincipal:
      parsed.data.UJIRA_MAX_PROJECTS_PER_PRINCIPAL ?? DEFAULT_TENANCY_LIMITS.projectsPerPrincipal,
  };
}

export interface TenancyOptions {
  readonly store: TenancyStore;
  readonly log?: (line: string) => void;
  /** Ids for new projects; random UUIDs unless a test fixes them. */
  readonly newId?: () => string;
  /** The defaults when left out. */
  readonly limits?: TenancyLimits;
}

export class Tenancy {
  private readonly log: (line: string) => void;
  private readonly newId: () => string;
  private readonly limits: TenancyLimits;

  constructor(private readonly o: TenancyOptions) {
    this.log = o.log ?? (() => undefined);
    this.newId = o.newId ?? randomUUID;
    this.limits = o.limits ?? DEFAULT_TENANCY_LIMITS;
  }

  /** A new principal with its first project, and the actor as its owner. */
  async createPrincipal(
    actor: Actor,
    name: string,
    requestId: string,
  ): Promise<CreatedPrincipalView> {
    const max = this.limits.principalsPerMember;
    const created = await this.o.store.createPrincipal({
      tokenSha256: actor.tokenSha256,
      ownerWallet: actor.walletAddress,
      name,
      projectName: FIRST_PROJECT_NAME,
      maxOwned: max,
    });
    if (created.kind === 'session_ended') {
      throw new TenancyError('SESSION_INVALID', 'The session ended');
    }
    if (created.kind === 'limit_reached') {
      this.log(
        `event=principal_limit_reached requestId=${requestId} member=${actor.memberId} limit=${String(max)}`,
      );
      throw new TenancyError(
        'PRINCIPAL_LIMIT_REACHED',
        `You already own the most organisations one wallet can (${String(max)})`,
      );
    }
    this.log(
      `event=principal_created requestId=${requestId} principal=${created.principalId} member=${actor.memberId}`,
    );
    return {
      principal: { id: created.principalId, name, role: 'owner' },
      project: created.project,
    };
  }

  /** Every project of every principal the actor belongs to. */
  projects(actor: Actor): Promise<SessionProject[]> {
    return this.o.store.projects(actor.tokenSha256);
  }

  /** A new project in a principal the actor may manage projects in. */
  async createProject(
    actor: Actor,
    principalId: string,
    name: string,
    requestId: string,
  ): Promise<Project> {
    const membership = (await this.o.store.principals(actor.tokenSha256)).find(
      (p) => p.principalId === principalId,
    );
    if (membership === undefined) throw new TenancyError('NOT_FOUND', 'No such principal');
    if (!can(membership.role, 'manage_projects')) {
      throw new TenancyError('FORBIDDEN', 'This role cannot create projects');
    }
    const max = this.limits.projectsPerPrincipal;
    const project = await this.o.store.createProject(
      { principalId, projectId: this.newId() },
      { name, actorMemberId: actor.memberId, maxProjects: max },
    );
    if (project === undefined) {
      this.log(
        `event=project_limit_reached requestId=${requestId} principal=${principalId} member=${actor.memberId} limit=${String(max)}`,
      );
      throw new TenancyError(
        'PROJECT_LIMIT_REACHED',
        `This organisation already has the most projects it can (${String(max)})`,
      );
    }
    this.log(
      `event=project_created requestId=${requestId} principal=${principalId} project=${project.id} member=${actor.memberId}`,
    );
    return project;
  }
}
