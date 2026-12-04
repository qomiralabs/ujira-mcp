// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 routes that need a database: sign in, principals and projects, API
// keys, payouts and payout reads, receipts, recipients, mandates, the
// overview, the MCP over payouts and the embed widget, all on one database and
// one chain adapter, behind one authenticate. Kept apart from the web role so
// a test can build exactly what the server mounts, on a test database and a
// fake chain.
//
// A project gets its agent key the first time a mandate needs one, at prepare
// or import, and recipients seal a person's email, both under the key
// encryption key. Making a project never makes a key: funding one calls
// friendbot, which can take up to a minute, and a create that anyone signed in
// can send must stay cheap. A project without a key could not drive a
// mandate, so the key encryption key is required: the web role refuses to
// start without one rather than serving half of /v1.
//
// The rate limit is built here too, on the same database and the same key
// authenticator as the routes, so the key it counts is the key the route
// accepts.

import { createAuthenticate } from '../api/authenticate.js';
import type { V1Context } from '../api/context.js';
import { databaseIdempotencyStore } from '../api/idempotency-store.js';
import type { V1RateLimit } from '../api/rate-limit.js';
import type { Route } from '../api/route.js';
import { accountSponsorshipRoutes } from '../api/routes/account-sponsorship.js';
import { apiKeyRoutes } from '../api/routes/api-keys.js';
import { authRoutes } from '../api/routes/auth.js';
import { embedSessionRoutes } from '../api/routes/embed-sessions.js';
import {
  EMBED_WIDGET_PATHS,
  embedAuthenticate,
  embedRefusalOrigin,
  embedWidgetRoutes,
} from '../api/routes/embed-widget.js';
import { mandateRoutes } from '../api/routes/mandates.js';
import { memberRoutes } from '../api/routes/members.js';
import { payoutBatchRoutes } from '../api/routes/payout-batches.js';
import { payoutReadRoutes } from '../api/routes/payout-reads.js';
import { payoutRoutes } from '../api/routes/payouts.js';
import { receiptRoutes } from '../api/routes/receipts.js';
import { recipientErasureRoutes } from '../api/routes/recipient-erasure.js';
import { recipientRoutes } from '../api/routes/recipients.js';
import { selfWebhookRoutes } from '../api/routes/self-webhook.js';
import { statsRoutes } from '../api/routes/stats.js';
import { tenancyRoutes } from '../api/routes/tenancy.js';
import { webhookRoutes } from '../api/routes/webhooks.js';
import { createApiKeyService } from '../auth/api-key-service.js';
import { databaseApiKeyRecords, databaseTokenStore } from '../auth/api-key-store.js';
import { createEmbedAuthenticator } from '../auth/embed-auth.js';
import { databaseEmbedTokenStore } from '../auth/embed-store.js';
import { postgresSignInStore, postgresStepUpStore } from '../auth/postgres-store.js';
import { createRateLimiter, type RateLimitSettings } from '../auth/rate-limit.js';
import { databaseBucketStore } from '../auth/rate-limit-store.js';
import { SignIn } from '../auth/sign-in.js';
import { StepUp } from '../auth/step-up.js';
import { createTokenAuthenticator } from '../auth/token-auth.js';
import { tokenEnvironmentFor } from '../auth/token.js';
import type { WalletProofVerifier } from '../auth/wallet-message.js';
import type { AccountSponsor, ChainAdapter, DigestPublisher } from '../chain/adapter.js';
import { OPENING_RESERVE_STROOPS } from '../chain/stellar/account-opening.js';
import type { AgentAccounts } from '../chain/agent-accounts.js';
import { TESTNET_USDC_CONTRACT } from '../chain/stellar/testnet.js';
import { payoutJobQueue, type Database } from '../db/index.js';
import { createEmbedOnboardingService, createEmbedSessionService } from '../identity/embed.js';
import { createRecipientErasureService } from '../identity/erasure.js';
import { loggedSelfAlerts } from '../identity/self/alerts.js';
import type { SelfConfig } from '../identity/self/config.js';
import { hmacSelfWebhookVerifier } from '../identity/self/signature.js';
import { databaseSelfStore } from '../identity/self/store.js';
import { createSelfWebhook } from '../identity/self/webhook.js';
import { createWalletProofService } from '../identity/wallet-proof.js';
import { databaseWalletProofStore } from '../identity/wallet-proof-store.js';
import { createAgentKeyService, type AgentKeyService } from '../keys/agent-keys.js';
import { postgresAgentKeyStore } from '../keys/postgres-store.js';
import type { Sealer } from '../keys/sealer.js';
import { v1McpRoutes } from '../mcp/v1.js';
import { databaseMcpReads } from '../mcp/v1-reads.js';
import {
  AccountSponsorshipService,
  databaseAccountSponsorshipStore,
  DEFAULT_ACCOUNT_SPONSOR_SETTINGS,
  type AccountSponsorSettings,
} from '../payouts/account-sponsorship.js';
import {
  databaseFeeLedger,
  DEFAULT_FEE_SPONSOR_SETTINGS,
  SponsoredSubmitter,
  type FeeSponsorSettings,
} from '../payouts/fee-sponsorship.js';
import { MandateService } from '../payouts/mandates.js';
import { createOverviewService } from '../payouts/overview.js';
import { databaseOverviewStore } from '../payouts/overview-store.js';
import { createPayoutBatchService } from '../payouts/payout-batch.js';
import { createPayoutReadService, databasePayoutReads } from '../payouts/payout-reads.js';
import { createPayoutService } from '../payouts/payout-service.js';
import { databasePayoutBatchStore, databasePayoutStore } from '../payouts/payout-store.js';
import { postgresMandateStore } from '../payouts/postgres-mandate-store.js';
import { createRecipientService } from '../payouts/recipients.js';
import type { ReceiptKey } from '../receipts/seal.js';
import { createReceiptService } from '../receipts/service.js';
import { Members } from '../tenancy/members.js';
import { postgresMembersStore } from '../tenancy/members-postgres-store.js';
import { postgresTenancyStore } from '../tenancy/postgres-store.js';
import { Tenancy, type TenancyLimits } from '../tenancy/tenancy.js';
import { postgresWebhookStore } from '../webhooks/postgres-store.js';
import { createWebhookService } from '../webhooks/service.js';

