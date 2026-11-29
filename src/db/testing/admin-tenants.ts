// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Principals and projects written straight into the tables as the superuser,
// for tests of the tables that hang off them. Those tests are about their own
// table, so they should not depend on how the tenancy service creates a
// principal, only on the two rows every tenant row points at.

import { randomUUID } from 'node:crypto';

import type pg from 'pg';

import type { ProjectContext } from '../database.js';

export async function insertProject(
  admin: pg.ClientBase,
  principalId: string,
  name: string,
): Promise<string> {
  const project = await admin.query<{ id: string }>(
    'insert into ujira.projects (principal_id, name) values ($1, $2) returning id',
    [principalId, name],
  );
  const id = project.rows[0]?.id;
  if (id === undefined) throw new Error('the project insert returned no row');
  return id;
}

export async function insertTenant(admin: pg.ClientBase, name: string): Promise<ProjectContext> {
  const principal = await admin.query<{ id: string }>(
    'insert into ujira.principals (name) values ($1) returning id',
    [name],
  );
  const principalId = principal.rows[0]?.id;
  if (principalId === undefined) throw new Error('the principal insert returned no row');
  return { principalId, projectId: await insertProject(admin, principalId, name) };
}

/**
 * A wallet made a member of the principal, as add_member would make it: the
 * member row found or made by its address, then the membership. A new wallet
 * unless one is given, so one person can be added to several principals.
 */
export async function insertMember(
  admin: pg.ClientBase,
  principalId: string,
  options: {
    readonly wallet?: string;
    readonly role?: string;
    readonly status?: 'active' | 'suspended' | 'removed';
  } = {},
): Promise<{ readonly wallet: string; readonly memberId: string }> {
  const wallet = options.wallet ?? `G${randomUUID().replace(/-/g, '').toUpperCase()}`;
  await admin.query(
    'insert into ujira.members (wallet_address) values ($1) on conflict (wallet_address) do nothing',
    [wallet],
  );
  const member = await admin.query<{ id: string }>(
    'select id from ujira.members where wallet_address = $1',
    [wallet],
  );
  const memberId = member.rows[0]?.id;
  if (memberId === undefined) throw new Error('the member row is missing');
  await admin.query(
    `insert into ujira.principal_members (principal_id, member_id, wallet_address, role, status)
       values ($1, $2, $3, $4, $5)`,
    [principalId, memberId, wallet, options.role ?? 'owner', options.status ?? 'active'],
  );
  return { wallet, memberId };
}
