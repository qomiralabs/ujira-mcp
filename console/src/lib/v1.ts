// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The client for the public API under /v1. One transport carries every call,
// sign in included: same origin, so the browser sends the HttpOnly session
// cookie and the Origin itself; the open project in the Ujira-Project header;
// one error envelope. Every answer is checked against its schema before a
// screen sees it. An answer in the wrong shape becomes an error that carries
// the request id and none of the data.

import * as z from 'zod/mini';

import { ApiError, NETWORK_ERROR } from './api';
import {
  accountSponsorshipSchema,
  apiKeyEnvelope,
  apiKeyPageSchema,
  createdApiKeySchema,
  createdEmbedSessionSchema,
  createdRecipientSchema,
  embedSessionPageSchema,
  mandateEnvelope,
  mandatePageSchema,
  overviewSchema,
  payoutEnvelope,
  payoutPageSchema,
  receiptEnvelope,
  receiptPageSchema,
  receiptVerificationSchema,
  recipientEnvelope,
  recipientPageSchema,
  signingRequestEnvelope,
  submittedSchema,
  webhookDeliveryDetailSchema,
  webhookDeliveryEnvelope,
  webhookDeliveryPageSchema,
  webhookEndpointEnvelope,
  webhookEndpointPageSchema,
  webhookEndpointWithSecretSchema,
  type AccountSponsorshipView,
  type ApiKey,
  type EmbedSession,
  type Overview,
  type Page,
  type PayoutDetail,
  type ReceiptVerification,
  type SigningRequest,
  type Submitted,
  type TokenAmount,
  type V1Mandate,
  type V1Receipt,
  type V1Recipient,
  type WebhookAttempt,
  type WebhookDelivery,
  type WebhookEndpoint,
} from './v1Schemas';
import { waitWords } from './words';

export const PROJECT_HEADER = 'Ujira-Project';
export const REQUEST_ID_HEADER = 'Ujira-Request-Id';
export const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/** The one error envelope every /v1 route uses. */
export const v1ErrorSchema = z.looseObject({
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
    requestId: z.optional(z.string()),
    // Checked below rather than here, so an odd reason never hides the code.
    reason: z.optional(z.unknown()),
  }),
});

// Request ids are shown on screen, so only ones that look like an id are kept.
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function cleanRequestId(raw: string | null | undefined): string | undefined {
  return raw !== null && raw !== undefined && REQUEST_ID.test(raw) ? raw : undefined;
}

// A reason is a constant name, such as FEE_SPONSOR_PRINCIPAL_CAP, in the server's format.
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;

function cleanReason(raw: unknown): string | undefined {
  return typeof raw === 'string' && REASON.test(raw) ? raw : undefined;
}

// A 429 from a daily fee sponsor cap, by the cap that ran out. Each says the
// free fees are used up and when they come back: the caps reset at the UTC
// day's turn, which is what Retry-After counts down to.
const FEE_SPONSOR_CAPS: Readonly<Record<string, string>> = {
  FEE_SPONSOR_PRINCIPAL_CAP:
    "Your organisation's free network fees are used up until midnight UTC.",
  FEE_SPONSOR_MEMBER_CAP: "Your wallet's free network fees are used up until midnight UTC.",
  FEE_SPONSOR_GLOBAL_CAP: 'Free network fees are used up for everyone until midnight UTC.',
};

// Why UJIRA would not open an account for the wallet, by the server's reason.
const SPONSORSHIP_REASONS: Readonly<Record<string, string>> = {
  ACCOUNT_EXISTS: 'Your wallet already has a Stellar account.',
  ALREADY_SPONSORED: 'UJIRA has already opened an account for your organisation or this wallet.',
  SPONSOR_OFF: 'This server cannot open accounts. Add a little XLM to your wallet to start.',
  ACCOUNT_SPONSOR_GLOBAL_CAP:
    'UJIRA has opened all the free accounts it can today. Try again after midnight UTC.',
};

/** True when a refusal came from one of the daily caps on the network fees UJIRA covers. */
export function isFeeSponsorCap(reason: string | null | undefined): boolean {
  return reason !== null && reason !== undefined && Object.hasOwn(FEE_SPONSOR_CAPS, reason);
}

