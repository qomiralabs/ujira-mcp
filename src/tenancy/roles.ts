// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What each member role may do. One table, so a route asks for a permission
// and never compares role names itself, and a new role is one line here.
//
// A role this code does not know gets nothing. The database stores a role as
// text, and a role added there before the code learns it must not fall
// through to some default that turns out to be generous.

import type { MemberRole } from '../db/index.js';

export const PERMISSIONS = [
  'read',
  'write',
  'manage_keys',
  'manage_members',
  'manage_projects',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Readonly<Record<MemberRole, ReadonlySet<Permission>>> = {
  owner: new Set(PERMISSIONS),
  admin: new Set(PERMISSIONS),
  developer: new Set<Permission>(['read', 'write']),
  viewer: new Set<Permission>(['read']),
};

/** Every role, highest first, as screens list them. */
export const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'admin', 'developer', 'viewer'];

// How far up a role sits. Someone may only hand out a role at or below their
// own, and only change or remove someone at or below their own, so an admin
// can never make an owner or touch one.
const ROLE_RANK: Readonly<Record<MemberRole, number>> = {
  owner: 4,
  admin: 3,
  developer: 2,
  viewer: 1,
};

function knownRole(role: string): role is MemberRole {
  return Object.hasOwn(ROLE_PERMISSIONS, role);
}

/** Whether a member with this role may do this. False for a role this code does not know. */
export function can(role: string, permission: Permission): boolean {
  return knownRole(role) && ROLE_PERMISSIONS[role].has(permission);
}

/** The role as this code knows it, or undefined. */
export function memberRoleOf(role: string): MemberRole | undefined {
  return knownRole(role) ? role : undefined;
}

/**
 * Whether someone holding `actor` may give `target` to a person, or act on a
 * person who holds it. False whenever either role is unknown.
 */
export function reaches(actor: string, target: string): boolean {
  return knownRole(actor) && knownRole(target) && ROLE_RANK[actor] >= ROLE_RANK[target];
}

/** Owners and admins open every project; anyone below opens only the ones listed for them. */
export function seesEveryProject(role: string): boolean {
  return role === 'owner' || role === 'admin';
}
