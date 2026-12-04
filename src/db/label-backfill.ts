// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Seals the labels of recipients written before labels were sealed, and
// rehashes those hashed under an earlier hash key, while the app serves
// traffic.
//
// It walks every tenant, so it runs as the schema owner through the migrator
// login, the same login a migration's own backfill uses, and never as a
// service role. It works in small batches, each its own short transaction, in
// key order, and skips a row another transaction holds, so a request never
// waits on it for long. Every row it changes is read back inside the same
// transaction and checked: the sealed label must open to the label it had and
// the hash must be the current key's. A row that fails the check stops the run
// and rolls its batch back. Each batch commits on its own, and a row that is
// done no longer matches the query, so a run that stops, for any reason,
// resumes where it left off when run again.
//
// A label is never logged, not even in part. Lines name recipient ids and
// counts only.

import pg from 'pg';

import type { FullDatabaseConfig } from './config.js';
import type {
  LabelOwner,
  LabelScope,
  RecipientLabelProtector,
} from './repositories/recipient-labels.js';

export const LABEL_BACKFILL_MAX_BATCH = 1000;
const DEFAULT_BATCH = 200;
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 60_000;
const START = '00000000-0000-0000-0000-000000000000';

export type LabelBackfillErrorCode = 'VERIFY_FAILED' | 'BATCH_SIZE';

export class LabelBackfillError extends Error {
  override readonly name = 'LabelBackfillError';

