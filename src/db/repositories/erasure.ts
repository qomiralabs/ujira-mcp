// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Erasing a recipient's personal data, and the ledger of erasures.
//
// One call does the whole erasure in the caller's tenant transaction, so it
// lands everywhere or nowhere. The money records keep what they need to be
// checked: payouts, legs and receipts are not touched, and a destination a
// leg paid stays on its method. Everything else that says who the person is
// goes or is overwritten with the erasure marker, and the ledger row says
// who asked and when, never what was removed.
//
// The ledger also crosses tenants, as the worker, for a restore: a copy
// restored from before an erasure is brought back in line by applying every
// erasure since, from the ledger kept outside it.

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { audit, type AuditActor } from './audit.js';
import { checkedLimit, pageOf, PageRequestError, type Page, type PageRequest } from './page.js';
import { bytesHex32 } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

// principal: someone acting for the tenant. operator: UJIRA staff, on a
// request that reached us directly. restore: applied again to a restored copy.
export type ErasureRequester = 'principal' | 'operator' | 'restore';

const REQUESTERS: ReadonlySet<string> = new Set<ErasureRequester>([
  'principal',
  'operator',
  'restore',
]);

export interface RecipientErasure {
  readonly id: string;
  readonly projectId: string;
  readonly recipientId: string;
  readonly requestedBy: ErasureRequester;
  readonly actor: AuditActor;
  readonly erasedAt: Date;
}

// How many of each copy went, never which.
export interface ErasureCounts {
  readonly emails: number;
  readonly payoutMethods: number;
  readonly walletChallenges: number;
  readonly signingRequests: number;
  readonly embedSessions: number;
  readonly identityChecks: number;
  readonly storedAnswers: number;
  readonly consoleEntries: number;
  readonly consoleReceipts: number;
}

export type ErasureOutcome =
  | {
      readonly kind: 'erased';
      readonly erasure: RecipientErasure;
      readonly removed: ErasureCounts;
    }
  | { readonly kind: 'already_erased'; readonly erasure: RecipientErasure }
  | { readonly kind: 'not_found' };

export interface ErasureRequest {
  readonly recipientId: string;
  readonly requestedBy: ErasureRequester;
  readonly actor: AuditActor;
}

// What the label of an erased recipient reads. The database writes the same,
// from the same id, so the two agree without either being told.
export function erasedLabel(recipientId: string): string {
  return `erased:${recipientId}`;
}

const AUDIT_REASONS: Readonly<Record<ErasureRequester, string>> = {
  principal: 'principal_request',
  operator: 'operator_request',
  restore: 'restore_replay',
};

const erasureColumns = [
  'id',
  'project_id',
  'recipient_id',
  'requested_by',
  'actor_kind',
  'actor_id',
  'erased_at',
] as const;

// The column checks make these unreachable unless the code and the migration
// drift apart, which is worth failing loudly on.
function requesterOf(value: string): ErasureRequester {
  if (!REQUESTERS.has(value)) {
    throw new Error('an erasure row holds a requester this code does not know');
  }
  return value as ErasureRequester;
}

function actorOf(kind: string, id: string | null): AuditActor {
  if (kind === 'system' && id === null) return { kind: 'system' };
  if ((kind === 'member' || kind === 'token') && id !== null) return { kind, id };
  throw new Error('an erasure row holds an actor this code does not know');
}

function toErasure(row: {
  id: string;
  project_id: string;
  recipient_id: string;
  requested_by: string;
  actor_kind: string;
  actor_id: string | null;
  erased_at: Date;
}): RecipientErasure {
  return {
    id: row.id,
    projectId: row.project_id,
    recipientId: row.recipient_id,
    requestedBy: requesterOf(row.requested_by),
    actor: actorOf(row.actor_kind, row.actor_id),
    erasedAt: row.erased_at,
  };
}

// A row count as a number. Counts here are a handful of rows, never money.
function count(rows: bigint | undefined): number {
  return Number.parseInt((rows ?? 0n).toString(), 10);
}

// The console's names for a mandate's recipients, as it stores them. Anything
// else in the list is left exactly as it was.
interface ConsoleEntry {
  readonly recipientRef?: unknown;
  readonly address?: unknown;
}

