// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The people a mandate pays, their one optional piece of personal data, and the
// destinations they are paid at. As everywhere, no method takes a tenant id.
//
// A label is stored sealed, with a keyed hash beside it for lookup and for its
// uniqueness, through the protector the transaction carries. A row written
// before labels were sealed keeps its plain label until the backfill reaches
// it, so every read here takes either, and a lookup by name matches either.

import { randomUUID } from 'node:crypto';

import { sql, type Kysely } from 'kysely';

import type { Schema } from '../schema.js';
import { checkedLimit, pageOf, PageRequestError, type Page, type PageRequest } from './page.js';
import {
  isStorableLabel,
  recipientLabelsOf,
  type LabelHash,
  type RecipientLabelProtector,
} from './recipient-labels.js';
import { bytesHex32, hex32Bytes, RepositoryInputError, type AccountParser } from './values.js';

type Tx = Kysely<Schema>;

const CURRENT_PRINCIPAL = sql<string>`ujira.current_principal_id()`;
const CURRENT_PROJECT = sql<string>`ujira.current_project_id()`;

export type RecipientStatus = 'active' | 'suspended';

export interface Recipient {
  readonly id: string;
  readonly projectId: string;
  readonly mandateId: string;
  readonly label: string;
  // The hash the chain knows the person by, as 64 lowercase hex digits.
  readonly recipientRef: string;
  readonly status: RecipientStatus;
  readonly createdAt: Date;
}

export interface NewRecipient {
  readonly mandateId: string;
  readonly label: string;
  readonly recipientRef: string;
}

const RECIPIENT_STATUSES: ReadonlySet<string> = new Set<RecipientStatus>(['active', 'suspended']);

// The column check makes this unreachable unless the two lists drift apart.
function recipientStatus(value: string): RecipientStatus {
  if (!RECIPIENT_STATUSES.has(value)) {
    throw new Error('a recipient row holds a status this code does not know');
  }
  return value as RecipientStatus;
}

const recipientColumns = [
  'id',
  'principal_id',
  'project_id',
  'mandate_id',
  'label',
  'label_ciphertext',
  'label_nonce',
  'recipient_ref',
  'status',
  'created_at',
] as const;

// The columns a label is read from, for the other repositories that show one.
export interface LabelColumns {
  readonly id: string;
  readonly principal_id: string;
  readonly project_id: string;
  readonly label: string | null;
  readonly label_ciphertext: Buffer | null;
  readonly label_nonce: Buffer | null;
}

export const labelColumns = [
  'id',
  'principal_id',
  'project_id',
  'label',
  'label_ciphertext',
  'label_nonce',
] as const;

// The sealed label when there is one, else the plain label of a row the
// backfill has not reached yet. The owner is read from the row itself, which
// the policies have already held to the transaction's tenant.
export function labelOf(labels: RecipientLabelProtector, row: LabelColumns): string {
  if (row.label_ciphertext !== null && row.label_nonce !== null) {
    return labels.open(
      { principalId: row.principal_id, projectId: row.project_id, recipientId: row.id },
      { ciphertext: row.label_ciphertext, nonce: row.label_nonce },
    );
  }
  // The column checks make this unreachable.
  if (row.label === null) throw new Error('a recipient row holds no label');
  return row.label;
}

function toRecipient(
  labels: RecipientLabelProtector,
  row: LabelColumns & {
    mandate_id: string;
    recipient_ref: Buffer;
    status: string;
    created_at: Date;
  },
): Recipient {
  return {
    id: row.id,
    projectId: row.project_id,
    mandateId: row.mandate_id,
    label: labelOf(labels, row),
    recipientRef: bytesHex32(row.recipient_ref),
    status: recipientStatus(row.status),
    createdAt: row.created_at,
  };
}

// The most a single read asks for by id, the size of the largest page.
const MAX_RECIPIENTS_PER_READ = 100;

// A project scope never has a null project. Scope all does, and every write
// under it is refused before a row exists, so what it would seal is never kept.
const NO_PROJECT = '00000000-0000-0000-0000-000000000000';

