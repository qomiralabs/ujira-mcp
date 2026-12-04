// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The tables the migrations create, as kysely reads them. Written by hand
// and kept beside the migrations: a migration that adds or changes a table
// changes its entry here in the same pull request, and the schema test
// compares the two so they cannot drift.
//
// pg returns smallint and integer as numbers and numeric and bigint as
// strings, and its type parsers are never changed, so an amount column is a
// string here and becomes a bigint only through the money mapper. bytea
// comes back as a Buffer and timestamptz as a Date.
//
// Generated marks a column the database fills when an insert leaves it out.

import type { ColumnType, Generated } from 'kysely';

// bigint reads back as text and may be written from any integer form.
type Int8 = ColumnType<string, bigint | number | string, bigint | number | string>;
type NullableInt8 = ColumnType<
  string | null,
  bigint | number | string | null,
  bigint | number | string | null
>;
// pg parses jsonb on the way out. On the way in it is sent as JSON text, so a
// value is always serialised once, by the caller, and never guessed at.
type Jsonb = ColumnType<unknown, string, string>;
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null, Date | string | null>;
// Filled by the database only: an identity, or the writing transaction's id.
type DatabaseOnly<T> = ColumnType<T, never, never>;

export interface ChainsTable {
  readonly code: string;
}

export interface CurrenciesTable {
  readonly code: string;
  readonly minor_units: number;
}

export interface CurrencyScalesTable {
  readonly currency: string;
  readonly scale: number;
}

export interface SettlementTokensTable {
  readonly asset: string;
  readonly chain: string;
  readonly token_scale: number;
  readonly display_scale: number;
}

export interface StatusTransitionsTable {
  readonly machine: string;
  readonly from_status: string;
  readonly to_status: string;
}

export interface PrincipalsTable {
  readonly id: Generated<string>;
  readonly name: string;
  readonly reporting_time_zone: Generated<string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface ProjectsTable {
  readonly principal_id: string;
  readonly id: Generated<string>;
  readonly name: string;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

// The person behind a wallet. No service role reads it; it is here so the
// schema test sees every table.
export interface MembersTable {
  readonly id: Generated<string>;
  readonly wallet_address: string;
  readonly created_at: Generated<Date>;
}

export interface PrincipalMembersTable {
  readonly principal_id: string;
  readonly member_id: string;
  readonly wallet_address: string;
  readonly role: string;
  readonly status: Generated<string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface ApiTokensTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly name: string | null;
  readonly prefix: string;
  readonly secret_sha256: Buffer;
  readonly scopes: string[];
  readonly expires_at: Date;
  readonly revoked_at: Date | null;
  readonly rotated_from_id: string | null;
  readonly last_used_at: Date | null;
  readonly created_at: Generated<Date>;
}

// Reached only through functions, as are the two tables after it.
export interface RateLimitBucketsTable {
  readonly bucket_key: string;
  readonly tokens: string;
  readonly refilled_at: Date;
}

export interface AuthChallengesTable {
  readonly id: Generated<string>;
  readonly wallet_address: string;
  readonly message: string;
  readonly expires_at: Date;
  readonly consumed_at: Date | null;
  readonly created_at: Generated<Date>;
}

export interface SessionsTable {
  readonly id: Generated<string>;
  readonly token_sha256: Buffer;
  readonly member_id: string;
  readonly idle_expires_at: Date;
  readonly absolute_expires_at: Date;
  readonly revoked_at: Date | null;
  readonly revoked_reason: string | null;
  readonly created_at: Generated<Date>;
  readonly stepped_up_at: Date | null;
}

export interface MemberProjectsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly member_id: string;
  readonly granted_by: string | null;
  readonly created_at: Generated<Date>;
}

export interface MemberInvitationsTable {
  readonly principal_id: string;
  readonly id: Generated<string>;
  readonly project_id: string;
  readonly wallet_address: string;
  readonly role: string;
  readonly project_ids: ColumnType<string[], string[] | undefined, string[]>;
  readonly token_sha256: Buffer;
  readonly invited_by: string;
  readonly expires_at: Timestamp;
  readonly accepted_at: NullableTimestamp;
  readonly accepted_member_id: string | null;
  readonly revoked_at: NullableTimestamp;
  readonly created_at: DefaultTimestamp;
}

export interface AuditMetadataKeysTable {
  readonly key: string;
}

export interface AuditHeadsTable {
  readonly principal_id: string;
  readonly last_seq: Int8;
  readonly last_hash: Buffer;
}

export interface AuditLogTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  // The chain trigger overwrites seq, prev_hash, row_hash and occurred_at.
  readonly seq: Int8;
  readonly action: string;
  readonly actor_kind: string;
  readonly actor_id: string | null;
  readonly metadata: ColumnType<unknown, string | undefined, string>;
  readonly occurred_at: DefaultTimestamp;
  readonly prev_hash: Buffer;
  readonly row_hash: Buffer;
}

