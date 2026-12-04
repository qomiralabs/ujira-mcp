// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Where every export of src/db/repositories is accounted for. A repository
// that runs under a tenant belongs to exactly one cross-tenant matrix, named
// here, and the matrix takes its list from here, so it fails until each
// method has a case. A repository that runs under no tenant, and every other
// export that is not a repository, is listed with the reason. registry.test.ts
// imports every module in the folder and fails on an export found in none of
// these lists, so a new repository cannot go unregistered.

import { agentKeys } from '../repositories/agent-keys.js';
import { audit } from '../repositories/audit.js';
import { consoleMandates, receiptLog } from '../repositories/console-store.js';
import { embedSessions, embedSettings } from '../repositories/embed-sessions.js';
import { recipientErasures } from '../repositories/erasure.js';
import { feeSponsorships } from '../repositories/fee-sponsorships.js';
import { forwardingAccounts, forwardingDeposits } from '../repositories/forwarding.js';
import { idempotencyKeys } from '../repositories/idempotency.js';
import { jobs, payoutJobQueue } from '../repositories/jobs.js';
import { mandates } from '../repositories/mandates.js';
import { memberAccess, memberInvitations } from '../repositories/memberships.js';
import {
  outbox,
  webhookDeliveries,
  webhookDispatches,
  webhookEndpoints,
} from '../repositories/outbox.js';
import { payoutBatches } from '../repositories/payout-batches.js';
import { unwiredJobQueue } from '../repositories/payout-jobs.js';
import { payoutStats } from '../repositories/payout-stats.js';
import { payoutViews } from '../repositories/payout-views.js';
import { payoutLegs, payouts } from '../repositories/payouts.js';
import { receiptSeals } from '../repositories/receipt-seals.js';
import { receipts } from '../repositories/receipts.js';
import {
  identityProviderEvents,
  recipientIdentities,
} from '../repositories/recipient-identities.js';
import { payoutMethods, recipientPii, recipients } from '../repositories/recipients.js';
import { signingRequests } from '../repositories/signing-requests.js';
import { apiTokens, members, principals, projects } from '../repositories/tenancy.js';
import { walletChallenges } from '../repositories/wallet-challenges.js';
import type { Repositories } from '../testing/cross-tenant.js';

// Each matrix by the file it runs in, src/db/tenancy/<name>.test.ts.
export const CROSS_TENANT_SUITES = {
  tenancy: { principals, projects, members, apiTokens },
  memberships: { memberAccess, memberInvitations },
  records: {
    audit,
    feeSponsorships,
    idempotencyKeys,
    outbox,
    webhookEndpoints,
    webhookDeliveries,
    webhookDispatches,
  },
  domain: { agentKeys, mandates, recipients, recipientPii, payoutMethods, signingRequests },
  payouts: {
    payouts,
    payoutLegs,
    receipts,
    receiptSeals,
    payoutViews,
    payoutStats,
    payoutBatches,
  },
  embed: { embedSessions, embedSettings },
  console: { consoleMandates, receiptLog },
  identity: { walletChallenges, recipientIdentities, identityProviderEvents },
  jobs: { jobs, payoutJobQueue, unwiredJobQueue },
  erasure: { recipientErasures },
  forwarding: { forwardingAccounts, forwardingDeposits },
} as const satisfies Readonly<Record<string, Repositories>>;

export type SuiteName = keyof typeof CROSS_TENANT_SUITES;

// Every tenant repository, for a check that spans them all.
export const TENANT_REPOSITORIES: Repositories = Object.assign(
  {},
  ...Object.values(CROSS_TENANT_SUITES),
) as Repositories;