// Sentences for the /v1 codes a person can meet. Codes without one keep the
// server's own message, which is a fixed string that never quotes input.
const V1_ERRORS: Record<string, string> = {
  SESSION_INVALID: 'Your session has ended. Sign in again.',
  TOKEN_MALFORMED: 'Your session has ended. Sign in again.',
  TOKEN_INVALID: 'Your session has ended. Sign in again.',
  CHALLENGE_EXPIRED: 'The sign in message ran out of time. Sign in again.',
  FORBIDDEN: 'Your role cannot do that here.',
  STEP_UP_REQUIRED: 'Confirm with your wallet to make this change.',
  STEP_UP_FAILED: 'Your wallet did not confirm it. Try again.',
  MEMBER_EXISTS: 'That wallet is already in this organisation.',
  LAST_OWNER: 'An organisation keeps at least one owner. Make someone else owner first.',
  ORIGIN_NOT_ALLOWED: 'Open UJIRA from ujira.co to do this.',
  NOT_FOUND: 'We could not find that. Reload the page and try again.',
  PAYLOAD_TOO_LARGE: 'That request is too large to send.',
  IDEMPOTENCY_KEY_REUSED: 'That request was already sent with different details. Start it again.',
  IDEMPOTENCY_IN_PROGRESS: 'That request is still being handled. Wait a moment and refresh.',
  TASK_ID_REUSED: 'This task ID is taken on this mandate. Use a new one.',
  API_KEY_LIMIT_REACHED: 'This project has 20 active keys. Revoke one to make another.',
  PRINCIPAL_LIMIT_REACHED: 'One wallet can own only a few organisations. Use one you have.',
  PROJECT_LIMIT_REACHED: 'This organisation has all the projects it can. Use one of them.',
  TOKEN_ENVIRONMENT_MISMATCH:
    'That key is for the other network. Test keys work on testnet, live keys on mainnet.',
  RECIPIENT_LABEL_TAKEN: 'Someone on this mandate already has that name.',
  MANDATE_REFUSED: 'The mandate refused this change.',
  MANDATE_TAKEN: 'Another project already uses this mandate.',
  MANDATE_PRINCIPAL_MISMATCH: 'Your wallet does not own this mandate.',
  MANDATE_AGENT_MISMATCH: "This mandate was not set up for this project's agent.",
  RECIPIENT_MODE_UNSUPPORTED: "UJIRA only pays recipients on the mandate's list.",
  AGENT_KEY_MISSING: "This project's agent key is not ready. Try again in a minute.",
  // Signing: what the wallet sent back, and what Stellar made of it.
  SIGNING_REQUEST_USED: 'Stellar already has this one. Refresh to see it.',
  SIGNING_REQUEST_EXPIRED: 'This waited too long to be signed. Start again.',
  SIGNING_REQUEST_MISMATCH: 'What your wallet signed is not what we prepared. Start again.',
  SIGNATURE_INVALID: 'The signature does not match the wallet. Sign again.',
  CONTRACT_REFUSED: 'The mandate said no. Nothing moved.',
  TX_FAILED: 'Stellar refused it. Nothing moved.',
  // Webhooks.
  WEBHOOK_URL_REFUSED: 'Use an https address on the public internet.',
  WEBHOOK_URL_TAKEN: 'This project already sends to that address.',
  WEBHOOK_ENDPOINT_LIMIT_REACHED: 'This project has 10 endpoints. Delete one to add another.',
  WEBHOOK_ENDPOINT_DISABLED: 'Turn the endpoint on first.',
  WEBHOOK_REPLAY_IN_FLIGHT: 'This one is still being sent. Try again when it finishes.',
  WEBHOOK_REPLAY_LIMIT_REACHED: 'This delivery has been sent as often as it can be.',
  RATE_LIMITED: 'Too many tries. Wait a minute and try again.',
  CHAIN_UNAVAILABLE: 'Stellar is not answering right now. Try again in a moment.',
  DB_UNAVAILABLE: 'UJIRA is busy for a moment. Try again shortly.',
  INTERNAL: 'The UJIRA server had a problem. Try again in a moment.',
};