function isEntry(value: unknown): value is ConsoleEntry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A stored answer with the recipient's personal fields overwritten: its label
// becomes the marker and its email and address go, wherever the answer names
// the recipient by id. A signing request in it that names a destination the
// erasure removed loses its envelope and summary too. Null when nothing in it
// needed changing, or when it is not JSON, which no answer we store is.
function scrubbedAnswer(
  body: string,
  recipientId: string,
  removedDestinations: readonly string[],
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const marker = erasedLabel(recipientId);
  // An object, so the walk below can say it changed something.
  const seen = { changed: false };
  const names = (text: unknown): boolean =>
    typeof text === 'string' && removedDestinations.some((d) => text.includes(d));
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== 'object' || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = walk(inner);
    if (out['id'] === recipientId) {
      if ('label' in out && out['label'] !== marker) {
        out['label'] = marker;
        seen.changed = true;
      }
      for (const key of ['email', 'address']) {
        if (key in out && out[key] !== null) {
          out[key] = null;
          seen.changed = true;
        }
      }
    }
    if ('summary' in out && 'xdr' in out && names(out['summary'])) {
      out['summary'] = marker;
      out['xdr'] = marker;
      seen.changed = true;
    }
    return out;
  };
  const scrubbed = walk(parsed);
  return seen.changed ? JSON.stringify(scrubbed) : null;
}

export const recipientErasures = {
  // Erases the recipient in the transaction's project. A recipient of another
  // tenant reads as not found, as one that does not exist does. Asking again
  // for an erased recipient changes nothing and answers with the first row.
  erase: async (db: Tx, input: ErasureRequest): Promise<ErasureOutcome> => {
    // Locked, so two erasures of one recipient run one after the other and the
    // second finds the first done rather than failing on the ledger's key.
    const found = await db
      .selectFrom('ujira.recipients')
      .select(['id', 'mandate_id', 'recipient_ref', 'erased_at'])
      .where('id', '=', input.recipientId)
      .forUpdate()
      .executeTakeFirst();
    if (found === undefined) return { kind: 'not_found' };
    if (found.erased_at !== null) {
      const erasure = await recipientErasures.get(db, found.id);
      // The database writes the two together, so this means a bug, not a race.
      if (erasure === undefined) throw new Error('an erased recipient has no erasure row');
      return { kind: 'already_erased', erasure };
    }

    const methods = await db
      .selectFrom('ujira.payout_methods')
      .select(['id', 'destination_address'])
      .where('recipient_id', '=', found.id)
      .execute();

    const row = await db
      .insertInto('ujira.recipient_erasures')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        recipient_id: found.id,
        requested_by: input.requestedBy,
        actor_kind: input.actor.kind,
        actor_id: input.actor.kind === 'system' ? null : input.actor.id,
      })
      .returning(erasureColumns)
      .executeTakeFirstOrThrow();

    // The trigger writes the marker, the suspension and the time.
    await db
      .updateTable('ujira.recipients')
      .set({ erased_at: sql<Date>`now()` })
      .where('id', '=', found.id)
      .execute();

    const emails = await db
      .deleteFrom('ujira.recipient_pii')
      .where('recipient_id', '=', found.id)
      .executeTakeFirst();

    const methodIds = methods.map((m) => m.id);
    const challenges =
      methodIds.length === 0
        ? 0
        : count(
            (
              await db
                .deleteFrom('ujira.wallet_challenges')
                .where('payout_method_id', 'in', methodIds)
                .executeTakeFirst()
            ).numDeletedRows,
          );

    // A method a leg paid is part of that payout's record and stays.
    const removedMethods = await sql<{ destination_address: string }>`
      delete from ujira.payout_methods as m
       where m.recipient_id = ${found.id}
         and not exists (
           select 1
             from ujira.payout_legs as l
            where l.principal_id = m.principal_id
              and l.project_id = m.project_id
              and l.payout_method_id = m.id
         )
      returning m.destination_address
    `.execute(db);
    const removedDestinations = removedMethods.rows.map((m) => m.destination_address);

    // Requests never signed that would allow a destination now gone.
    let unsignedRequests = 0;
    if (removedDestinations.length > 0) {
      const dropped = await sql`
        delete from ujira.signing_requests as s
         where s.mandate_id = ${found.mandate_id}
           and s.action = 'allow_recipients'
           and s.submitted_at is null
           and exists (
             select 1
               from unnest(${removedDestinations}::text[]) as d (destination)
              where position(d.destination in s.summary) > 0
           )
      `.execute(db);
      unsignedRequests = count(dropped.numAffectedRows);
    }

    const sessions = await db
      .updateTable('ujira.embed_sessions')
      .set({ revoked_at: sql<Date>`now()` })
      .where('recipient_id', '=', found.id)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();

    // The trigger on the table writes the blanks; setting erased_at above is
    // what lets it, so this only has to touch the rows.
    const identities = await db
      .updateTable('ujira.recipient_identities')
      .set({ nullifier_hmac: null })
      .where('recipient_id', '=', found.id)
      .executeTakeFirst();

    const answers = await db
      .selectFrom('ujira.idempotency_keys')
      .select(['id', 'response_body'])
      .where(sql<boolean>`position(${found.id}::text in response_body) > 0`)
      .execute();
    let storedAnswers = 0;
    for (const answer of answers) {
      if (answer.response_body === null) continue;
      const scrubbed = scrubbedAnswer(answer.response_body, found.id, removedDestinations);
      if (scrubbed === null) continue;
      await db
        .updateTable('ujira.idempotency_keys')
        .set({ response_body: scrubbed })
        .where('id', '=', answer.id)
        .execute();
      storedAnswers += 1;
    }

    // The old console keeps its own names for a mandate's recipients, keyed by
    // the same reference the chain knows the person by.
    let consoleEntries = 0;
    let consoleReceipts = 0;
    const consoleMandate = await db
      .selectFrom('ujira.console_mandates')
      .select(['recipients'])
      .where('mandate_id', '=', found.mandate_id)
      .executeTakeFirst();
    if (consoleMandate !== undefined && Array.isArray(consoleMandate.recipients)) {
      const ref = bytesHex32(found.recipient_ref);
      const entries: unknown[] = consoleMandate.recipients;
      const kept = entries.filter((entry) => !(isEntry(entry) && entry.recipientRef === ref));
      const addresses = entries
        .filter((entry): entry is ConsoleEntry => isEntry(entry) && entry.recipientRef === ref)
        .map((entry) => entry.address)
        .filter((address): address is string => typeof address === 'string');
      consoleEntries = entries.length - kept.length;
      if (consoleEntries > 0) {
        await db
          .updateTable('ujira.console_mandates')
          .set({ recipients: JSON.stringify(kept) })
          .where('mandate_id', '=', found.mandate_id)
          .execute();
      }
      if (addresses.length > 0) {
        const relabelled = await db
          .updateTable('ujira.receipt_log')
          .set({ recipient: erasedLabel(found.id) })
          .where('mandate_id', '=', found.mandate_id)
          .where('destination', 'in', addresses)
          .where('recipient', '<>', erasedLabel(found.id))
          .executeTakeFirst();
        consoleReceipts = count(relabelled.numUpdatedRows);
      }
    }

    await audit.record(db, {
      action: 'recipient.erased',
      actor: input.actor,
      metadata: {
        target_type: 'recipient',
        target_id: found.id,
        reason_code: AUDIT_REASONS[input.requestedBy],
      },
    });

    return {
      kind: 'erased',
      erasure: toErasure(row),
      removed: {
        emails: count(emails.numDeletedRows),
        payoutMethods: removedDestinations.length,
        walletChallenges: challenges,
        signingRequests: unsignedRequests,
        embedSessions: count(sessions.numUpdatedRows),
        identityChecks: count(identities.numUpdatedRows),
        storedAnswers,
        consoleEntries,
        consoleReceipts,
      },
    };
  },

  get: async (db: Tx, recipientId: string): Promise<RecipientErasure | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_erasures')
      .select(erasureColumns)
      .where('recipient_id', '=', recipientId)
      .executeTakeFirst();
    return row === undefined ? undefined : toErasure(row);
  },

  // The project's erasures in key order.
  list: async (db: Tx, page: PageRequest): Promise<Page<RecipientErasure>> => {
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.recipient_erasures')
      .select(erasureColumns)
      .orderBy('id')
      .limit(limit + 1);
    if (page.after !== undefined) query = query.where('id', '>', page.after);
    return pageOf((await query.execute()).map(toErasure), limit, (erasure) => erasure.id);
  },
};