export interface IdempotencyKeysTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly idempotency_key: string;
  readonly request_sha256: Buffer;
  readonly lease_id: string | null;
  readonly lease_expires_at: NullableTimestamp;
  readonly request_id: string | null;
  readonly response_status: NullableInt8;
  readonly response_body: string | null;
  readonly created_at: DefaultTimestamp;
  readonly expires_at: Timestamp;
}

export interface OutboxEventsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly seq: DatabaseOnly<string>;
  readonly tx_id: DatabaseOnly<string>;
  readonly event_type: string;
  readonly payload: Jsonb;
  readonly created_at: DefaultTimestamp;
}

export interface WebhookEndpointsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly url: string;
  readonly secret_ref: string;
  // Null only on a row an older release wrote; every write here sets both.
  readonly secret_ciphertext: ColumnType<Buffer | null, Buffer, Buffer>;
  readonly secret_nonce: ColumnType<Buffer | null, Buffer, Buffer>;
  // Written only by the endpoint's update trigger, when a rotation replaces the secret.
  readonly previous_secret_ref: DatabaseOnly<string | null>;
  readonly previous_secret_ciphertext: DatabaseOnly<Buffer | null>;
  readonly previous_secret_nonce: DatabaseOnly<Buffer | null>;
  readonly previous_secret_expires_at: DatabaseOnly<Date | null>;
  readonly event_types: string[];
  readonly status: Generated<string>;
  readonly deleted_at: ColumnType<Date | null, undefined, Date | string>;
  readonly created_at: DefaultTimestamp;
  readonly updated_at: DefaultTimestamp;
}

export interface WebhookDeliveriesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly endpoint_id: string;
  readonly event_id: string;
  readonly event_created_at: Timestamp;
  readonly attempt: Int8;
  readonly status: string;
  readonly response_status: NullableInt8;
  readonly error_code: string | null;
  readonly duration_ms: NullableInt8;
  readonly created_at: DefaultTimestamp;
}

export interface WebhookDispatchesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly endpoint_id: string;
  readonly event_id: string;
  readonly event_created_at: Timestamp;
  readonly status: Generated<string>;
  readonly attempts: ColumnType<string, undefined, bigint | number | string>;
  readonly last_response_status: ColumnType<string | null, undefined, number | null>;
  readonly last_error_code: ColumnType<string | null, undefined, string | null>;
  readonly last_attempt_at: ColumnType<Date | null, undefined, Date | string>;
  readonly created_at: DefaultTimestamp;
  readonly updated_at: DefaultTimestamp;
}

export interface AgentKeysTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly network: string;
  readonly public_key: string;
  readonly secret_ciphertext: Buffer;
  readonly secret_nonce: Buffer;
  readonly status: Generated<string>;
  readonly funding_status: Generated<string>;
  readonly funding_attempts: Generated<number>;
  readonly funding_error: string | null;
  readonly funded_at: Date | null;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface MandatesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly name: string;
  readonly chain: string;
  readonly network: string;
  readonly contract_address: string;
  readonly asset: string;
  readonly scale: number;
  readonly agent_key_id: string | null;
  readonly agent_address: string;
  readonly principal_wallet: string;
  readonly created_tx_hash: Buffer | null;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface RecipientsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly mandate_id: string;
  // Null once sealed; set only on a row from before labels were sealed.
  readonly label: string | null;
  readonly label_ciphertext: Buffer | null;
  readonly label_nonce: Buffer | null;
  readonly label_hash: Buffer | null;
  readonly label_key_version: NullableInt8;
  readonly recipient_ref: Buffer;
  readonly status: Generated<string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
  // Set once, by the erasure, which the database then stamps with its own time.
  readonly erased_at: ColumnType<Date | null, never, Date | string>;
}

// One row per erased recipient, stamped by the database and never changed.
export interface RecipientErasuresTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly recipient_id: string;
  readonly requested_by: string;
  readonly actor_kind: string;
  readonly actor_id: string | null;
  readonly erased_at: DatabaseOnly<Date>;
}

