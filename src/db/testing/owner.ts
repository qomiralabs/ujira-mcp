// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// One query as the owner of a test database, for a test outside src/db that
// needs to see or break rows the way no service role can: what a column holds
// byte for byte, or a row deleted behind a command's back. The owner bypasses
// row level security, so this is for setting up and inspecting, never for
// proving isolation.

import pg from 'pg';

import type { TestDatabase } from './harness.js';

export async function ownerQuery<R extends Record<string, unknown>>(
  database: TestDatabase,
  text: string,
  values: readonly unknown[] = [],
): Promise<R[]> {
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  try {
    return (await client.query<R>(text, [...values])).rows;
  } finally {
    await client.end();
  }
}
