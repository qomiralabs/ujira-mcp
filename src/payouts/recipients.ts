// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The people a mandate pays. Adding one with a wallet asks the chain two
// things first: can that wallet take the mandate's asset, and what exactly
// must the principal sign to put it on the mandate's allowlist. Both answers
// arrive before anything is written, so an outage leaves no half made
// recipient behind, and the recipient, its email, its destination and the
// signing request land in one transaction or not at all.
//
// A wallet that cannot receive yet is still saved, with the reason, because
// its owner can fix it. It reads as not payable until the chain says it can
// receive, and the payout path asks the chain again before it requests money.

import { randomBytes } from 'node:crypto';

import {
  callOptions,
  ChainError,
  PREPARE_TIMEOUT_MS,
  type ChainAdapter,
  type SigningRequest,
} from '../chain/adapter.js';
import {
  constraintViolation,
  isTrustedMethod,
  mandates,
  payoutMethodOf,
  payoutMethods,
  recipientIdentities,
  recipientPii,
  recipients,
  signingRequests,
  type Database,
  type DestinationStatus,
  type Mandate,
  type NewSigningRequest,
  type PayoutMethod,
  type ProjectContext,
  type Recipient,
  type RecipientIdentity,
  type StorableCheck,
  type StoredSigningRequest,
} from '../db/index.js';
import type { Sealer } from '../keys/sealer.js';

export type RecipientErrorCode =
  | 'MANDATE_NOT_FOUND'
  | 'RECIPIENT_NOT_FOUND'
  | 'LABEL_TAKEN'
  | 'ADDRESS_INVALID'
  | 'DESTINATION_NEEDS_MEMO'
  | 'MANDATE_REFUSED'
  | 'CHAIN_UNAVAILABLE';

export class RecipientError extends Error {
  override readonly name = 'RecipientError';
  // The mandate spec's name for a refusal, such as MANDATE_REVOKED.
  readonly specError: string | undefined;