/** What a recipient's wallet must be able to take: testnet USDC, as CODE:ISSUER. */
export const RECIPIENT_DESTINATION_ASSET =
  'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

/** The asset's issuer: a payout sent there would burn the amount. */
export const RECIPIENT_NEVER_PAYABLE: readonly string[] = [
  RECIPIENT_DESTINATION_ASSET.slice(RECIPIENT_DESTINATION_ASSET.indexOf(':') + 1),
];

export interface V1RoutesOptions {
  readonly db: Database;
  /** Checks sign in signatures, parses addresses and answers recipient checks. */
  readonly adapter: ChainAdapter & WalletProofVerifier;
  /** The app origin, such as https://ujira.co. */
  readonly origin: string;
  readonly network: 'testnet' | 'pubnet';
  /**
   * The UJIRA executor every new mandate names. Without it the mandate routes
   * are not served, since a mandate UJIRA cannot execute would never pay.
   */
  readonly executor?: string;
  /** The fee sponsor's daily caps; the defaults when left out. */
  readonly feeSponsor?: FeeSponsorSettings;
  /**
   * Opens accounts, reserves paid by its sponsor, for wallets that have none.
   * The account sponsorship routes are served only with it.
   */
  readonly accountSponsor?: AccountSponsor;
  /** The daily total of reserves the sponsor locks for new accounts; the default when left out. */
  readonly accountSponsorship?: AccountSponsorSettings;
  /** How many principals a wallet may own and projects a principal may have; the defaults when left out. */
  readonly tenancyLimits?: TenancyLimits;
  readonly log: (line: string) => void;
  /** Seals agent secrets and recipient emails under the key encryption key. */
  readonly sealer: Sealer;
  /** Makes and funds each project's agent key. */
  readonly agentAccounts: AgentAccounts;
  /**
   * Keys the digest of each client address bucket. The same on every
   * instance, or each would count an address on its own.
   */
  readonly addressKey: Uint8Array;
  /** The budgets per key and per address; the defaults when left out. */
  readonly rateLimits?: RateLimitSettings;
  /** Self verification, once its account exists; off when left out. */
  readonly self?: SelfWiring;
  /** The keys receipt seals may be signed with; none means no seal checks out. */
  readonly receiptKeys?: readonly ReceiptKey[];
  /** Reads published seal batch roots back; without it a publication is left unchecked. */
  readonly digests?: Pick<DigestPublisher, 'network' | 'digestRecord'>;
}

export interface SelfWiring {
  readonly config: SelfConfig;
  readonly webhookSecrets: readonly Uint8Array[];
  /** Keys the HMAC of each nullifier. The same on every instance, or one person would read as two. */
  readonly nullifierKey: Uint8Array;
}