async function currentTenant(db: Tx): Promise<{ principalId: string; projectId: string }> {
  const { rows } = await sql<{ principal_id: string; project_id: string | null }>`
    select ujira.current_principal_id() as principal_id, ujira.current_project_id() as project_id
  `.execute(db);
  const row = rows[0];
  if (row === undefined) throw new Error('the tenant context query returned no row');
  return { principalId: row.principal_id, projectId: row.project_id ?? NO_PROJECT };
}

function hashMatches(hashes: readonly LabelHash[]) {
  return sql<boolean>`(${sql.join(
    hashes.map(
      (h) => sql`(label_key_version = ${String(h.version)}::bigint and label_hash = ${h.hash})`,
    ),
    sql` or `,
  )})`;
}

export const recipients = {
  // A label already on the mandate, in any case, is refused, 23505, and so is
  // a recipient ref already on it. A mandate outside the transaction's project
  // fails its key, 23503. A label no row may hold is refused before any query.
  create: async (db: Tx, input: NewRecipient): Promise<Recipient> => {
    const labels = recipientLabelsOf(db);
    if (!isStorableLabel(input.label)) throw new RepositoryInputError('label');
    const recipientRef = hex32Bytes(input.recipientRef, 'recipientRef');
    const tenant = await currentTenant(db);
    // Made here rather than by the database, so the sealed label can be bound
    // to the row it belongs to before the row exists.
    const id = randomUUID();
    const sealed = labels.seal({ ...tenant, recipientId: id }, input.label);
    const hashed = labels.hash({ ...tenant, mandateId: input.mandateId }, input.label);
    const row = await db
      .insertInto('ujira.recipients')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        id,
        mandate_id: input.mandateId,
        label: null,
        label_ciphertext: sealed.ciphertext,
        label_nonce: sealed.nonce,
        label_hash: hashed.hash,
        label_key_version: String(hashed.version),
        recipient_ref: recipientRef,
      })
      .returning(recipientColumns)
      .executeTakeFirstOrThrow();
    return toRecipient(labels, row);
  },

  get: async (db: Tx, id: string): Promise<Recipient | undefined> => {
    const labels = recipientLabelsOf(db);
    const row = await db
      .selectFrom('ujira.recipients')
      .select(recipientColumns)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toRecipient(labels, row);
  },

  // Several at once, in no particular order, so a batch of payouts reads its
  // recipients in one query. An id the transaction cannot see is left out.
  getMany: async (db: Tx, ids: readonly string[]): Promise<Recipient[]> => {
    if (ids.length === 0) return [];
    const labels = recipientLabelsOf(db);
    if (ids.length > MAX_RECIPIENTS_PER_READ) {
      throw new PageRequestError(
        `ask for at most ${String(MAX_RECIPIENTS_PER_READ)} recipients at a time`,
      );
    }
    const rows = await db
      .selectFrom('ujira.recipients')
      .select(recipientColumns)
      .where('id', 'in', [...ids])
      .execute();
    return rows.map((row) => toRecipient(labels, row));
  },

  // Every recipient of the transaction's project, whichever mandate, in key order.
  listInProject: async (db: Tx, page: PageRequest): Promise<Page<Recipient>> => {
    const labels = recipientLabelsOf(db);
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.recipients')
      .select(recipientColumns)
      .orderBy('id')
      .limit(limit + 1);
    if (page.after !== undefined) query = query.where('id', '>', page.after);
    return pageOf(
      (await query.execute()).map((row) => toRecipient(labels, row)),
      limit,
      (recipient) => recipient.id,
    );
  },

  // One mandate's recipients, in key order.
  list: async (db: Tx, mandateId: string, page: PageRequest): Promise<Page<Recipient>> => {
    const labels = recipientLabelsOf(db);
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.recipients')
      .select(recipientColumns)
      .where('mandate_id', '=', mandateId)
      .orderBy('id')
      .limit(limit + 1);
    if (page.after !== undefined) query = query.where('id', '>', page.after);
    return pageOf(
      (await query.execute()).map((row) => toRecipient(labels, row)),
      limit,
      (recipient) => recipient.id,
    );
  },

  // How an agent names someone. Case does not matter, as it does not for the
  // uniqueness of labels. The hash is the mandate's project's, so the mandate
  // is read first; one the transaction cannot see has no recipients for it.
  findByLabel: async (db: Tx, mandateId: string, label: string): Promise<Recipient | undefined> => {
    const labels = recipientLabelsOf(db);
    const mandate = await db
      .selectFrom('ujira.mandates')
      .select(['principal_id', 'project_id'])
      .where('id', '=', mandateId)
      .executeTakeFirst();
    if (mandate === undefined) return undefined;
    const hashes = labels.lookupHashes(
      { principalId: mandate.principal_id, projectId: mandate.project_id, mandateId },
      label,
    );
    const row = await db
      .selectFrom('ujira.recipients')
      .select(recipientColumns)
      .where('mandate_id', '=', mandateId)
      .where((eb) =>
        eb.or([
          hashMatches(hashes),
          // A row the backfill has not sealed yet.
          eb(sql<string>`lower(label)`, '=', sql<string>`lower(${label}::text)`),
        ]),
      )
      .executeTakeFirst();
    return row === undefined ? undefined : toRecipient(labels, row);
  },

  // True when the recipient was found and moved. A move the status machine
  // does not allow is refused, UJ004.
  setStatus: async (db: Tx, id: string, status: RecipientStatus): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.recipients')
      .set({ status })
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