export interface RecipientPiiTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly recipient_id: string;
  readonly email_ciphertext: Buffer;
  readonly email_nonce: Buffer;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface PayoutMethodsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly recipient_id: string;
  readonly method: string;
  readonly destination_address: string;
  readonly verified_at: NullableTimestamp;
  readonly created_at: Generated<Date>;
  readonly destination_status: Generated<string>;
  readonly destination_checked_at: NullableTimestamp;
  readonly added_by: Generated<string>;
}

export interface SigningRequestsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly mandate_id: string | null;
  readonly action: string;
  readonly network: string;
  readonly signer: string;
  readonly envelope: string;
  readonly summary: string;
  readonly expires_at: Timestamp;
  readonly mandate_name: string | null;
  readonly agent_key_id: string | null;
  readonly submitted_tx_hash: Buffer | null;
  readonly submitted_at: NullableTimestamp;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface EmbedSessionsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly recipient_id: string;
  readonly token_sha256: Buffer;
  readonly expires_at: Timestamp;
  readonly revoked_at: NullableTimestamp;
  readonly created_at: Generated<Date>;
}

export interface EmbedSettingsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly allowed_origins: Generated<string[]>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface WalletChallengesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly payout_method_id: string;
  readonly message: string;
  readonly expires_at: Timestamp;
  readonly consumed_at: NullableTimestamp;
  readonly proof_sha256: Buffer | null;
  readonly proven_at: NullableTimestamp;
  readonly accepted_at: NullableTimestamp;
  readonly created_at: Generated<Date>;
}

export interface RecipientIdentitiesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly recipient_id: string;
  readonly provider: string;
  readonly status: Generated<string>;
  readonly assurance: Generated<string>;
  readonly expires_at: NullableTimestamp;
  readonly provider_ref: string | null;
  readonly provider_status: string | null;
  readonly flow_ref: string | null;
  readonly nullifier_hmac: Buffer | null;
  readonly pending_session_id: string | null;
  readonly pending_session_url: string | null;
  readonly pending_session_expires_at: NullableTimestamp;
  readonly failure_reason: string | null;
  readonly raw_sha256: Buffer | null;
  readonly last_checked_at: NullableTimestamp;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface IdentityProviderEventsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly identity_id: string;
  readonly provider: string;
  readonly provider_account: string;
  readonly event_key: string;
  readonly raw_sha256: Buffer;
  readonly received_at: Generated<Date>;
}

// A date reads back as a Date at local midnight, so the repository casts the
// day to text in its queries and never reads this column raw.
type Day = ColumnType<Date, string, string>;

export interface FeeSponsorDaysTable {
  readonly principal_id: string;
  readonly day: Day;
  readonly used_stroops: Generated<string>;
}

export interface FeeSponsorshipsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly inner_tx_hash: Buffer;
  readonly day: Day;
  readonly max_fee_stroops: Int8;
  readonly charged_stroops: NullableInt8;
  readonly status: Generated<string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
  // Null on rows from before the member cap, which count against no member.
  readonly member_id: string | null;
}

// Sealed: reached only through the fee sponsor cap functions.
export interface FeeSponsorMemberDaysTable {
  readonly member_id: string;
  readonly day: Day;
  readonly used_stroops: Generated<string>;
}

export interface FeeSponsorGlobalDaysTable {
  readonly day: Day;
  readonly used_stroops: Generated<string>;
}

// ujira.amount is numeric, so it reads back as text.
type Amount = ColumnType<string, string, string>;
type DefaultAmount = ColumnType<string, string | undefined, string>;
type DefaultJsonb = ColumnType<unknown, string | undefined, string>;

export interface PayoutsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly idempotency_key: string;
  readonly request_hash: Buffer;
  readonly mandate_id: string;
  readonly recipient_id: string;
  readonly task_id: string;
  readonly onchain_payout_id: Buffer;
  readonly network: string;
  readonly chain: string;
  readonly amount: Amount;
  readonly fee_amount: DefaultAmount;
  readonly asset: string;
  readonly scale: number;
  readonly metadata: DefaultJsonb;
  readonly status: Generated<string>;
  readonly blocked_by: string | null;
  readonly request_tx_hash: Buffer | null;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
  readonly settled_at: NullableTimestamp;
}