// One erasure as the ledger carries it across tenants: ids and the time.
export interface LedgerEntry {
  readonly principalId: string;
  readonly projectId: string;
  readonly erasureId: string;
  readonly recipientId: string;
  readonly erasedAt: Date;
}

export interface LedgerCursor {
  readonly erasedAt: Date;
  readonly erasureId: string;
}

export const MAX_LEDGER_PAGE = 1000;

// As the worker, in db.unscoped(): one definer function owned by the
// retention role, which reads the ids and times and nothing else.
export const erasureLedger = {
  page: async (db: Tx, after: LedgerCursor | undefined, limit: number): Promise<LedgerEntry[]> => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LEDGER_PAGE) {
      throw new PageRequestError(
        `a ledger page is a whole number from 1 to ${String(MAX_LEDGER_PAGE)}`,
      );
    }
    const result = await sql<{
      principal_id: string;
      project_id: string;
      erasure_id: string;
      recipient_id: string;
      erased_at: Date;
    }>`
      select principal_id, project_id, erasure_id, recipient_id, erased_at
        from ujira.recipient_erasure_ledger(
          ${after?.erasedAt ?? null}::timestamptz,
          ${after?.erasureId ?? null}::uuid,
          ${limit}::integer
        )
    `.execute(db);
    return result.rows.map((row) => ({
      principalId: row.principal_id,
      projectId: row.project_id,
      erasureId: row.erasure_id,
      recipientId: row.recipient_id,
      erasedAt: row.erased_at,
    }));
  },
};

// For the cross-tenant matrix, which requires a case for each method here.
export const erasureRepositories = { recipientErasures } as const;
