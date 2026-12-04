// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Erasing a recipient's personal data on request, and putting erasures back
// after a restore.
//
// A principal erases through /v1, an operator through the erasure command;
// both land here and in the same repository call, so the rules cannot differ
// between them. Each erasure writes one log line of ids and counts. That line
// is also a copy of the ledger outside the database: a backup restored from
// before an erasure is brought back in line by replaying those lines, or an
// export of the ledger, through `replay`.

import { z } from 'zod';

import {
  erasureLedger,
  recipientErasures,
  type AuditActor,
  type Database,
  type ErasureCounts,
  type LedgerCursor,
  type LedgerEntry,
  type ProjectContext,
  type RecipientErasure,
} from '../db/index.js';
import { logLine, type Log } from '../log.js';

export type ErasureErrorCode = 'RECIPIENT_NOT_FOUND';

export class ErasureError extends Error {
  override readonly name = 'ErasureError';

  constructor(
    readonly code: ErasureErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// A line of replay input that is not an erasure record. Named by its line
// number only, so nothing from the file reaches a log or a terminal.
export class ReplayInputError extends Error {
  override readonly name = 'ReplayInputError';

  constructor(readonly line: number) {
    super(`line ${String(line)} is not an erasure record`);
  }
}

export interface EraseInput {
  readonly recipientId: string;
  readonly actor: AuditActor;
  readonly requestedBy: 'principal' | 'operator';
}

export interface ErasureResult {
  readonly erasure: RecipientErasure;
  // True when the recipient was erased before this call, which changed nothing.
  readonly alreadyErased: boolean;
  // What this call removed, or null when it changed nothing.
  readonly removed: ErasureCounts | null;
}

// One erasure to apply again: the ids the ledger and the log line both carry.
export interface ReplayRecord {
  readonly principalId: string;
  readonly projectId: string;
  readonly recipientId: string;
}

export interface ReplayReport {
  // Erased now, because the restored copy still held the data.
  readonly applied: number;
  // Already erased in the restored copy.
  readonly alreadyErased: number;
  // Not in the restored copy at all, so there was nothing to erase.
  readonly absent: number;
}

export interface RecipientErasureService {
  erase(context: ProjectContext, input: EraseInput, correlationId: string): Promise<ErasureResult>;
  // One page of the ledger across every tenant, oldest first.
  ledger(after: LedgerCursor | undefined, limit: number): Promise<LedgerEntry[]>;
  replay(records: readonly ReplayRecord[], correlationId: string): Promise<ReplayReport>;
}

export interface RecipientErasureServiceOptions {
  readonly db: Database;
  readonly log?: Log;
}

// The event every erasure logs, which replay reads back.
export const ERASED_EVENT = 'recipient_erased';

export function createRecipientErasureService(
  o: RecipientErasureServiceOptions,
): RecipientErasureService {
  const log = o.log ?? (() => undefined);

  function logged(
    context: ProjectContext,
    erasure: RecipientErasure,
    removed: ErasureCounts,
    correlationId: string,
  ): void {
    log(
      logLine(ERASED_EVENT, {
        correlationId,
        principalId: context.principalId,
        projectId: context.projectId,
        recipientId: erasure.recipientId,
        erasureId: erasure.id,
        requestedBy: erasure.requestedBy,
        actorKind: erasure.actor.kind,
        emails: removed.emails,
        payoutMethods: removed.payoutMethods,
        walletChallenges: removed.walletChallenges,
        signingRequests: removed.signingRequests,
        embedSessions: removed.embedSessions,
        identityChecks: removed.identityChecks,
        storedAnswers: removed.storedAnswers,
        consoleEntries: removed.consoleEntries,
        consoleReceipts: removed.consoleReceipts,
      }),
    );
  }

  return {
    async erase(context, input, correlationId) {
      const outcome = await o.db.tenant(context).transaction((tx) =>
        recipientErasures.erase(tx, {
          recipientId: input.recipientId,
          requestedBy: input.requestedBy,
          actor: input.actor,
        }),
      );
      switch (outcome.kind) {
        case 'not_found':
          throw new ErasureError('RECIPIENT_NOT_FOUND', 'no such recipient in this project');
        case 'already_erased':
          return { erasure: outcome.erasure, alreadyErased: true, removed: null };
        case 'erased':
          logged(context, outcome.erasure, outcome.removed, correlationId);
          return { erasure: outcome.erasure, alreadyErased: false, removed: outcome.removed };
      }
    },

    ledger(after, limit) {
      return o.db.unscoped((tx) => erasureLedger.page(tx, after, limit), 'worker');
    },

    async replay(records, correlationId) {
      let applied = 0;
      let alreadyErased = 0;
      let absent = 0;
      for (const record of records) {
        const context = { principalId: record.principalId, projectId: record.projectId };
        const outcome = await o.db.tenant(context).transaction((tx) =>
          recipientErasures.erase(tx, {
            recipientId: record.recipientId,
            requestedBy: 'restore',
            actor: { kind: 'system' },
          }),
        );
        if (outcome.kind === 'not_found') absent += 1;
        else if (outcome.kind === 'already_erased') alreadyErased += 1;
        else {
          applied += 1;
          logged(context, outcome.erasure, outcome.removed, correlationId);
        }
      }
      log(logLine('recipient_erasure_replay', { correlationId, applied, alreadyErased, absent }));
      return { applied, alreadyErased, absent };
    },
  };
}

const recordSchema = z.object({
  principalId: z.uuid(),
  projectId: z.uuid(),
  recipientId: z.uuid(),
});

export interface ParsedReplay {
  readonly records: readonly ReplayRecord[];
  // Lines that are something else in a log file: other events, or free text.
  readonly skipped: number;
}

/**
 * Reads replay input: JSON lines, each either a line of the ledger export or
 * a log record. A log record of any other event, and any line that is not a
 * JSON object, is skipped and counted, since a log file holds every kind of
 * line. A line that claims to be an erasure and does not hold three ids
 * stops the read, because applying the rest would hide that one was lost.
 * One recipient named twice is applied once.
 */
export function parseReplayLines(text: string): ParsedReplay {
  const records = new Map<string, ReplayRecord>();
  let skipped = 0;
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      skipped += 1;
      continue;
    }
    const event = (value as { event?: unknown }).event;
    if (event !== undefined && event !== ERASED_EVENT) {
      skipped += 1;
      continue;
    }
    const parsed = recordSchema.safeParse(value);
    if (!parsed.success) throw new ReplayInputError(index + 1);
    const { principalId, projectId, recipientId } = parsed.data;
    records.set(`${principalId}/${projectId}/${recipientId}`, {
      principalId,
      projectId,
      recipientId,
    });
  }
  return { records: [...records.values()], skipped };
}

/** One ledger entry as a line of the export, which replay reads back. */
export function ledgerLine(entry: LedgerEntry): string {
  return JSON.stringify({
    principalId: entry.principalId,
    projectId: entry.projectId,
    recipientId: entry.recipientId,
    erasureId: entry.erasureId,
    erasedAt: entry.erasedAt.toISOString(),
  });
}