// Repositories that run under no tenant context, keyed module#export.
export const OUTSIDE_TENANCY: Readonly<Record<string, string>> = {
  'account-locks#accountLocks':
    'a transaction level advisory lock in db.unscoped(), keyed by a chain account; it reads and writes no table',
  'entry-points#entryPoints':
    'runs in db.unscoped() before a tenant exists: creating a principal, and finding the tenant a key belongs to',
  'embed-sessions#embedTokens':
    'finds the tenant an embed token belongs to, in db.unscoped(), before any tenant is known',
  'embed-sessions#embedRetention':
    'the worker prune of lapsed sessions, one definer function across every tenant by design',
  'jobs#reconcileTargets':
    'the reconcile sweep, in db.unscoped() as the worker: one definer function across every tenant by design, answering only payout ids, their tenants and when each last moved; the app and tenant transactions are refused, as test/reconcile.db.test.ts shows',
  'forwarding#forwardingTargets':
    'the forwarding sweep, in db.unscoped() as the worker: one definer function across every tenant by design, answering only the tenant ids and the id of each forwarding account with work',
  'receipt-seals#receiptSealTargets':
    'the receipt seal sweep, in db.unscoped() as the worker: one definer function across every tenant by design, answering only the tenant ids of projects with seals to batch or batches to publish',
  'outbox#webhookDispatchTargets':
    'the webhook dispatch sweep, in db.unscoped() as the worker: one definer function across every tenant by design, answering only which projects have a dispatch waiting; the app is refused, as test/webhooks.db.test.ts shows',
  'wallet-challenges#walletChallengeRetention':
    'the worker prune of challenges that proved nothing, one definer function across every tenant by design',
  'recipient-identities#identityTenants':
    'finds the tenant of a Self identity row, in db.unscoped(), before any tenant is known: one definer function that answers only the principal and the project of one row',
  'sessions#authChallenges':
    'the sealed table ujira.auth_challenges, issued before anyone is known',
  'sessions#sessions': 'the sealed table ujira.sessions, which resolves to a tenant',
  'memberships#invitationAcceptance':
    'accepts an invitation for a person who is not a member yet, in db.unscoped(), through one definer function bound to their live session',
  'sessions#authRetention': 'prunes the two sealed sign in tables, which hold no tenant rows',
  'console-store#consoleTenants':
    'finds or makes the tenant of a console wallet or mandate, in db.unscoped(), through definer functions, before any tenant is known',
  'console-store#faucetClaims':
    'demo.faucet_claims, outside schema ujira: test USDC any wallet may ask for, with no tenant',
  'test-wallets#testWallets':
    'demo.test_wallets, outside schema ujira: the testnet demo test recipient wallets, which belong to no tenant; the import writes them and, with UJIRA_STORE=postgres, the faucet adds and forgets them and the recycler reads them, in db.unscoped()',
  'idempotency#idempotencyRetention':
    'the worker prune of lapsed idempotency keys, one definer function owned by the retention role, whose policies show it only lapsed rows, across every tenant by design',
  'rate-limits#rateLimits': 'the sealed table ujira.rate_limit_buckets, keyed by digests',
  'rate-limits#rateLimitRetention':
    'the worker prune of refilled rate limit buckets, which are keyed by digests and hold no tenant rows',
  'security-events#securityEvents': 'ops.security_events, which holds no tenant data',
  'channel-accounts#channelAccounts':
    'ops.channel_accounts, the service own channel accounts for payout sends, which belong to no tenant; only the worker login reaches them, in db.unscoped(), and the app is refused, as channel-accounts.test.ts shows',
  'security-events#securityEventRetention':
    'the worker prune of old ops.security_events, which hold no tenant data',
  'erasure#erasureLedger':
    'the erasure ledger a restore replays, in db.unscoped() as the worker: one definer function owned by the retention role, answering only ids and times, across every tenant by design',
  'signing-requests#signingRequestRetention':
    'the worker prune of signing requests never signed, thirty days after they lapsed, one definer function owned by the retention role, whose policies show it only those rows, across every tenant by design',
};

// Exports that are not repositories: row mappers, page helpers, errors and
// constants with functions in them. Keyed module#export.
export const NOT_REPOSITORIES: Readonly<Record<string, string>> = {
  'account-locks#LockWaitTimeoutError': 'an error class',
  'audit#AuditScopeError': 'an error class',
  'erasure#erasedLabel': 'builds the marker an erased label reads; reads nothing',
  'newest-first#newerThan': 'a page condition, run inside a repository query',
  'newest-first#olderThan': 'a page condition, run inside a repository query',
  'newest-first#pageKey': 'reads the page cursor off a row',
  'page#PageRequestError': 'an error class',
  'page#checkedLimit': 'checks a page size',
  'page#pageOf': 'cuts a page from rows already read',
  'payout-batches#batchItemKey': 'derives a key from values; reads nothing',
  'payout-jobs#payoutJob': 'builds a job value; queues nothing',
  'payout-views#viewsOf':
    "builds views of payout rows the caller already read, under the caller's own tenant transaction",
  'payouts#PayoutConflictError': 'an error class',
  'payouts#toLeg': 'maps a row already read',
  'payouts#toPayout': 'maps a row already read',
  'recipients#PayoutMethodRefusedError': 'an error class',
  'recipient-labels#RecipientLabelKeysMissingError': 'an error class',
  'recipient-labels#bindRecipientLabels': 'attaches keys to a transaction; queries nothing',
  'recipient-labels#isStorableLabel': 'checks a value',
  'recipient-labels#recipientLabelsOf': 'reads the keys a transaction carries; queries nothing',
  'recipients#isTrustedMethod': 'reads a method already read',
  'recipients#labelOf': 'opens a label in a row already read',
  'recipients#payoutMethodOf': 'picks from methods already read',
  'values#RepositoryInputError': 'an error class',
  'values#bytesHex32': 'converts a value',
  'values#hex32Bytes': 'converts a value',
};