// Sealed by the key module under the project's key, as an agent secret is.
export interface SealedEmail {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
}

export const recipientPii = {
  // Writes or replaces the recipient's email. A recipient outside the
  // transaction's project fails its key, 23503.
  setEmail: async (db: Tx, recipientId: string, email: SealedEmail): Promise<void> => {
    await db
      .insertInto('ujira.recipient_pii')
      .values({
        principal_id: CURRENT_PRINCIPAL,
        project_id: CURRENT_PROJECT,
        recipient_id: recipientId,
        email_ciphertext: email.ciphertext,
        email_nonce: email.nonce,
      })
      .onConflict((conflict) =>
        conflict.columns(['principal_id', 'project_id', 'recipient_id']).doUpdateSet((eb) => ({
          email_ciphertext: eb.ref('excluded.email_ciphertext'),
          email_nonce: eb.ref('excluded.email_nonce'),
        })),
      )
      .execute();
  },

  email: async (db: Tx, recipientId: string): Promise<SealedEmail | undefined> => {
    const row = await db
      .selectFrom('ujira.recipient_pii')
      .select(['email_ciphertext', 'email_nonce'])
      .where('recipient_id', '=', recipientId)
      .executeTakeFirst();
    return row === undefined
      ? undefined
      : { ciphertext: row.email_ciphertext, nonce: row.email_nonce };
  },
};

export type PayoutMethodKind = 'stellar_wallet';

// Who put a destination on file. The owner's word is as good as the allowlist
// they sign for it; the recipient's, through an embed token anyone holding it
// can use, counts only once the wallet has signed to prove it.
export type PayoutMethodSource = 'owner' | 'recipient';

// Room to correct a mistake or two, and a bound on what a leaked embed token
// can write. The database holds the same number, UJ013.
export const MAX_PAYOUT_METHODS_PER_RECIPIENT = 5;

// What the chain last said about a destination. Only receivable can be paid.
// unchecked is a row stored before destinations were checked on the way in.
export type DestinationStatus = 'unchecked' | 'receivable' | 'no_account' | 'no_trustline';

export interface PayoutMethod {
  readonly id: string;
  readonly projectId: string;
  readonly recipientId: string;
  readonly method: PayoutMethodKind;
  readonly destination: string;
  // When the recipient proved they control the destination, or null.
  readonly verifiedAt: Date | null;
  readonly addedBy: PayoutMethodSource;
  readonly destinationStatus: DestinationStatus;
  // When the status was read from the chain; null only while unchecked.
  readonly checkedAt: Date | null;
  readonly createdAt: Date;
}