  constructor(
    readonly code: LabelBackfillErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface LabelBackfillOptions {
  readonly labels: RecipientLabelProtector;
  readonly batchSize?: number;
  // Stops after this many batches, for a run that should only make a start.
  readonly maxBatches?: number;
  // A pause between batches, to leave the database to the traffic.
  readonly pauseMs?: number;
  // Counts what a run would change, and changes nothing.
  readonly dryRun?: boolean;
  readonly log: (line: string) => void;
}

export interface LabelBackfillReport {
  readonly sealed: number;
  // Rows left as they were because another recipient on the same mandate
  // already holds the same label in another case.
  readonly conflicts: number;
  // Rows whose sealed label does not open under the loaded keys.
  readonly unreadable: number;
  readonly batches: number;
  // Rows that still hold a plain label or an earlier key's hash once the run
  // ends. Zero means the run is complete.
  readonly remaining: number;
}

export interface LabelVerifyReport {
  readonly rows: number;
  readonly plain: number;
  readonly stale: number;
  readonly failed: number;
}

interface RecipientRow {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: string;
  readonly mandate_id: string;
  readonly label: string | null;
  readonly label_ciphertext: Buffer | null;
  readonly label_nonce: Buffer | null;
  readonly label_hash: Buffer | null;
  readonly label_key_version: string | null;
}

function batchSizeOf(value: number | undefined): number {
  const size = value ?? DEFAULT_BATCH;
  if (!Number.isInteger(size) || size < 1 || size > LABEL_BACKFILL_MAX_BATCH) {
    throw new LabelBackfillError(
      'BATCH_SIZE',
      `the batch size must be a whole number from 1 to ${String(LABEL_BACKFILL_MAX_BATCH)}`,
    );
  }
  return size;
}

async function withOwner<T>(
  config: FullDatabaseConfig,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: config.migration.url.reveal(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    ...(config.tlsOptions === undefined ? {} : { ssl: config.tlsOptions }),
  });
  // A connection lost while idle between batches must fail the next query,
  // not take the process down from an emitter nobody listens to.
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Short locks and statements, so the backfill gives way to traffic rather than
// the other way round. All transaction local.
async function begin(client: pg.Client, readOnly: boolean): Promise<void> {
  await client.query(readOnly ? 'begin read only' : 'begin');
  await client.query('set local role ujira_owner');
  await client.query(
    "select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)",
  );
}

// An erased recipient holds the erasure marker in the plain column and nothing
// sealed, by design, and never changes again, so it is never pending.
const PENDING =
  '(erased_at is null and (label is not null or label_key_version <> $1::bigint))';

async function pendingCount(client: pg.Client, version: number): Promise<number> {
  await begin(client, true);
  try {
    const { rows } = await client.query<{ count: string }>(
      `select count(*)::text as count from ujira.recipients where ${PENDING}`,
      [String(version)],
    );
    return Number.parseInt(rows[0]?.count ?? '0', 10);
  } finally {
    await client.query('rollback');
  }
}

function ownerOf(row: RecipientRow): LabelOwner {
  return { principalId: row.principal_id, projectId: row.project_id, recipientId: row.id };
}

function scopeOf(row: RecipientRow): LabelScope {
  return { principalId: row.principal_id, projectId: row.project_id, mandateId: row.mandate_id };
}

// The label a row holds, or undefined when its sealed label does not open.
function plainOf(labels: RecipientLabelProtector, row: RecipientRow): string | undefined {
  if (row.label !== null) return row.label;
  if (row.label_ciphertext === null || row.label_nonce === null) return undefined;
  try {
    return labels.open(ownerOf(row), { ciphertext: row.label_ciphertext, nonce: row.label_nonce });
  } catch {
    return undefined;
  }
}

// True when the row holds the label sealed for its owner and hashed under the
// current key, and no plain copy.
function holds(labels: RecipientLabelProtector, row: RecipientRow, label: string): boolean {
  if (row.label !== null || row.label_ciphertext === null || row.label_nonce === null) {
    return false;
  }
  if (row.label_hash === null || row.label_key_version !== String(labels.currentVersion)) {
    return false;
  }
  let opened: string;
  try {
    opened = labels.open(ownerOf(row), {
      ciphertext: row.label_ciphertext,
      nonce: row.label_nonce,
    });
  } catch {
    return false;
  }
  return opened === label && labels.hash(scopeOf(row), label).hash.equals(row.label_hash);
}

const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === '23505';

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const SELECT_BATCH = `
  select principal_id, project_id, id, mandate_id, label, label_ciphertext, label_nonce,
         label_hash, label_key_version::text as label_key_version
    from ujira.recipients
   where id > $2::uuid and ${PENDING}
   order by id
   limit $3
   for update skip locked`;

const UPDATE_ROW = `
  update ujira.recipients
     set label = null, label_ciphertext = $2, label_nonce = $3, label_hash = $4,
         label_key_version = $5::bigint
   where id = $1
  returning principal_id, project_id, id, mandate_id, label, label_ciphertext, label_nonce,
            label_hash, label_key_version::text as label_key_version`;

export async function runLabelBackfill(
  config: FullDatabaseConfig,
  o: LabelBackfillOptions,
): Promise<LabelBackfillReport> {
  const size = batchSizeOf(o.batchSize);
  const { labels, log } = o;
  const version = labels.currentVersion;
  return withOwner(config, async (client) => {
    if (o.dryRun === true) {
      const remaining = await pendingCount(client, version);
      log(`label backfill: dry run, ${String(remaining)} recipients to seal or rehash`);
      return { sealed: 0, conflicts: 0, unreadable: 0, batches: 0, remaining };
    }
    let after = START;
    let sealed = 0;
    let conflicts = 0;
    let unreadable = 0;
    let batches = 0;
    for (;;) {
      if (o.maxBatches !== undefined && batches >= o.maxBatches) break;
      await begin(client, false);
      let committed = false;
      try {
        const { rows } = await client.query<RecipientRow>(SELECT_BATCH, [
          String(version),
          after,
          size,
        ]);
        const last = rows.at(-1);
        if (last === undefined) {
          await client.query('commit');
          committed = true;
          break;
        }
        let batchSealed = 0;
        for (const row of rows) {
          const label = plainOf(labels, row);
          if (label === undefined) {
            unreadable += 1;
            log(
              `label backfill: recipient ${row.id} holds a sealed label the loaded keys do not open; left as it is`,
            );
            continue;
          }
          const box = labels.seal(ownerOf(row), label);
          const hashed = labels.hash(scopeOf(row), label);
          await client.query('savepoint label_row');
          let written: RecipientRow | undefined;
          try {
            ({
              rows: [written],
            } = await client.query<RecipientRow>(UPDATE_ROW, [
              row.id,
              box.ciphertext,
              box.nonce,
              hashed.hash,
              String(hashed.version),
            ]));
          } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            await client.query('rollback to savepoint label_row');
            conflicts += 1;
            log(
              `label backfill: recipient ${row.id} has a label another recipient on its mandate already uses in another case; left as it is`,
            );
            continue;
          }
          if (written === undefined || !holds(labels, written, label)) {
            throw new LabelBackfillError(
              'VERIFY_FAILED',
              `recipient ${row.id} did not read back as sealed; its batch was rolled back and the run stopped`,
            );
          }
          await client.query('release savepoint label_row');
          batchSealed += 1;
        }
        await client.query('commit');
        committed = true;
        sealed += batchSealed;
        batches += 1;
        after = last.id;
        log(
          `label backfill: batch ${String(batches)}, ${String(batchSealed)} sealed, ${String(sealed)} so far`,
        );
      } finally {
        if (!committed) await client.query('rollback').catch(() => undefined);
      }
      if (o.pauseMs !== undefined && o.pauseMs > 0) await pause(o.pauseMs);
    }
    const remaining = await pendingCount(client, version);
    log(
      `label backfill: ${String(sealed)} sealed, ${String(conflicts)} conflicts, ${String(unreadable)} unreadable, ${String(remaining)} remaining`,
    );
    return { sealed, conflicts, unreadable, batches, remaining };
  });
}

// Reads every recipient and checks it, changing nothing: what must hold
// before the plain column can be dropped. Plain rows, rows on an earlier hash
// key and rows whose sealed label does not check out are counted apart.
export async function verifyLabels(
  config: FullDatabaseConfig,
  o: Pick<LabelBackfillOptions, 'labels' | 'batchSize' | 'log'>,
): Promise<LabelVerifyReport> {
  const size = batchSizeOf(o.batchSize);
  const { labels, log } = o;
  return withOwner(config, async (client) => {
    let after = START;
    let rows = 0;
    let plain = 0;
    let stale = 0;
    let failed = 0;
    for (;;) {
      await begin(client, true);
      let page: RecipientRow[];
      try {
        ({ rows: page } = await client.query<RecipientRow>(
          `select principal_id, project_id, id, mandate_id, label, label_ciphertext, label_nonce,
                  label_hash, label_key_version::text as label_key_version
             from ujira.recipients
            where id > $1::uuid
              -- An erased recipient has no label left to check.
              and erased_at is null
            order by id
            limit $2`,
          [after, size],
        ));
      } finally {
        await client.query('rollback');
      }
      const last = page.at(-1);
      if (last === undefined) break;
      for (const row of page) {
        rows += 1;
        if (row.label !== null) {
          plain += 1;
          continue;
        }
        if (row.label_key_version !== String(labels.currentVersion)) {
          stale += 1;
          continue;
        }
        const label = plainOf(labels, row);
        if (label === undefined || !holds(labels, row, label)) {
          failed += 1;
          log(`label verify: recipient ${row.id} does not check out`);
        }
      }
      after = last.id;
    }
    log(
      `label verify: ${String(rows)} recipients, ${String(plain)} plain, ${String(stale)} on an earlier hash key, ${String(failed)} failed`,
    );
    return { rows, plain, stale, failed };
  });
}