export interface PayoutLegsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly payout_id: string;
  readonly recipient_id: string;
  readonly leg_index: number;
  readonly payout_method_id: string;
  readonly method: string;
  readonly destination_address: string;
  readonly network: string;
  readonly chain: string;
  readonly asset: string;
  readonly scale: number;
  readonly amount: Amount;
  readonly fee_amount: DefaultAmount;
  // Stamped by the database from the payout and the index.
  readonly leg_key: Generated<Buffer>;
  readonly chain_tx_hash: Buffer | null;
  readonly status: Generated<string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

// Everything but the payout and the chain reference is copied from the payout
// by the database when the row is written.
export interface ReceiptsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly payout_id: string;
  readonly status: Generated<string>;
  readonly blocked_by: Generated<string | null>;
  readonly network: Generated<string>;
  readonly chain: Generated<string>;
  readonly amount: Generated<string>;
  readonly fee_amount: Generated<string>;
  readonly asset: Generated<string>;
  readonly scale: Generated<number>;
  readonly chain_receipt_ref: string | null;
  readonly request_tx_hash: Generated<Buffer | null>;
  readonly settled_at: Generated<Date | null>;
  readonly created_at: Generated<Date>;
}

// Written by the worker in the transaction that issues the receipt; only the
// batch columns move after that, once.
export interface ReceiptSealsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly receipt_id: string;
  readonly document_sha256: Buffer;
  readonly document_format: string;
  readonly signer: string | null;
  readonly signature: Buffer | null;
  readonly batch_id: string | null;
  readonly leaf_index: NullableInt8;
  readonly proof: string | null;
  readonly created_at: Generated<Date>;
}

export interface ReceiptSealBatchesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly root: Buffer;
  readonly leaf_count: Int8;
  readonly signer: string;
  readonly signature: Buffer;
  readonly network: string | null;
  readonly published_tx: Buffer | null;
  readonly published_at: NullableTimestamp;
  readonly publish_attempts: ColumnType<
    string,
    bigint | number | string | undefined,
    bigint | number | string
  >;
  readonly created_at: Generated<Date>;
}

export interface PayoutBatchesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly idempotency_key: string;
  readonly request_hash: Buffer;
  readonly mandate_id: string;
  readonly network: string;
  readonly chain: string;
  readonly asset: string;
  readonly scale: number;
  readonly item_count: Int8;
  readonly total_amount: Amount;
  readonly created_at: Generated<Date>;
}

export interface PayoutBatchItemsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly batch_id: string;
  readonly item_index: Int8;
  readonly payout_id: string;
  readonly created_at: Generated<Date>;
}

// The app asks for one; the worker opens it and moves everything after that.
export interface ForwardingAccountsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly network: string;
  readonly chain: string;
  readonly mandate_id: string;
  readonly owner_wallet: string;
  readonly address: Generated<string | null>;
  readonly status: Generated<string>;
  readonly open_tx_hash: Generated<Buffer | null>;
  readonly open_attempts: ColumnType<
    string,
    bigint | number | string | undefined,
    bigint | number | string
  >;
  readonly faults: Generated<string | null>;
  readonly payments_cursor: Generated<string | null>;
  readonly activated_at: Generated<Date | null>;
  readonly checked_at: DefaultTimestamp;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

// Written by the worker as payments are read; the forward columns move after.
export interface ForwardingDepositsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly account_id: string;
  readonly network: string;
  readonly chain: string;
  readonly payment_id: string;
  readonly tx_hash: Buffer;
  readonly sender: string;
  readonly asset: string;
  readonly amount: Amount;
  readonly scale: number;
  readonly memo_type: string | null;
  readonly memo: string | null;
  readonly status: string;
  readonly hold_reason: string | null;
  readonly forward_envelope: Generated<string | null>;
  readonly forward_expires_at: Generated<Date | null>;
  readonly forward_tx_hash: Generated<Buffer | null>;
  readonly submitted_at: Generated<Date | null>;
  readonly forwarded_at: Generated<Date | null>;
  readonly received_at: Timestamp;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

// The old console's registry and receipt log, for UJIRA_STORE=postgres.
export interface ConsoleTenantsTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly tenant_key: string;
  readonly created_at: Generated<Date>;
}

export interface ConsoleMandatesTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly mandate_id: string;
  readonly kind: string;
  readonly seq: DatabaseOnly<string>;
  readonly recipients: ColumnType<unknown, string | undefined, string>;
  readonly created_at: Generated<Date>;
  readonly updated_at: Generated<Date>;
}