/** The sentence for a /v1 error code and its reason; the server's own words when we have none. */
export function v1ErrorText(
  code: string,
  serverMessage: string,
  retryAfterSeconds?: number,
  reason?: string,
): string {
  const cap =
    code === 'RATE_LIMITED' && reason !== undefined && isFeeSponsorCap(reason)
      ? FEE_SPONSOR_CAPS[reason]
      : undefined;
  if (cap !== undefined) return cap;
  const refusal =
    (code === 'ACCOUNT_SPONSORSHIP_REFUSED' || code === 'RATE_LIMITED') && reason !== undefined
      ? SPONSORSHIP_REASONS[reason]
      : undefined;
  if (refusal !== undefined) return refusal;
  if (code === 'RATE_LIMITED' && retryAfterSeconds !== undefined) {
    return `Too many tries. Try again in ${waitWords(retryAfterSeconds)}.`;
  }
  return (
    V1_ERRORS[code] ?? (serverMessage === '' ? 'That did not work. Try again.' : serverMessage)
  );
}

/** Seconds from a Retry-After header, which is either a number of seconds or a date. */
export function retryAfterSeconds(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null) return undefined;
  const raw = value.trim();
  if (/^\d{1,9}$/.test(raw)) return Number.parseInt(raw, 10);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

const UNREADABLE = 'The server sent an answer we could not read.';
const UNEXPECTED = 'The server sent an answer in a shape we did not expect.';

async function readV1Error(res: Response): Promise<ApiError> {
  const headerId = cleanRequestId(res.headers.get(REQUEST_ID_HEADER));
  const retry = res.status === 429 ? retryAfterSeconds(res.headers.get('retry-after')) : undefined;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // No JSON body: the status decides.
  }
  const parsed = v1ErrorSchema.safeParse(body);
  if (parsed.success) {
    const { code, message, requestId } = parsed.data.error;
    const reason = cleanReason(parsed.data.error.reason);
    return new ApiError(
      code,
      v1ErrorText(code, message, retry, reason),
      res.status,
      retry,
      cleanRequestId(requestId) ?? headerId,
      reason,
    );
  }
  const byStatus = (code: string) =>
    new ApiError(code, v1ErrorText(code, '', retry), res.status, retry, headerId);
  if (res.status === 401) return byStatus('SESSION_INVALID');
  if (res.status === 429) return byStatus('RATE_LIMITED');
  if (res.status >= 500) return byStatus('INTERNAL');
  return new ApiError(
    'REQUEST_FAILED',
    `The server refused the request (HTTP ${res.status}).`,
    res.status,
    undefined,
    headerId,
  );
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type Query = Readonly<Record<string, string | number | undefined>>;

export interface V1Request {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly query?: Query | undefined;
  readonly body?: unknown;
  readonly idempotencyKey?: string | undefined;
}

export interface V1Transport {
  /** Sends the request and returns the body, checked against `schema`. */
  json: <S extends z.ZodMiniType>(schema: S, request: V1Request) => Promise<z.output<S>>;
  /** Sends the request and returns a text body, such as a CSV export. */
  text: (request: V1Request, contentType: RegExp) => Promise<string>;
  /** Sends the request and ignores any body. */
  send: (request: V1Request) => Promise<void>;
  /** The project every later request names; null for none. */
  useProject: (projectId: string | null) => void;
  /** Called on every 401, from any route, so the console can send the person to sign in. */
  onSessionLost: (listener: () => void) => () => void;
}

function withQuery(path: string, query: Query | undefined): string {
  if (query === undefined) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return qs === '' ? path : `${path}?${qs}`;
}

