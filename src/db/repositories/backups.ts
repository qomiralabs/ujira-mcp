// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// When the newest off site backup was stored, for the deep health check. The
// nightly backup job records each one through a definer function as its own
// login; the app reads the newest time through another, inside db.unscoped(),
// since a backup belongs to no tenant. The rows are a time and a size, so
// they sit outside the cross-tenant matrix; the ops catalog check keeps that
// true.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';

type Tx = Kysely<Schema>;

export const backupCompletions = {
  /** The newest recorded backup, or null before the first. */
  newest: async (db: Tx): Promise<Date | null> => {
    const result = await sql<{ newest: Date | null }>`
      select ops.newest_backup_completion() as newest
    `.execute(db);
    return result.rows[0]?.newest ?? null;
  },
};