export interface ReceiptLogTable {
  readonly principal_id: string;
  readonly project_id: string;
  readonly id: Generated<string>;
  readonly mandate_id: string;
  readonly task_id: string;
  readonly seq: DatabaseOnly<string>;
  readonly principal_wallet: string;
  readonly agent: string;
  readonly network: string;
  readonly recipient: string;
  readonly destination: string;
  readonly amount: string;
  readonly asset: string;
  readonly rail: string;
  readonly outcome: string;
  readonly reason: string | null;
  readonly blocked_by: string | null;
  readonly contract_error: NullableInt8;
  readonly payout_id: Buffer | null;
  readonly tx_hash: Buffer | null;
  readonly request_tx_hash: Buffer | null;
  readonly sdp_disbursement_id: string | null;
  readonly sdp_payment_id: string | null;
  readonly sdp_tx_hash: Buffer | null;
  readonly settles_as: string | null;
  readonly created_at: Timestamp;
  readonly updated_at: Timestamp;
}

export interface FaucetClaimsTable {
  readonly address: string;
  readonly tx_hash: Buffer;
  readonly claimed_at: Timestamp;
}

export interface TestWalletsTable {
  readonly address: string;
  readonly secret_ciphertext: Buffer;
  readonly secret_nonce: Buffer;
  readonly created_at: Timestamp;
}

// Operational records of the service, not of any tenant.
export interface SecurityEventsTable {
  readonly id: DatabaseOnly<string>;
  readonly kind: string;
  readonly email_hmac: Buffer | null;
  readonly token_prefix: string | null;
  readonly ip_hmac: Buffer | null;
  readonly occurred_at: DefaultTimestamp;
}

export interface ChannelAccountsTable {
  readonly id: Generated<string>;
  readonly network: string;
  readonly public_key: string;
  readonly secret_ciphertext: Buffer;
  readonly secret_nonce: Buffer;
  readonly status: Generated<string>;
  readonly balance_stroops: NullableInt8;
  readonly balance_checked_at: NullableTimestamp;
  readonly created_at: DefaultTimestamp;
  readonly updated_at: DefaultTimestamp;
}

export interface Schema {
  'ujira.chains': ChainsTable;
  'ujira.currencies': CurrenciesTable;
  'ujira.currency_scales': CurrencyScalesTable;
  'ujira.settlement_tokens': SettlementTokensTable;
  'ujira.status_transitions': StatusTransitionsTable;
  'ujira.principals': PrincipalsTable;
  'ujira.projects': ProjectsTable;
  'ujira.members': MembersTable;
  'ujira.principal_members': PrincipalMembersTable;
  'ujira.api_tokens': ApiTokensTable;
  'ujira.rate_limit_buckets': RateLimitBucketsTable;
  'ujira.auth_challenges': AuthChallengesTable;
  'ujira.sessions': SessionsTable;
  'ujira.member_projects': MemberProjectsTable;
  'ujira.member_invitations': MemberInvitationsTable;
  'ujira.audit_metadata_keys': AuditMetadataKeysTable;
  'ujira.audit_heads': AuditHeadsTable;
  'ujira.audit_log': AuditLogTable;
  'ujira.idempotency_keys': IdempotencyKeysTable;
  'ujira.outbox_events': OutboxEventsTable;
  'ujira.webhook_endpoints': WebhookEndpointsTable;
  'ujira.webhook_deliveries': WebhookDeliveriesTable;
  'ujira.webhook_dispatches': WebhookDispatchesTable;
  'ujira.agent_keys': AgentKeysTable;
  'ujira.mandates': MandatesTable;
  'ujira.recipients': RecipientsTable;
  'ujira.recipient_erasures': RecipientErasuresTable;
  'ujira.recipient_pii': RecipientPiiTable;
  'ujira.payout_methods': PayoutMethodsTable;
  'ujira.fee_sponsor_days': FeeSponsorDaysTable;
  'ujira.fee_sponsorships': FeeSponsorshipsTable;
  'ujira.fee_sponsor_member_days': FeeSponsorMemberDaysTable;
  'ujira.fee_sponsor_global_days': FeeSponsorGlobalDaysTable;
  'ujira.signing_requests': SigningRequestsTable;
  'ujira.embed_sessions': EmbedSessionsTable;
  'ujira.embed_settings': EmbedSettingsTable;
  'ujira.wallet_challenges': WalletChallengesTable;
  'ujira.recipient_identities': RecipientIdentitiesTable;
  'ujira.identity_provider_events': IdentityProviderEventsTable;
  'ujira.payouts': PayoutsTable;
  'ujira.payout_legs': PayoutLegsTable;
  'ujira.receipts': ReceiptsTable;
  'ujira.receipt_seals': ReceiptSealsTable;
  'ujira.receipt_seal_batches': ReceiptSealBatchesTable;
  'ujira.payout_batches': PayoutBatchesTable;
  'ujira.payout_batch_items': PayoutBatchItemsTable;
  'ujira.forwarding_accounts': ForwardingAccountsTable;
  'ujira.forwarding_deposits': ForwardingDepositsTable;
  'ujira.console_tenants': ConsoleTenantsTable;
  'ujira.console_mandates': ConsoleMandatesTable;
  'ujira.receipt_log': ReceiptLogTable;
  'demo.faucet_claims': FaucetClaimsTable;
  'demo.test_wallets': TestWalletsTable;
  'ops.security_events': SecurityEventsTable;
  'ops.channel_accounts': ChannelAccountsTable;
}