  constructor(
    readonly code: RecipientErrorCode,
    message: string,
    options: { specError?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.specError = options.specError;
  }
}

// What a caller can be told about paying a recipient, most urgent first.
// unverified: the only wallets on file were saved through an invite and not
// yet proven, so none can be paid.
export type RecipientPayStatus =
  | 'active'
  | 'suspended'
  | 'needs_wallet'
  | 'unverified'
  | 'no_account'
  | 'no_trustline'
  | 'unchecked';

export interface RecipientView {
  readonly recipient: Recipient;
  // The wallet a payout goes to, the oldest one proven or added by the owner.
  // Without one, the oldest wallet saved, which is still waiting for its proof.
  readonly method: PayoutMethod | null;
  // What Self said about the person, when a verification was ever started.
  readonly identity?: RecipientIdentity | undefined;
}

export interface RecipientDetail extends RecipientView {
  readonly email: string | null;
}

export interface CreatedRecipient {
  readonly view: RecipientDetail;
  // Null when there is no wallet to allow yet.
  readonly signingRequest: StoredSigningRequest | null;
}

export interface NewRecipientInput {
  readonly mandateId: string;
  readonly label: string;
  readonly address?: string | undefined;
  readonly email?: string | undefined;
}

export interface RecipientListQuery {
  readonly mandateId?: string | undefined;
  readonly after?: string | undefined;
  readonly limit: number;
}

export interface RecipientPage {
  readonly items: readonly RecipientView[];
  readonly next: string | null;
}

export interface RecipientService {
  create(
    context: ProjectContext,
    input: NewRecipientInput,
    correlationId: string,
  ): Promise<CreatedRecipient>;
  get(context: ProjectContext, id: string, correlationId: string): Promise<RecipientDetail>;
  list(context: ProjectContext, query: RecipientListQuery): Promise<RecipientPage>;
}

export interface RecipientServiceOptions {
  readonly db: Database;
  readonly chain: ChainAdapter;
  readonly sealer: Sealer;
  // The asset a mandate pays, in the form the adapter's destination check
  // takes it, such as CODE:ISSUER on Stellar. Config, so no chain detail is
  // written down here.
  readonly destinationAsset: (mandate: Mandate) => string;
  // Bounds each chain read and destination check; the adapter's default when
  // absent. Not the allowlist prepare, which may send first and always gets
  // PREPARE_TIMEOUT_MS.
  readonly chainTimeoutMs?: number;
  readonly log?: (line: string) => void;
}

// Bound into every sealed email, so a ciphertext copied to another recipient,
// project or principal does not open there.
export function emailAssociatedData(context: ProjectContext, recipientId: string): string {
  return `ujira/recipient-email/v1:${context.principalId}:${context.projectId}:${recipientId}`;
}

export function payStatus(view: RecipientView): RecipientPayStatus {
  if (view.recipient.status === 'suspended') return 'suspended';
  if (view.method === null) return 'needs_wallet';
  if (!isTrustedMethod(view.method)) return 'unverified';
  return payStatusOf(view.method.destinationStatus);
}

function payStatusOf(status: DestinationStatus): RecipientPayStatus {
  return status === 'receivable' ? 'active' : status;
}

export function isPayable(view: RecipientView): boolean {
  return payStatus(view) === 'active';
}

// Enough of an address for a person to recognise it, as wallets show them.
export function maskAddress(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 4)}...${address.slice(-4)}`;
}

// Chain failures as this service's own errors. Anything else is a bug in how
// the request was built and is left to surface as one.
function fromChain(error: unknown): unknown {
  if (!(error instanceof ChainError)) return error;
  switch (error.code) {
    case 'TIMEOUT':
    case 'UNAVAILABLE':
      return new RecipientError('CHAIN_UNAVAILABLE', 'the chain did not answer in time', {
        cause: error,
      });
    case 'INVALID_ADDRESS':
      return new RecipientError('ADDRESS_INVALID', 'the address is not an account address', {
        cause: error,
      });
    case 'CONTRACT_REFUSED':
      return new RecipientError('MANDATE_REFUSED', 'the mandate refused the change', {
        ...(error.specError === undefined ? {} : { specError: error.specError }),
        cause: error,
      });
    default:
      return error;
  }
}

async function onChain<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw fromChain(error);
  }
}

// Null for a destination that needs a memo, which is never stored.
function storableCheck(
  check: Awaited<ReturnType<ChainAdapter['checkDestination']>>,
): StorableCheck | null {
  if (check.receivable) return check;
  if (check.reason === 'NEEDS_MEMO') return null;
  return { receivable: false, reason: check.reason };
}

// Methods arrive oldest first, as forRecipients reads them.
function shownMethod(methods: readonly PayoutMethod[]): PayoutMethod | undefined {
  return payoutMethodOf(methods) ?? methods[0];
}

// The same choice for a page of recipients at once: the oldest trusted
// method, or the oldest of all while none is trusted.
function shownByRecipient(methods: readonly PayoutMethod[]): Map<string, PayoutMethod> {
  const shown = new Map<string, PayoutMethod>();
  for (const method of methods) {
    const current = shown.get(method.recipientId);
    if (current === undefined || (!isTrustedMethod(current) && isTrustedMethod(method))) {
      shown.set(method.recipientId, method);
    }
  }
  return shown;
}

function storedRequest(mandateId: string, request: SigningRequest): NewSigningRequest {
  return {
    mandateId,
    action: request.action,
    network: request.network,
    signer: request.signer,
    envelope: request.xdr,
    summary: request.summary,
    expiresAt: new Date(request.expiresAt),
  };
}

// The hash index guards sealed labels; the plain one, rows from before labels
// were sealed that the backfill has not reached yet.
const LABEL_CONSTRAINTS: ReadonlySet<string> = new Set([
  'recipients_label_hash_per_mandate',
  'recipients_label_per_mandate',
]);

export function createRecipientService(o: RecipientServiceOptions): RecipientService {
  const log = o.log ?? (() => undefined);
  const call = (correlationId: string) => callOptions(correlationId, o.chainTimeoutMs);

  function parseAddress(raw: string): string {
    try {
      return o.chain.parseAccount(raw);
    } catch (error) {
      throw fromChain(error);
    }
  }

  // A destination still waiting on its owner is asked about again whenever
  // someone looks at it, so a fixed wallet becomes payable without anyone
  // re-entering it. The stored answer stands when the chain does not reply.
  async function refreshed(
    context: ProjectContext,
    mandate: Mandate,
    method: PayoutMethod,
    correlationId: string,
  ): Promise<PayoutMethod> {
    if (method.destinationStatus === 'receivable') return method;
    let check: Awaited<ReturnType<ChainAdapter['checkDestination']>>;
    try {
      check = await o.chain.checkDestination(
        method.destination,
        o.destinationAsset(mandate),
        call(correlationId),
      );
    } catch (error) {
      if (!(error instanceof ChainError)) throw error;
      log(
        `event=recipient_destination_recheck_failed correlationId=${correlationId} code=${error.code}`,
      );
      return method;
    }
    const storable = storableCheck(check);
    if (storable === null) {
      // Never stored as payable; the payout path refuses it on its own check.
      log(`event=recipient_destination_needs_memo correlationId=${correlationId}`);
      return method;
    }
    return o.db.tenant(context).transaction(async (tx) => {
      await payoutMethods.recordCheck(tx, method.id, storable);
      const again = await payoutMethods.forRecipients(tx, [method.recipientId]);
      return again.find((m) => m.id === method.id) ?? method;
    });
  }

  return {
    async create(context, input, correlationId) {
      const destination = input.address === undefined ? null : parseAddress(input.address);
      // Read first and refuse early, so a request that cannot succeed costs
      // no chain call. The label is checked again by the unique index below.
      const mandate = await o.db.tenant(context).transaction(async (tx) => {
        const found = await mandates.get(tx, input.mandateId);
        if (found === undefined) {
          throw new RecipientError('MANDATE_NOT_FOUND', 'no such mandate in this project');
        }
        if ((await recipients.findByLabel(tx, found.id, input.label)) !== undefined) {
          throw new RecipientError('LABEL_TAKEN', 'a recipient on this mandate has that label');
        }
        return found;
      });
      if (mandate.network !== o.chain.network) {
        throw new RecipientError('MANDATE_REFUSED', 'the mandate is on a network not served here');
      }
      // Who the person is to the chain. Random, so it says nothing about them
      // and stays the same whichever wallet they are paid at later.
      const recipientRef = randomBytes(32).toString('hex');
      let check: StorableCheck | null = null;
      let request: SigningRequest | null = null;
      if (destination !== null) {
        const answer = await onChain(() =>
          o.chain.checkDestination(destination, o.destinationAsset(mandate), call(correlationId)),
        );
        check = storableCheck(answer);
        if (check === null) {
          throw new RecipientError(
            'DESTINATION_NEEDS_MEMO',
            'the destination asks for a memo, which a wallet payout does not send',
          );
        }
        request = await onChain(() =>
          o.chain.prepareMandateAction(
            mandate.contractAddress,
            { kind: 'allow_recipients', entries: [{ recipientRef, destination }] },
            callOptions(correlationId, PREPARE_TIMEOUT_MS),
          ),
        );
      }
      try {
        return await o.db.tenant(context).transaction(async (tx) => {
          const recipient = await recipients.create(tx, {
            mandateId: mandate.id,
            label: input.label,
            recipientRef,
          });
          if (input.email !== undefined) {
            await recipientPii.setEmail(
              tx,
              recipient.id,
              o.sealer.seal(
                Buffer.from(input.email, 'utf8'),
                emailAssociatedData(context, recipient.id),
              ),
            );
          }
          const method =
            destination === null || check === null
              ? null
              : await payoutMethods.addWallet(
                  tx,
                  {
                    recipientId: recipient.id,
                    destination,
                    destinationCheck: check,
                    verified: false,
                    // Entered by a caller of the project's own API, and allowed
                    // on the mandate only once the owner signs the request below.
                    addedBy: 'owner',
                  },
                  o.chain,
                );
          const signingRequest =
            request === null
              ? null
              : await signingRequests.create(tx, storedRequest(mandate.id, request), o.chain);
          return { view: { recipient, method, email: input.email ?? null }, signingRequest };
        });
      } catch (error) {
        const violation = constraintViolation(error);
        if (
          violation?.kind === 'unique' &&
          violation.constraint !== undefined &&
          LABEL_CONSTRAINTS.has(violation.constraint)
        ) {
          throw new RecipientError('LABEL_TAKEN', 'a recipient on this mandate has that label', {
            cause: error,
          });
        }
        throw error;
      }
    },

    async get(context, id, correlationId) {
      const found = await o.db.tenant(context).transaction(async (tx) => {
        const recipient = await recipients.get(tx, id);
        if (recipient === undefined) return undefined;
        const method = shownMethod(await payoutMethods.forRecipients(tx, [recipient.id]));
        return {
          recipient,
          method: method ?? null,
          identity: await recipientIdentities.forRecipient(tx, recipient.id, 'self'),
          sealed: await recipientPii.email(tx, recipient.id),
          // Only needed to ask the chain about a wallet that cannot receive yet.
          mandate:
            method === undefined || method.destinationStatus === 'receivable'
              ? undefined
              : await mandates.get(tx, recipient.mandateId),
        };
      });
      if (found === undefined) {
        throw new RecipientError('RECIPIENT_NOT_FOUND', 'no such recipient in this project');
      }
      const email =
        found.sealed === undefined
          ? null
          : o.sealer.open(found.sealed, emailAssociatedData(context, id)).toString('utf8');
      const method =
        found.method === null || found.mandate === undefined
          ? found.method
          : await refreshed(context, found.mandate, found.method, correlationId);
      return { recipient: found.recipient, method, identity: found.identity, email };
    },

    async list(context, query) {
      const page = {
        limit: query.limit,
        ...(query.after === undefined ? {} : { after: query.after }),
      };
      return o.db.tenant(context).transaction(async (tx) => {
        const found =
          query.mandateId === undefined
            ? await recipients.listInProject(tx, page)
            : await recipients.list(tx, query.mandateId, page);
        const ids = found.items.map((recipient) => recipient.id);
        const shown = shownByRecipient(await payoutMethods.forRecipients(tx, ids));
        const identities = new Map(
          (await recipientIdentities.forRecipients(tx, ids)).map((row) => [row.recipientId, row]),
        );
        return {
          items: found.items.map((recipient) => ({
            recipient,
            method: shown.get(recipient.id) ?? null,
            identity: identities.get(recipient.id),
          })),
          next: found.next,
        };
      });
    },
  };
}
