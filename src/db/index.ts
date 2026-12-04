// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The public entry of the database module. Everything that reaches a
// database goes through here: the driver and the query builder are imports
// of src/db alone, enforced by a lint fence, so no caller can open a
// connection without a tenant context.
//
// What is deliberately not exported: the pg pool, the kysely instance and
// the schema types. A caller that needs a query needs a repository method:
// it opens a transaction with db.tenant(), db.principal() or db.unscoped()
// and hands the transaction to the method.

export {
  createDatabase,
  type Database,
  type DatabaseHooks,
  type DatabaseKeys,
  type DatabaseRole,
  type ProjectContext,
  type TenantSession,
} from './database.js';
export {
  checkConnectionBudget,
  CONNECTION_BUDGET,
  databaseServerBackends,
  loadDatabaseConfig,
  loadQueueInstallConfig,
  loadServiceDatabaseConfig,
  MIGRATION_STEP_SHARE,
  onLoopback,
  POOL_DEFAULTS,
  serverBackends,
  type ConnectionShare,
  type DatabaseConfig,
  type DatabaseEnvironment,
  type FullDatabaseConfig,
  type QueueInstallConfig,
  type RoleConnection,
  type TlsMode,
} from './config.js';
export {
  ABORT_AFTER_MS,
  installJobQueue,
  jobRunnerPoolSize,
  QUEUE_SCHEMA,
  startJobRunner,
  type CronJob,
  type JobHandler,
  type JobRunner,
  type JobRunnerOptions,
  type QueuedJob,
} from './queue.js';
export {
  jobs,
  MAX_JOB_ATTEMPTS,
  MAX_JOB_DELAY_SECONDS,
  MAX_RECONCILE_PAGE,
  PAYOUT_JOB_TASKS,
  payoutJobQueue,
  reconcileTargets,
  type PayoutJobTask,
  type ReconcileCursor,
  type ReconcileTarget,
} from './repositories/jobs.js';
export { ConnectionUrl } from './connection-url.js';
// Exported so a deployment can check which roots it is pinning
// without importing the driver.
export { PINNED_ROOT_FINGERPRINTS, PINNED_TLS } from './tls.js';
export {
  MIGRATIONS_DIR,
  MIGRATIONS_TABLE,
  runMigrations,
  runMigrationsByFile,
  type LockMode,
  type MigrationDirection,
  type MigrationRun,
} from './migrate.js';
export {
  migrateBeforeStart,
  MIGRATION_LOGIN_KEYS,
  MigrationStartError,
  START_LOCK_WAIT_MS,
  type StartMigration,
} from './migrate-start.js';
export { TENANT_SETTINGS, type TenantContext, type TenantScope } from './tenant.js';
export {
  constraintViolation,
  DatabaseConfigError,
  SessionStateError,
  TenantContextError,
  type ConstraintKind,
  type ConstraintViolation,
} from './errors.js';
export { DatabaseUnavailableError } from './unavailable.js';
export {
  DEV_SEED_ACCOUNTS,
  DEV_SEED_CONTRACTS,
  DEV_SEED_PLAN,
  SeedConflictError,
  seedDevelopment,
  seedMarkerPrefix,
  type SeedPayoutStatus,
  type SeedReport,
} from './seed.js';
export {
  RESET_ALLOW_HOST_KEY,
  ResetRefusedError,
  databaseHostKind,
  databaseTargets,
  resetTarget,
  runDevelopmentReset,
  type DatabaseHostKind,
  type DatabaseTarget,
  type ResetTarget,
} from './reset.js';
export {
  MAX_PAGE_SIZE,
  PageRequestError,
  type Page,
  type PageRequest,
} from './repositories/page.js';
export {
  apiTokens,
  members,
  principals,
  projects,
  type ApiToken,
  type Member,
  type MemberRole,
  type MemberStatus,
  type NewApiToken,
  type Principal,
  type Project,
} from './repositories/tenancy.js';
export {
  invitationAcceptance,
  memberAccess,
  memberInvitations,
  MEMBERSHIP_LIST_LIMIT,
  type InvitationAcceptance,
  type InvitationOutcome,
  type MemberInvitation,
  type MemberProjectGrant,
  type NewMemberInvitation,
} from './repositories/memberships.js';
export {
  entryPoints,
  type CreatedPrincipal,
  type NewPrincipal,
  type TokenRecord,
} from './repositories/entry-points.js';
export {
  authChallenges,
  authRetention,
  sessions,
  type CreatedChallenge,
  type CreatedSession,
  type NewChallenge,
  type NewSession,
  type ProjectAccess,
  type ResolvedSession,
  type SessionPrincipal,
  type SessionProject,
} from './repositories/sessions.js';
export { accountLocks, LockWaitTimeoutError } from './repositories/account-locks.js';
export {
  rateLimitRetention,
  rateLimits,
  type RateLimitBucket,
  type RateLimitTaken,
} from './repositories/rate-limits.js';
export {
  idempotencyKeys,
  idempotencyRetention,
  type FinishedRequest,
  type NewReservation,
  type Reservation,
} from './repositories/idempotency.js';
export {
  audit,
  AUDIT_ACTIONS,
  AuditScopeError,
  type AuditAction,
  type AuditActor,
  type AuditChainBreak,
  type AuditEntry,
  type AuditMetadata,
  type AuditVerification,
  type NewAuditEntry,
} from './repositories/audit.js';
export {
  MAX_DISPATCH_ATTEMPTS,
  MAX_DISPATCH_TARGET_PAGE,
  outbox,
  WEBHOOK_DELIVER_MAX_ATTEMPTS,
  WEBHOOK_DELIVER_TASK,
  WEBHOOK_DISPATCH_STATUSES,
  webhookDeliveries,
  webhookDispatches,
  webhookDispatchTargets,
  webhookEndpoints,
  type NewOutboxEvent,
  type NewWebhookDelivery,
  type NewWebhookEndpoint,
  type OutboxEvent,
  type ReplayResult,
  type SealedWebhookSecret,
  type WebhookAttemptOutcome,
  type WebhookDelivery,
  type WebhookDeliveryStatus,
  type WebhookDeliveryTarget,
  type WebhookDispatch,
  type WebhookDispatchStatus,
  type WebhookDispatchTarget,
  type WebhookEndpoint,
  type WebhookEndpointStatus,
  type WebhookSigningSecrets,
} from './repositories/outbox.js';
export { RepositoryInputError, type AccountParser } from './repositories/values.js';
export {
  agentKeys,
  type AgentKey,
  type AgentKeyFunding,
  type AgentKeyFundingStatus,
  type AgentKeyStatus,
  type FundingAttempt,
  type NewAgentKey,
  type SealedAgentSecret,
} from './repositories/agent-keys.js';
export {
  mandates,
  type Mandate,
  type MandateAgent,
  type NewMandate,
} from './repositories/mandates.js';
export {
  isTrustedMethod,
  MAX_PAYOUT_METHODS_PER_RECIPIENT,
  payoutMethodOf,
  payoutMethods,
  PayoutMethodRefusedError,
  recipientPii,
  recipients,
  type DestinationCheck,
  type DestinationStatus,
  type NewRecipient,
  type NewWalletMethod,
  type PayoutMethod,
  type PayoutMethodKind,
  type PayoutMethodRefusal,
  type PayoutMethodSource,
  type Recipient,
  type RecipientStatus,
  type SealedEmail,
  type StorableCheck,
} from './repositories/recipients.js';
export {
  isStorableLabel,
  RecipientLabelKeysMissingError,
  type LabelHash,
  type LabelOwner,
  type LabelScope,
  type RecipientLabelProtector,
  type SealedLabel,
} from './repositories/recipient-labels.js';
export {
  LABEL_BACKFILL_MAX_BATCH,
  LabelBackfillError,
  runLabelBackfill,
  verifyLabels,
  type LabelBackfillOptions,
  type LabelBackfillReport,
  type LabelVerifyReport,
} from './label-backfill.js';
export {
  erasedLabel,
  erasureLedger,
  MAX_LEDGER_PAGE,
  recipientErasures,
  type ErasureCounts,
  type ErasureOutcome,
  type ErasureRequest,
  type ErasureRequester,
  type LedgerCursor,
  type LedgerEntry,
  type RecipientErasure,
} from './repositories/erasure.js';
export {
  feeSponsorships,
  type FeeCap,
  type NewSponsoredFee,
  type SettledFee,
  type SponsoredFeeReservation,
} from './repositories/fee-sponsorships.js';
export {
  SIGNING_ACTIONS,
  signingRequestRetention,
  signingRequests,
  type NewSigningRequest,
  type SigningAction,
  type StoredSigningRequest,
} from './repositories/signing-requests.js';
export {
  PayoutConflictError,
  payoutLegs,
  payouts,
  type CreatedPayout,
  type LegTransition,
  type NewPayout,
  type NewPayoutLeg,
  type Payout,
  type PayoutConflict,
  type PayoutFilter,
  type PayoutLeg,
  type PayoutMetadata,
  type PayoutTransition,
} from './repositories/payouts.js';
export {
  payoutJob,
  unwiredJobQueue,
  type PayoutJob,
  type PayoutJobPayload,
  type PayoutJobQueue,
  type PayoutTask,
} from './repositories/payout-jobs.js';
export {
  payoutViews,
  type PayoutView,
  type PayoutViewFilter,
} from './repositories/payout-views.js';
export {
  MAX_BATCH_ITEMS,
  batchItemKey,
  payoutBatches,
  type CreatedPayoutBatch,
  type NewBatchItem,
  type NewPayoutBatch,
  type PayoutBatch,
  type PayoutBatchView,
} from './repositories/payout-batches.js';
export {
  receipts,
  type IssuedReceipt,
  type Receipt,
  type ReceiptDetail,
  type ReceiptFilter,
  type ReceiptLegDetail,
} from './repositories/receipts.js';
export {
  forwardingAccounts,
  forwardingDeposits,
  forwardingTargets,
  MAX_DEPOSIT_PAGE,
  MAX_FORWARDING_TARGETS,
  type ForwardingAccount,
  type ForwardingAccountStatus,
  type ForwardingDeposit,
  type ForwardingDepositStatus,
  type ForwardingTarget,
  type HoldReason,
  type MemoType,
  type NewForwardingDeposit,
} from './repositories/forwarding.js';
export {
  MAX_BATCH_PAGE,
  MAX_PUBLISH_ATTEMPTS,
  MAX_SEAL_BATCH,
  MAX_SEAL_TARGETS,
  receiptSeals,
  receiptSealTargets,
  type NewReceiptSeal,
  type NewSealBatch,
  type PublishOutcome,
  type ReceiptSeal,
  type SealBatch,
  type SealedReceipt,
  type SealPlacement,
  type SealPublication,
  type SealTarget,
} from './repositories/receipt-seals.js';
export {
  consoleMandates,
  consoleTenants,
  faucetClaims,
  receiptLog,
  type ConsoleMandateKind,
  type ConsoleMandateRef,
  type ConsoleRegistryRow,
  type ConsoleTenantKey,
  type FaucetClaimRow,
  type ReceiptLogEntry,
  type ReceiptLogFilter,
  type ReceiptOutcome,
  type UpsertResult,
} from './repositories/console-store.js';
export {
  channelAccounts,
  type ChannelAccount,
  type ChannelStatus,
  type NewChannelAccount,
  type SealedChannelAccount,
} from './repositories/channel-accounts.js';
export {
  testWallets,
  type SealedTestWallet,
  type TestWalletAddress,
} from './repositories/test-wallets.js';
export {
  payoutStats,
  type NetworkAmount,
  type PayoutPeriodStats,
  type StatsPeriod,
} from './repositories/payout-stats.js';
export {
  EMBED_SESSION_MAX_SECONDS,
  EMBED_SESSION_MIN_SECONDS,
  embedRetention,
  embedSessions,
  embedSettings,
  embedTokens,
  MAX_EMBED_ORIGINS,
  type EmbedSession,
  type EmbedSessionFilter,
  type NewEmbedSession,
  type ResolvedEmbedSession,
} from './repositories/embed-sessions.js';
export {
  WALLET_CHALLENGE_MAX_MESSAGE,
  WALLET_CHALLENGE_MAX_SECONDS,
  walletChallengeRetention,
  walletChallenges,
  type NewWalletChallenge,
  type SpentWalletChallenge,
  type WalletChallenge,
} from './repositories/wallet-challenges.js';
export {
  IDENTITY_FAILURE_REASONS,
  identityProviderEvents,
  identityTenants,
  MAX_IDENTITY_RECIPIENTS_PER_READ,
  recipientIdentities,
  type IdentityAssurance,
  type IdentityFailureReason,
  type IdentityProvider,
  type IdentityProviderEvent,
  type IdentityStatus,
  type IdentityTenant,
  type NewIdentityProviderEvent,
  type PendingIdentitySession,
  type ProviderResultStatus,
  type RecipientIdentity,
  type RecipientIdentityUpdate,
} from './repositories/recipient-identities.js';
export {
  SECURITY_EVENT_KINDS,
  securityEventRetention,
  securityEvents,
  type NewSecurityEvent,
  type SecurityEventKind,
} from './repositories/security-events.js';
// Restoring an off site backup into a scratch server, and checking it.
export {
  checkRestore,
  compareCounts,
  dropRestore,
  LIVE_DATABASE_KEYS,
  migrationStatus,
  prepareRestore,
  RestoreRefusedError,
  restoreReport,
  restoreTarget,
  rolesInSchemaSql,
  rowCountsAt,
  runRestoreChecks,
  STANDARD_COLUMN_OPTIONS,
  stripColumnOptions,
  type MigrationStatus,
  type RestoreCheck,
  type RestoreTarget,
  type StrippedLine,
} from './restore-check.js';