// Every column above, by table, for the schema test. Checked against the
// interfaces in both directions, as the environment keys are in config.ts.
export const SCHEMA_COLUMNS = {
  'ujira.chains': { code: true },
  'ujira.currencies': { code: true, minor_units: true },
  'ujira.currency_scales': { currency: true, scale: true },
  'ujira.settlement_tokens': { asset: true, chain: true, token_scale: true, display_scale: true },
  'ujira.status_transitions': { machine: true, from_status: true, to_status: true },
  'ujira.principals': {
    id: true,
    name: true,
    reporting_time_zone: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.projects': {
    principal_id: true,
    id: true,
    name: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.members': { id: true, wallet_address: true, created_at: true },
  'ujira.principal_members': {
    principal_id: true,
    member_id: true,
    wallet_address: true,
    role: true,
    status: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.api_tokens': {
    principal_id: true,
    project_id: true,
    id: true,
    name: true,
    prefix: true,
    secret_sha256: true,
    scopes: true,
    expires_at: true,
    revoked_at: true,
    rotated_from_id: true,
    last_used_at: true,
    created_at: true,
  },
  'ujira.rate_limit_buckets': { bucket_key: true, tokens: true, refilled_at: true },
  'ujira.auth_challenges': {
    id: true,
    wallet_address: true,
    message: true,
    expires_at: true,
    consumed_at: true,
    created_at: true,
  },
  'ujira.sessions': {
    id: true,
    token_sha256: true,
    member_id: true,
    idle_expires_at: true,
    absolute_expires_at: true,
    revoked_at: true,
    revoked_reason: true,
    created_at: true,
    stepped_up_at: true,
  },
  'ujira.member_projects': {
    principal_id: true,
    project_id: true,
    member_id: true,
    granted_by: true,
    created_at: true,
  },
  'ujira.member_invitations': {
    principal_id: true,
    id: true,
    project_id: true,
    wallet_address: true,
    role: true,
    project_ids: true,
    token_sha256: true,
    invited_by: true,
    expires_at: true,
    accepted_at: true,
    accepted_member_id: true,
    revoked_at: true,
    created_at: true,
  },
  'ujira.audit_metadata_keys': { key: true },
  'ujira.audit_heads': { principal_id: true, last_seq: true, last_hash: true },
  'ujira.audit_log': {
    principal_id: true,
    project_id: true,
    id: true,
    seq: true,
    action: true,
    actor_kind: true,
    actor_id: true,
    metadata: true,
    occurred_at: true,
    prev_hash: true,
    row_hash: true,
  },
  'ujira.idempotency_keys': {
    principal_id: true,
    project_id: true,
    id: true,
    idempotency_key: true,
    request_sha256: true,
    lease_id: true,
    lease_expires_at: true,
    request_id: true,
    response_status: true,
    response_body: true,
    created_at: true,
    expires_at: true,
  },
  'ujira.outbox_events': {
    principal_id: true,
    project_id: true,
    id: true,
    seq: true,
    tx_id: true,
    event_type: true,
    payload: true,
    created_at: true,
  },
  'ujira.webhook_endpoints': {
    principal_id: true,
    project_id: true,
    id: true,
    url: true,
    secret_ref: true,
    secret_ciphertext: true,
    secret_nonce: true,
    previous_secret_ref: true,
    previous_secret_ciphertext: true,
    previous_secret_nonce: true,
    previous_secret_expires_at: true,
    event_types: true,
    status: true,
    deleted_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.webhook_deliveries': {
    principal_id: true,
    project_id: true,
    id: true,
    endpoint_id: true,
    event_id: true,
    event_created_at: true,
    attempt: true,
    status: true,
    response_status: true,
    error_code: true,
    duration_ms: true,
    created_at: true,
  },
  'ujira.webhook_dispatches': {
    principal_id: true,
    project_id: true,
    id: true,
    endpoint_id: true,
    event_id: true,
    event_created_at: true,
    status: true,
    attempts: true,
    last_response_status: true,
    last_error_code: true,
    last_attempt_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.agent_keys': {
    principal_id: true,
    project_id: true,
    id: true,
    network: true,
    public_key: true,
    secret_ciphertext: true,
    secret_nonce: true,
    status: true,
    funding_status: true,
    funding_attempts: true,
    funding_error: true,
    funded_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.mandates': {
    principal_id: true,
    project_id: true,
    id: true,
    name: true,
    chain: true,
    network: true,
    contract_address: true,
    asset: true,
    scale: true,
    agent_key_id: true,
    agent_address: true,
    principal_wallet: true,
    created_tx_hash: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.recipients': {
    principal_id: true,
    project_id: true,
    id: true,
    mandate_id: true,
    label: true,
    label_ciphertext: true,
    label_nonce: true,
    label_hash: true,
    label_key_version: true,
    recipient_ref: true,
    status: true,
    created_at: true,
    updated_at: true,
    erased_at: true,
  },
  'ujira.recipient_erasures': {
    principal_id: true,
    project_id: true,
    id: true,
    recipient_id: true,
    requested_by: true,
    actor_kind: true,
    actor_id: true,
    erased_at: true,
  },
  'ujira.recipient_pii': {
    principal_id: true,
    project_id: true,
    recipient_id: true,
    email_ciphertext: true,
    email_nonce: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.payout_methods': {
    principal_id: true,
    project_id: true,
    id: true,
    recipient_id: true,
    method: true,
    destination_address: true,
    verified_at: true,
    created_at: true,
    destination_status: true,
    destination_checked_at: true,
    added_by: true,
  },
  'ujira.signing_requests': {
    principal_id: true,
    project_id: true,
    id: true,
    mandate_id: true,
    action: true,
    network: true,
    signer: true,
    envelope: true,
    summary: true,
    expires_at: true,
    mandate_name: true,
    agent_key_id: true,
    submitted_tx_hash: true,
    submitted_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.embed_sessions': {
    principal_id: true,
    project_id: true,
    id: true,
    recipient_id: true,
    token_sha256: true,
    expires_at: true,
    revoked_at: true,
    created_at: true,
  },
  'ujira.embed_settings': {
    principal_id: true,
    project_id: true,
    allowed_origins: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.wallet_challenges': {
    principal_id: true,
    project_id: true,
    id: true,
    payout_method_id: true,
    message: true,
    expires_at: true,
    consumed_at: true,
    proof_sha256: true,
    proven_at: true,
    accepted_at: true,
    created_at: true,
  },
  'ujira.recipient_identities': {
    principal_id: true,
    project_id: true,
    id: true,
    recipient_id: true,
    provider: true,
    status: true,
    assurance: true,
    expires_at: true,
    provider_ref: true,
    provider_status: true,
    flow_ref: true,
    nullifier_hmac: true,
    pending_session_id: true,
    pending_session_url: true,
    pending_session_expires_at: true,
    failure_reason: true,
    raw_sha256: true,
    last_checked_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.identity_provider_events': {
    principal_id: true,
    project_id: true,
    id: true,
    identity_id: true,
    provider: true,
    provider_account: true,
    event_key: true,
    raw_sha256: true,
    received_at: true,
  },
  'ujira.fee_sponsor_days': { principal_id: true, day: true, used_stroops: true },
  'ujira.fee_sponsorships': {
    principal_id: true,
    project_id: true,
    id: true,
    inner_tx_hash: true,
    day: true,
    max_fee_stroops: true,
    charged_stroops: true,
    status: true,
    created_at: true,
    updated_at: true,
    member_id: true,
  },
  'ujira.fee_sponsor_member_days': { member_id: true, day: true, used_stroops: true },
  'ujira.fee_sponsor_global_days': { day: true, used_stroops: true },
  'ujira.payouts': {
    principal_id: true,
    project_id: true,
    id: true,
    idempotency_key: true,
    request_hash: true,
    mandate_id: true,
    recipient_id: true,
    task_id: true,
    onchain_payout_id: true,
    network: true,
    chain: true,
    amount: true,
    fee_amount: true,
    asset: true,
    scale: true,
    metadata: true,
    status: true,
    blocked_by: true,
    request_tx_hash: true,
    created_at: true,
    updated_at: true,
    settled_at: true,
  },
  'ujira.payout_legs': {
    principal_id: true,
    project_id: true,
    id: true,
    payout_id: true,
    recipient_id: true,
    leg_index: true,
    payout_method_id: true,
    method: true,
    destination_address: true,
    network: true,
    chain: true,
    asset: true,
    scale: true,
    amount: true,
    fee_amount: true,
    leg_key: true,
    chain_tx_hash: true,
    status: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.receipts': {
    principal_id: true,
    project_id: true,
    id: true,
    payout_id: true,
    status: true,
    blocked_by: true,
    network: true,
    chain: true,
    amount: true,
    fee_amount: true,
    asset: true,
    scale: true,
    chain_receipt_ref: true,
    request_tx_hash: true,
    settled_at: true,
    created_at: true,
  },
  'ujira.receipt_seals': {
    principal_id: true,
    project_id: true,
    receipt_id: true,
    document_sha256: true,
    document_format: true,
    signer: true,
    signature: true,
    batch_id: true,
    leaf_index: true,
    proof: true,
    created_at: true,
  },
  'ujira.receipt_seal_batches': {
    principal_id: true,
    project_id: true,
    id: true,
    root: true,
    leaf_count: true,
    signer: true,
    signature: true,
    network: true,
    published_tx: true,
    published_at: true,
    publish_attempts: true,
    created_at: true,
  },
  'ujira.payout_batches': {
    principal_id: true,
    project_id: true,
    id: true,
    idempotency_key: true,
    request_hash: true,
    mandate_id: true,
    network: true,
    chain: true,
    asset: true,
    scale: true,
    item_count: true,
    total_amount: true,
    created_at: true,
  },
  'ujira.payout_batch_items': {
    principal_id: true,
    project_id: true,
    id: true,
    batch_id: true,
    item_index: true,
    payout_id: true,
    created_at: true,
  },
  'ujira.forwarding_accounts': {
    principal_id: true,
    project_id: true,
    id: true,
    network: true,
    chain: true,
    mandate_id: true,
    owner_wallet: true,
    address: true,
    status: true,
    open_tx_hash: true,
    open_attempts: true,
    faults: true,
    payments_cursor: true,
    activated_at: true,
    checked_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.forwarding_deposits': {
    principal_id: true,
    project_id: true,
    id: true,
    account_id: true,
    network: true,
    chain: true,
    payment_id: true,
    tx_hash: true,
    sender: true,
    asset: true,
    amount: true,
    scale: true,
    memo_type: true,
    memo: true,
    status: true,
    hold_reason: true,
    forward_envelope: true,
    forward_expires_at: true,
    forward_tx_hash: true,
    submitted_at: true,
    forwarded_at: true,
    received_at: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.console_tenants': {
    principal_id: true,
    project_id: true,
    tenant_key: true,
    created_at: true,
  },
  'ujira.console_mandates': {
    principal_id: true,
    project_id: true,
    mandate_id: true,
    kind: true,
    seq: true,
    recipients: true,
    created_at: true,
    updated_at: true,
  },
  'ujira.receipt_log': {
    principal_id: true,
    project_id: true,
    id: true,
    mandate_id: true,
    task_id: true,
    seq: true,
    principal_wallet: true,
    agent: true,
    network: true,
    recipient: true,
    destination: true,
    amount: true,
    asset: true,
    rail: true,
    outcome: true,
    reason: true,
    blocked_by: true,
    contract_error: true,
    payout_id: true,
    tx_hash: true,
    request_tx_hash: true,
    sdp_disbursement_id: true,
    sdp_payment_id: true,
    sdp_tx_hash: true,
    settles_as: true,
    created_at: true,
    updated_at: true,
  },
  'demo.faucet_claims': { address: true, tx_hash: true, claimed_at: true },
  'demo.test_wallets': {
    address: true,
    secret_ciphertext: true,
    secret_nonce: true,
    created_at: true,
  },
  'ops.security_events': {
    id: true,
    kind: true,
    email_hmac: true,
    token_prefix: true,
    ip_hmac: true,
    occurred_at: true,
  },
  'ops.channel_accounts': {
    id: true,
    network: true,
    public_key: true,
    secret_ciphertext: true,
    secret_nonce: true,
    status: true,
    balance_stroops: true,
    balance_checked_at: true,
    created_at: true,
    updated_at: true,
  },
} as const satisfies { readonly [T in keyof Schema]: Record<keyof Schema[T], true> };