export interface V1Routes {
  readonly routes: Route[];
  readonly agentKeys: AgentKeyService;
  /** The paths a page on another origin may call: the embed widget's. */
  readonly crossOrigin: readonly string[];
  /** Which page may read a refusal on those paths that no route decided on. */
  readonly refusalOrigin: (c: V1Context) => Promise<string | undefined>;
  /** For createV1App, which puts it in front of every /v1 request. */
  readonly rateLimit: V1RateLimit;
  /** The one sign in service, so the console checks sessions exactly as /v1 does. */
  readonly signIn: SignIn;
}

export function v1Routes(o: V1RoutesOptions): V1Routes {
  const { db, log } = o;
  const signIn = new SignIn({
    store: postgresSignInStore(db),
    verifier: o.adapter,
    origin: o.origin,
    log,
  });
  const agentKeys = createAgentKeyService({
    store: postgresAgentKeyStore(db, { accounts: o.adapter }),
    sealer: o.sealer,
    accounts: o.agentAccounts,
    log,
  });
  const tenancy = new Tenancy({
    store: postgresTenancyStore(db),
    log,
    ...(o.tenancyLimits === undefined ? {} : { limits: o.tenancyLimits }),
  });
  const session = { signIn, origin: o.origin };
  // Member changes ask the signed in wallet to sign again first, on the same
  // challenges and sessions sign in uses.
  const stepUp = new StepUp({
    store: postgresStepUpStore(db),
    verifier: o.adapter,
    origin: o.origin,
    log,
  });
  const members = new Members({
    store: postgresMembersStore(db),
    stepUp,
    accounts: o.adapter,
    log,
  });
  const environment = tokenEnvironmentFor(o.network);
  const tokens = createTokenAuthenticator({ store: databaseTokenStore(db), environment, log });
  const keys = createApiKeyService({
    records: databaseApiKeyRecords(db),
    environment,
    onRevoked: (prefix) => {
      tokens.forget(prefix);
    },
  });
  const authenticate = createAuthenticate({ tokens, session });
  const payouts = createPayoutService({
    store: databasePayoutStore(db, payoutJobQueue),
    chain: o.adapter,
    destinationAsset: () => RECIPIENT_DESTINATION_ASSET,
    log,
  });
  // The same checks and the same payout rows as one payout at a time.
  const payoutBatches = createPayoutBatchService({
    store: databasePayoutBatchStore(db, payoutJobQueue),
    chain: o.adapter,
    destinationAsset: () => RECIPIENT_DESTINATION_ASSET,
    log,
  });
  const payoutReads = createPayoutReadService({
    store: databasePayoutReads(db),
    chain: o.adapter,
    log,
  });
  // Verify reads the transaction a receipt names back through the adapter,
  // and a seal's published root through the digest reader.
  const receipts = createReceiptService({
    db,
    chain: o.adapter,
    ...(o.receiptKeys === undefined ? {} : { keys: o.receiptKeys }),
    ...(o.digests === undefined ? {} : { digests: o.digests }),
  });
  const routes: Route[] = [
    ...authRoutes(session),
    ...tenancyRoutes({ signIn, tenancy, origin: o.origin }),
    ...memberRoutes({ signIn, members, stepUp, origin: o.origin }),
    ...apiKeyRoutes({ keys, authenticate }),
    // A payout is written with its first job, which the worker role runs.
    ...payoutRoutes({
      service: payouts,
      authenticate,
      idempotency: { store: databaseIdempotencyStore(db), log },
    }),
    ...payoutBatchRoutes({
      service: payoutBatches,
      authenticate,
      idempotency: { store: databaseIdempotencyStore(db), log },
    }),
    ...payoutReadRoutes({ service: payoutReads, authenticate }),
    ...receiptRoutes({ service: receipts, authenticate }),
    // The same payout services, so a tool call and the HTTP routes share every rule.
    ...v1McpRoutes({
      payouts,
      reads: databaseMcpReads(db, payoutReads, receipts),
      authenticate,
      log,
    }),
  ];
  if (o.executor !== undefined) {
    // Every principal signed transaction goes out fee bumped, charged to the
    // principal's, the signed in member's and the service's daily allowance,
    // when the adapter has a fee sponsor.
    const sponsored = new SponsoredSubmitter({
      adapter: o.adapter,
      ledger: databaseFeeLedger(db),
      settings: o.feeSponsor ?? DEFAULT_FEE_SPONSOR_SETTINGS,
      log,
    });
    const mandates = new MandateService({
      adapter: o.adapter,
      store: postgresMandateStore(db, o.adapter),
      executor: o.executor,
      // The testnet USDC the adapter's mandates hold, at its seven decimals.
      unit: { code: 'USDC', scale: 7, contract: TESTNET_USDC_CONTRACT },
      relay: (signed, expected, caller, c) => sponsored.submit(caller, signed, expected, c),
      // The project's own key, made now if it has none, is the agent it names.
      agentKeys,
    });
    routes.push(
      ...mandateRoutes({
        authenticate,
        service: mandates,
        idempotency: databaseIdempotencyStore(db),
        log,
      }),
    );
  }

  if (o.accountSponsor !== undefined) {
    // A wallet with no account could not sign a mandate into being, so the
    // sponsor opens it first. Its fee counts against the same daily caps as
    // every other transaction the sponsor pays for.
    routes.push(
      ...accountSponsorshipRoutes({
        authenticate,
        service: new AccountSponsorshipService({
          sponsor: o.accountSponsor,
          store: databaseAccountSponsorshipStore(db),
          fees: databaseFeeLedger(db),
          feeSettings: o.feeSponsor ?? DEFAULT_FEE_SPONSOR_SETTINGS,
          settings: o.accountSponsorship ?? DEFAULT_ACCOUNT_SPONSOR_SETTINGS,
          reserveStroops: OPENING_RESERVE_STROOPS,
          log,
        }),
        idempotency: databaseIdempotencyStore(db),
        log,
      }),
    );
  }

  const service = createRecipientService({
    db,
    chain: o.adapter,
    sealer: o.sealer,
    destinationAsset: () => RECIPIENT_DESTINATION_ASSET,
    log,
  });
  // The routes say whether they write as well, but authenticate reads that
  // from the method, so the scope is all it needs. Only the tenant goes on:
  // the service has no use for the session or the key behind it.
  routes.push(
    ...recipientRoutes({
      service,
      authenticate: async (c, access) => {
        const caller = await authenticate({ scope: access.scope })(c);
        return { principalId: caller.principalId, projectId: caller.projectId };
      },
      selfVerification: o.self !== undefined,
    }),
  );
  // Served while Self is off too, answering 404, so the published contract
  // does not change with a setting.
  routes.push(
    ...selfWebhookRoutes({
      webhook:
        o.self === undefined
          ? undefined
          : createSelfWebhook({
              store: databaseSelfStore(db),
              verifier: hmacSelfWebhookVerifier(
                o.self.webhookSecrets,
                o.self.config.webhookToleranceSeconds,
              ),
              alerts: loggedSelfAlerts(log),
              config: o.self.config,
              nullifierKey: o.self.nullifierKey,
              log,
            }),
    }),
    // Erasure records who asked, so it takes the caller whole.
    ...recipientErasureRoutes({
      service: createRecipientErasureService({ db, log }),
      authenticate,
    }),
  );
  // Endpoints are managed here; the worker role signs and sends.
  routes.push(
    ...webhookRoutes({
      service: createWebhookService({ store: postgresWebhookStore(db), sealer: o.sealer }),
      authenticate,
    }),
  );
  routes.push(
    ...statsRoutes({
      overview: createOverviewService({
        store: databaseOverviewStore(db),
        chain: o.adapter,
        log,
      }),
      authenticate,
    }),
  );

  // One check for the widget's routes and for refusals made before them, so
  // the page that may read a 429 is the page that may read the answer.
  const embedTokens = createEmbedAuthenticator({
    store: databaseEmbedTokenStore(db),
    environment,
    appOrigin: o.origin,
  });
  routes.push(
    ...embedSessionRoutes({
      service: createEmbedSessionService({ db, environment }),
      authenticate,
    }),
    ...embedWidgetRoutes({
      service: createEmbedOnboardingService({
        db,
        chain: o.adapter,
        environment,
        destinationAsset: RECIPIENT_DESTINATION_ASSET,
        neverPayable: RECIPIENT_NEVER_PAYABLE,
        log,
      }),
      // A proven wallet gets its allow_recipients request prepared for the
      // owner, under the same tenant the token carries.
      proofs: createWalletProofService({
        store: databaseWalletProofStore(db, o.adapter),
        chain: o.adapter,
        origin: o.origin,
        destinationAsset: RECIPIENT_DESTINATION_ASSET,
        log,
      }),
      authenticate: embedAuthenticate(embedTokens),
    }),
  );
  const limiter = createRateLimiter(databaseBucketStore(db), o.addressKey, o.rateLimits);
  return {
    routes,
    agentKeys,
    crossOrigin: EMBED_WIDGET_PATHS,
    refusalOrigin: embedRefusalOrigin(embedTokens, log),
    rateLimit: { limiter, tokens },
    signIn,
  };
}