// The shape of the chain adapter's checkDestination answer.
export type DestinationCheck =
  | { readonly receivable: true }
  | { readonly receivable: false; readonly reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO' };

// A destination that needs a memo never gets a row, so it has no status.
export type StorableCheck =
  | { readonly receivable: true }
  | { readonly receivable: false; readonly reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' };

function statusOfCheck(check: StorableCheck): Exclude<DestinationStatus, 'unchecked'> {
  if (check.receivable) return 'receivable';
  return check.reason === 'NO_ACCOUNT' ? 'no_account' : 'no_trustline';
}

const DESTINATION_STATUSES: ReadonlySet<string> = new Set<DestinationStatus>([
  'unchecked',
  'receivable',
  'no_account',
  'no_trustline',
]);

function destinationStatus(value: string): DestinationStatus {
  if (!DESTINATION_STATUSES.has(value)) {
    throw new Error('a payout method row holds a destination status this code does not know');
  }
  return value as DestinationStatus;
}

export interface NewWalletMethod {
  readonly recipientId: string;
  readonly destination: string;
  // What checkDestination said about this destination just before.
  readonly destinationCheck: DestinationCheck;
  // True when the recipient has just proved control of the destination.
  readonly verified: boolean;
  readonly addedBy: PayoutMethodSource;
}

export type PayoutMethodRefusal = 'DESTINATION_NEEDS_MEMO' | 'METHOD_LIMIT_REACHED';

const REFUSALS: Readonly<Record<PayoutMethodRefusal, string>> = {
  DESTINATION_NEEDS_MEMO: 'the wallet rail sends no memo, and this destination requires one',
  METHOD_LIMIT_REACHED: `a recipient has at most ${String(MAX_PAYOUT_METHODS_PER_RECIPIENT)} payout methods`,
};

export class PayoutMethodRefusedError extends Error {
  override readonly name = 'PayoutMethodRefusedError';

  constructor(
    readonly code: PayoutMethodRefusal,
    options: { cause?: unknown } = {},
  ) {
    super(REFUSALS[code], options.cause === undefined ? undefined : { cause: options.cause });
  }
}

// A payout may go only where the recipient proved control or the owner
// named the destination. The database refuses a leg anywhere else, UJ014.
export function isTrustedMethod(method: Pick<PayoutMethod, 'verifiedAt' | 'addedBy'>): boolean {
  return method.verifiedAt !== null || method.addedBy === 'owner';
}

// The method a payout goes to: the oldest trusted one, given methods oldest
// first as forRecipients returns them. An unproven wallet the recipient saved
// later never displaces it, and is never paid on its own.
export function payoutMethodOf(methods: readonly PayoutMethod[]): PayoutMethod | undefined {
  return methods.find(isTrustedMethod);
}

const METHOD_CAP_SQLSTATE = 'UJ013';

function storable(check: DestinationCheck): StorableCheck {
  if (check.receivable) return check;
  if (check.reason === 'NEEDS_MEMO') throw new PayoutMethodRefusedError('DESTINATION_NEEDS_MEMO');
  return { receivable: false, reason: check.reason };
}

const METHODS: ReadonlySet<string> = new Set<PayoutMethodKind>(['stellar_wallet']);

const SOURCES: ReadonlySet<string> = new Set<PayoutMethodSource>(['owner', 'recipient']);

function payoutMethodSource(value: string): PayoutMethodSource {
  if (!SOURCES.has(value)) {
    throw new Error('a payout method row holds a source this code does not know');
  }
  return value as PayoutMethodSource;
}

function payoutMethodKind(value: string): PayoutMethodKind {
  if (!METHODS.has(value))
    throw new Error('a payout method row holds a method this code does not know');
  return value as PayoutMethodKind;
}

const methodColumns = [
  'id',
  'project_id',
  'recipient_id',
  'method',
  'destination_address',
  'verified_at',
  'added_by',
  'destination_status',
  'destination_checked_at',
  'created_at',
] as const;

function toPayoutMethod(row: {
  id: string;
  project_id: string;
  recipient_id: string;
  method: string;
  destination_address: string;
  verified_at: Date | null;
  added_by: string;
  destination_status: string;
  destination_checked_at: Date | null;
  created_at: Date;
}): PayoutMethod {
  return {
    id: row.id,
    projectId: row.project_id,
    recipientId: row.recipient_id,
    method: payoutMethodKind(row.method),
    destination: row.destination_address,
    verifiedAt: row.verified_at,
    addedBy: payoutMethodSource(row.added_by),
    destinationStatus: destinationStatus(row.destination_status),
    checkedAt: row.destination_checked_at,
    createdAt: row.created_at,
  };
}

export const payoutMethods = {
  // A destination that needs a memo is refused here, before any row, because
  // money sent to it without one is money its owner cannot place. One with no
  // account or no trustline yet is kept: the recipient can fix that, and the
  // payout checks again before it is requested. The same destination twice for
  // one recipient is refused, 23505, and a recipient outside the transaction's
  // project fails its key, 23503. A recipient that already has the most
  // methods it may is refused with METHOD_LIMIT_REACHED, and the transaction
  // cannot be used after that.
  addWallet: async (
    db: Tx,
    input: NewWalletMethod,
    accounts: AccountParser,
  ): Promise<PayoutMethod> => {
    const destination = accounts.parseAccount(input.destination);
    const check = storable(input.destinationCheck);
    const source = payoutMethodSource(input.addedBy);
    try {
      const row = await db
        .insertInto('ujira.payout_methods')
        .values({
          principal_id: CURRENT_PRINCIPAL,
          project_id: CURRENT_PROJECT,
          recipient_id: input.recipientId,
          method: 'stellar_wallet',
          destination_address: destination,
          verified_at: input.verified ? sql<Date>`now()` : null,
          added_by: source,
          destination_status: statusOfCheck(check),
          destination_checked_at: sql<Date>`now()`,
        })
        .returning(methodColumns)
        .executeTakeFirstOrThrow();
      return toPayoutMethod(row);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === METHOD_CAP_SQLSTATE) {
        throw new PayoutMethodRefusedError('METHOD_LIMIT_REACHED', { cause: error });
      }
      throw error;
    }
  },

  get: async (db: Tx, id: string): Promise<PayoutMethod | undefined> => {
    const row = await db
      .selectFrom('ujira.payout_methods')
      .select(methodColumns)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toPayoutMethod(row);
  },

  // One recipient's methods, in key order.
  list: async (db: Tx, recipientId: string, page: PageRequest): Promise<Page<PayoutMethod>> => {
    const limit = checkedLimit(page.limit);
    let query = db
      .selectFrom('ujira.payout_methods')
      .select(methodColumns)
      .where('recipient_id', '=', recipientId)
      .orderBy('id')
      .limit(limit + 1);
    if (page.after !== undefined) query = query.where('id', '>', page.after);
    return pageOf((await query.execute()).map(toPayoutMethod), limit, (method) => method.id);
  },

  // The methods of several recipients at once, oldest first, so a page of
  // recipients costs one query for its destinations rather than one per row.
  forRecipients: async (db: Tx, recipientIds: readonly string[]): Promise<PayoutMethod[]> => {
    if (recipientIds.length === 0) return [];
    if (recipientIds.length > MAX_RECIPIENTS_PER_READ) {
      throw new PageRequestError(
        `ask for at most ${String(MAX_RECIPIENTS_PER_READ)} recipients at a time`,
      );
    }
    const rows = await db
      .selectFrom('ujira.payout_methods')
      .select(methodColumns)
      .where('recipient_id', 'in', [...recipientIds])
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map(toPayoutMethod);
  },

  // What the chain says about the destination now. True when the method was
  // found. A destination that has come to need a memo cannot be stored as
  // payable, so the caller decides what to do with it before calling.
  recordCheck: async (db: Tx, id: string, check: StorableCheck): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.payout_methods')
      .set({ destination_status: statusOfCheck(check), destination_checked_at: sql<Date>`now()` })
      .where('id', '=', id)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },

  // True when this call recorded the proof. A method already verified keeps its
  // first time, so a second call changes nothing and says so.
  markVerified: async (db: Tx, id: string): Promise<boolean> => {
    const result = await db
      .updateTable('ujira.payout_methods')
      .set({ verified_at: sql<Date>`now()` })
      .where('id', '=', id)
      .where('verified_at', 'is', null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  },
};

// For the cross-tenant matrix, which requires a case for each method here.
export const recipientRepositories = { recipients, recipientPii, payoutMethods } as const;