// Amounts are bigint in the console and decimal strings on the wire.
function toJson(body: unknown): string {
  return JSON.stringify(body, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
}

export function createV1Transport(
  fetchImpl: Fetch = (i, init) => fetch(i, init),
  base = '',
): V1Transport {
  let project: string | null = null;
  const listeners = new Set<() => void>();

  async function request(r: V1Request): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (r.body !== undefined) headers['content-type'] = 'application/json';
    if (project !== null) headers[PROJECT_HEADER] = project;
    if (r.idempotencyKey !== undefined) headers[IDEMPOTENCY_HEADER] = r.idempotencyKey;
    let res: Response;
    try {
      res = await fetchImpl(`${base}${withQuery(r.path, r.query)}`, {
        method: r.method,
        headers,
        credentials: 'same-origin',
        ...(r.body === undefined ? {} : { body: toJson(r.body) }),
      });
    } catch {
      throw new ApiError('network', NETWORK_ERROR, 0);
    }
    if (res.ok) return res;
    const error = await readV1Error(res);
    if (res.status === 401) for (const listener of [...listeners]) listener();
    throw error;
  }

  return {
    json: async (schema, r) => {
      const res = await request(r);
      const requestId = cleanRequestId(res.headers.get(REQUEST_ID_HEADER));
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new ApiError('bad_response', UNREADABLE, res.status, undefined, requestId);
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new ApiError('bad_response', UNEXPECTED, res.status, undefined, requestId);
      }
      return parsed.data;
    },
    text: async (r, contentType) => {
      const res = await request(r);
      const requestId = cleanRequestId(res.headers.get(REQUEST_ID_HEADER));
      if (!contentType.test(res.headers.get('content-type') ?? '')) {
        throw new ApiError('bad_response', UNEXPECTED, res.status, undefined, requestId);
      }
      return res.text();
    },
    send: async (r) => {
      await request(r);
    },
    useProject: (projectId) => {
      project = projectId;
    },
    onSessionLost: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface PageQuery {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export interface RecipientQuery extends PageQuery {
  /** Only the recipients of this mandate. */
  readonly mandateId?: string | undefined;
}

export interface CreateRecipientInput {
  /** The mandate the recipient belongs to; the label is unique there. */
  readonly mandateId: string;
  readonly label: string;
  /** A Stellar account. Without one, the recipient adds a wallet through an invite link. */
  readonly address?: string | undefined;
  /** Stored sealed and shown only on the recipient's own page. */
  readonly email?: string | undefined;
}

export interface CreateEmbedSessionInput {
  readonly recipientId: string;
  /** How long the invite link works. */
  readonly expiresInSeconds: number;
}

export interface PayoutQuery extends PageQuery {
  readonly status?: string | undefined;
  readonly mandateId?: string | undefined;
  readonly recipientId?: string | undefined;
  readonly createdFrom?: string | undefined;
  readonly createdTo?: string | undefined;
}

export interface MandateLimitsInput {
  readonly totalBudget: TokenAmount;
  readonly perPaymentCap: TokenAmount;
  readonly perRecipientDailyCap: TokenAmount;
  readonly approvalThreshold: TokenAmount;
  readonly payoutTtlSeconds: number;
  readonly expiresAt: string;
}

/** A new mandate. The server names the project's agent key and the UJIRA executor. */
export interface PrepareMandateInput {
  /** What the principal calls it; typed back to confirm a revoke. */
  readonly name?: string | undefined;
  readonly approvers: readonly string[];
  readonly approvalsRequired: number;
  readonly limits: MandateLimitsInput;
  /**
   * Left out by the console. The server takes an empty list and refuses any
   * other: a recipient belongs to one mandate, so each is added once it exists.
   */
  readonly recipients?: readonly string[] | undefined;
  /** The server's default, and the only mode it takes, is allowlist. */
  readonly recipientMode?: 'allowlist' | 'attested' | 'both' | undefined;
}

/** What can be done to a mandate that exists; each becomes a request for the wallet to sign. */
export type MandateActionInput =
  | { readonly kind: 'fund'; readonly amount: bigint }
  | { readonly kind: 'allow_recipients'; readonly recipientIds: readonly string[] }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'revoke' }
  | { readonly kind: 'approve'; readonly payoutId: string }
  | { readonly kind: 'reject'; readonly payoutId: string }
  | { readonly kind: 'withdraw'; readonly amount: bigint };

export interface CreatePayoutInput {
  readonly mandateId: string;
  readonly recipientId: string;
  readonly amount: TokenAmount;
  readonly taskId: string;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
}

export interface CreateApiKeyInput {
  readonly name: string;
  readonly scopes: readonly string[];
  /** Whole days, 1 to 730. The server takes 365 when it is left out. */
  readonly expiresInDays?: number | undefined;
}

export interface CreateWebhookInput {
  readonly url: string;
  readonly eventTypes: readonly string[];
}

/** The /v1 routes the console calls with a session. Sign in itself is in auth.ts. */
export interface V1Api {
  mandates: (q?: PageQuery) => Promise<Page<V1Mandate>>;
  mandate: (id: string) => Promise<V1Mandate>;
  prepareMandate: (input: PrepareMandateInput) => Promise<SigningRequest>;
  importMandate: (contractId: string) => Promise<V1Mandate>;
  mandateAction: (id: string, action: MandateActionInput) => Promise<SigningRequest>;
  /** Sends what the wallet signed; the server fee bumps, relays and records it. */
  submitSigned: (signingRequestId: string, xdr: string) => Promise<Submitted>;
  recipients: (q?: RecipientQuery) => Promise<Page<V1Recipient>>;
  /** Checks a wallet that could not receive on the chain again. */
  recipient: (id: string) => Promise<V1Recipient>;
  createRecipient: (
    input: CreateRecipientInput,
  ) => Promise<{ recipient: V1Recipient; signingRequest: SigningRequest | null }>;
  /** The invite links made for one recipient, newest first. Never their tokens. */
  embedSessions: (q: PageQuery & { readonly recipientId: string }) => Promise<Page<EmbedSession>>;
  /** The token comes back once; the server keeps only its hash. */
  createEmbedSession: (
    input: CreateEmbedSessionInput,
  ) => Promise<{ session: EmbedSession; token: string }>;
  revokeEmbedSession: (id: string) => Promise<void>;
  /** The key makes a retry safe: the same key and body return the same payout. */
  createPayout: (input: CreatePayoutInput, idempotencyKey: string) => Promise<PayoutDetail>;
  payouts: (q?: PayoutQuery) => Promise<Page<PayoutDetail>>;
  payout: (id: string) => Promise<PayoutDetail>;
  approvals: (q?: PageQuery) => Promise<Page<PayoutDetail>>;
  receipts: (q?: PayoutQuery) => Promise<Page<V1Receipt>>;
  receipt: (id: string) => Promise<V1Receipt>;
  receiptsCsv: (q?: PayoutQuery) => Promise<string>;
  verifyReceipt: (id: string) => Promise<ReceiptVerification>;
  apiKeys: (q?: PageQuery) => Promise<Page<ApiKey>>;
  /** The secret comes back once and is never shown again. */
  createApiKey: (input: CreateApiKeyInput) => Promise<{ apiKey: ApiKey; secret: string }>;
  /** The key as the server holds it now, revoked. Revoking twice returns it as it is. */
  revokeApiKey: (id: string) => Promise<ApiKey>;
  webhookEndpoints: (q?: PageQuery) => Promise<Page<WebhookEndpoint>>;
  /** The signing secret comes back once and is never shown again. */
  createWebhookEndpoint: (
    input: CreateWebhookInput,
  ) => Promise<{ endpoint: WebhookEndpoint; secret: string }>;
  updateWebhookEndpoint: (
    id: string,
    change: { status?: 'enabled' | 'disabled'; eventTypes?: readonly string[] },
  ) => Promise<WebhookEndpoint>;
  /** The new secret comes back once; the old one keeps signing for a day. */
  rotateWebhookSecret: (id: string) => Promise<{ endpoint: WebhookEndpoint; secret: string }>;
  deleteWebhookEndpoint: (id: string) => Promise<void>;
  webhookDeliveries: (
    endpointId: string,
    q?: PageQuery & { readonly status?: string | undefined },
  ) => Promise<Page<WebhookDelivery>>;
  webhookDelivery: (
    endpointId: string,
    id: string,
  ) => Promise<{ delivery: WebhookDelivery; attempts: readonly WebhookAttempt[] }>;
  /** Sends it again under the same event id, so the receiver can tell it is a repeat. */
  replayWebhookDelivery: (endpointId: string, id: string) => Promise<WebhookDelivery>;
  sendWebhookTest: (endpointId: string) => Promise<WebhookDelivery>;
  overview: (q?: { from?: string | undefined; to?: string | undefined }) => Promise<Overview>;
  /** Whether the signed in wallet has a Stellar account, and whether UJIRA can open one. */
  accountSponsorship: () => Promise<AccountSponsorshipView>;
  /** The opening of the wallet's account, reserves paid by UJIRA, for the wallet to sign. */
  prepareAccountOpening: () => Promise<SigningRequest>;
  submitAccountOpening: (signingRequestId: string, xdr: string) => Promise<Submitted>;
}

/**
 * A retry key for one signed envelope. An opening prepared again keeps its id,
 * so the key also carries the end of the envelope, its signature, with the
 * characters a header key cannot hold swapped out.
 */
export function openingKey(signingRequestId: string, xdr: string): string {
  const tail = xdr.slice(-64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return `open:${signingRequestId}:${tail}`;
}

const enc = encodeURIComponent;

function pageQuery(q: PageQuery | undefined): Query {
  return { cursor: q?.cursor, limit: q?.limit };
}

function payoutQuery(q: PayoutQuery | undefined): Query {
  return {
    ...pageQuery(q),
    status: q?.status,
    mandateId: q?.mandateId,
    recipientId: q?.recipientId,
    createdFrom: q?.createdFrom,
    createdTo: q?.createdTo,
  };
}

export function createHttpV1Api(transport: V1Transport): V1Api {
  const t = transport;
  return {
    mandates: (q) =>
      t.json(mandatePageSchema, { method: 'GET', path: '/v1/mandates', query: pageQuery(q) }),
    mandate: async (id) =>
      (await t.json(mandateEnvelope, { method: 'GET', path: `/v1/mandates/${enc(id)}` })).mandate,
    prepareMandate: async (input) =>
      (
        await t.json(signingRequestEnvelope, {
          method: 'POST',
          path: '/v1/mandates/prepare',
          body: input,
        })
      ).signingRequest,
    importMandate: async (contractId) =>
      (
        await t.json(mandateEnvelope, {
          method: 'POST',
          path: '/v1/mandates/import',
          body: { contractId },
        })
      ).mandate,
    mandateAction: async (id, action) =>
      (
        await t.json(signingRequestEnvelope, {
          method: 'POST',
          path: `/v1/mandates/${enc(id)}/actions`,
          body: action,
        })
      ).signingRequest,
    accountSponsorship: () =>
      t.json(accountSponsorshipSchema, { method: 'GET', path: '/v1/account-sponsorship' }),
    prepareAccountOpening: async () =>
      (
        await t.json(signingRequestEnvelope, {
          method: 'POST',
          path: '/v1/account-sponsorship/prepare',
          body: {},
        })
      ).signingRequest,
    submitAccountOpening: (signingRequestId, xdr) =>
      t.json(submittedSchema, {
        method: 'POST',
        path: '/v1/account-sponsorship/submit',
        body: { signingRequestId, xdr },
        idempotencyKey: openingKey(signingRequestId, xdr),
      }),
    submitSigned: (signingRequestId, xdr) =>
      t.json(submittedSchema, {
        method: 'POST',
        path: '/v1/signing/submit',
        body: { signingRequestId, xdr },
        // One request is submitted once, so its id makes a safe retry key.
        idempotencyKey: `submit:${signingRequestId}`,
      }),
    recipients: (q) =>
      t.json(recipientPageSchema, {
        method: 'GET',
        path: '/v1/recipients',
        query: { ...pageQuery(q), mandateId: q?.mandateId },
      }),
    recipient: async (id) =>
      (await t.json(recipientEnvelope, { method: 'GET', path: `/v1/recipients/${enc(id)}` }))
        .recipient,
    createRecipient: (input) =>
      t.json(createdRecipientSchema, { method: 'POST', path: '/v1/recipients', body: input }),
    embedSessions: (q) =>
      t.json(embedSessionPageSchema, {
        method: 'GET',
        path: '/v1/embed/sessions',
        query: { ...pageQuery(q), recipientId: q.recipientId },
      }),
    createEmbedSession: (input) =>
      t.json(createdEmbedSessionSchema, {
        method: 'POST',
        path: '/v1/embed/sessions',
        body: input,
      }),
    revokeEmbedSession: (id) => t.send({ method: 'DELETE', path: `/v1/embed/sessions/${enc(id)}` }),
    createPayout: async (input, idempotencyKey) =>
      (
        await t.json(payoutEnvelope, {
          method: 'POST',
          path: '/v1/payouts',
          body: input,
          idempotencyKey,
        })
      ).payout,
    payouts: (q) =>
      t.json(payoutPageSchema, { method: 'GET', path: '/v1/payouts', query: payoutQuery(q) }),
    payout: async (id) =>
      (await t.json(payoutEnvelope, { method: 'GET', path: `/v1/payouts/${enc(id)}` })).payout,
    approvals: (q) =>
      t.json(payoutPageSchema, { method: 'GET', path: '/v1/approvals', query: pageQuery(q) }),
    receipts: (q) =>
      t.json(receiptPageSchema, { method: 'GET', path: '/v1/receipts', query: payoutQuery(q) }),
    receipt: async (id) =>
      (await t.json(receiptEnvelope, { method: 'GET', path: `/v1/receipts/${enc(id)}` })).receipt,
    receiptsCsv: (q) =>
      t.text(
        { method: 'GET', path: '/v1/receipts/export.csv', query: payoutQuery(q) },
        /^text\/csv\b/,
      ),
    verifyReceipt: (id) =>
      t.json(receiptVerificationSchema, {
        method: 'GET',
        path: `/v1/receipts/${enc(id)}/verify`,
      }),
    apiKeys: (q) =>
      t.json(apiKeyPageSchema, { method: 'GET', path: '/v1/api-keys', query: pageQuery(q) }),
    createApiKey: (input) =>
      t.json(createdApiKeySchema, { method: 'POST', path: '/v1/api-keys', body: input }),
    revokeApiKey: async (id) =>
      (await t.json(apiKeyEnvelope, { method: 'DELETE', path: `/v1/api-keys/${enc(id)}` })).apiKey,
    webhookEndpoints: (q) =>
      t.json(webhookEndpointPageSchema, {
        method: 'GET',
        path: '/v1/webhook-endpoints',
        query: pageQuery(q),
      }),
    createWebhookEndpoint: (input) =>
      t.json(webhookEndpointWithSecretSchema, {
        method: 'POST',
        path: '/v1/webhook-endpoints',
        body: input,
      }),
    updateWebhookEndpoint: async (id, change) =>
      (
        await t.json(webhookEndpointEnvelope, {
          method: 'PATCH',
          path: `/v1/webhook-endpoints/${enc(id)}`,
          body: change,
        })
      ).endpoint,
    rotateWebhookSecret: (id) =>
      t.json(webhookEndpointWithSecretSchema, {
        method: 'POST',
        path: `/v1/webhook-endpoints/${enc(id)}/rotate-secret`,
      }),
    deleteWebhookEndpoint: async (id) => {
      await t.json(z.looseObject({ deleted: z.literal(true) }), {
        method: 'DELETE',
        path: `/v1/webhook-endpoints/${enc(id)}`,
      });
    },
    webhookDeliveries: (endpointId, q) =>
      t.json(webhookDeliveryPageSchema, {
        method: 'GET',
        path: `/v1/webhook-endpoints/${enc(endpointId)}/deliveries`,
        query: { ...pageQuery(q), status: q?.status },
      }),
    webhookDelivery: (endpointId, id) =>
      t.json(webhookDeliveryDetailSchema, {
        method: 'GET',
        path: `/v1/webhook-endpoints/${enc(endpointId)}/deliveries/${enc(id)}`,
      }),
    replayWebhookDelivery: async (endpointId, id) =>
      (
        await t.json(webhookDeliveryEnvelope, {
          method: 'POST',
          path: `/v1/webhook-endpoints/${enc(endpointId)}/deliveries/${enc(id)}/replay`,
        })
      ).delivery,
    sendWebhookTest: async (endpointId) =>
      (
        await t.json(webhookDeliveryEnvelope, {
          method: 'POST',
          path: `/v1/webhook-endpoints/${enc(endpointId)}/test`,
        })
      ).delivery,
    overview: (q) =>
      t.json(overviewSchema, {
        method: 'GET',
        path: '/v1/stats/overview',
        query: { from: q?.from, to: q?.to },
      }),
  };
}
