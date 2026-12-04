# ADR 0001: this repository is the UJIRA product base

- Status: accepted
- Date: 2026-11-26
- Scope: the server, the console at `/app`, the payout engine, the MCP server, the embed widget and the database, all in `qomiralabs/ujira-mcp`
- Contracts it owns: the chain adapter interface, the public API `/v1` and its versioning, and the payout status model. The mandate spec stays in `qomiralabs/ujira-contracts` and does not change here.

## 1. Problem

Two codebases exist.

- This repository runs at https://ujira.co: a Node HTTP server, the Vite and React console at `/app`, a payout engine that requests and executes payouts through the deployed Soroban mandate contracts, the MCP server, a faucet and an SDP rail. It keeps its state in three JSON files on a Railway volume (`console-registry.json`, `receipts.json`, `test-wallets.json`). It has no sign in, no tenants, no database and no queue. Every console mandate is driven by one shared agent key.
- The `qomiralabs/ujira` monorepo holds a deeper backend: a Postgres schema with 71 migrations, row level tenant security, API tokens, HTTP idempotency, a Hono API, a chain adapter, receipts, identity and a Lit embed widget. Its payout worker, member sessions, fee stack and dashboard screens sit in 37 open pull requests, and nothing in it runs anywhere.

We need a real testnet product in three to four weeks: principals who sign in, projects with tenant isolation, mandates, a payouts API with API keys and idempotency, a payout worker, USDC payouts to Stellar wallets with receipts, the dashboard, recipient onboarding through the embed widget, Postgres with backups, and hosting. Then mainnet readiness. We cannot finish both codebases, so we pick one base and port from the other.

## 2. Options

### 2.1 The product base

| Option                                         | For                                                                                                                                                                                 | Against                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Grow this repository and port what it lacks | It is live, on the domain, deployed by a working pipeline, and its console is the look the owner approved. Its engine has paid real testnet payouts through the deployed contracts. | It has no persistence, auth or tenancy, so those must be ported or written.                                                                                                                                                                              |
| B. Finish the monorepo and retire this one     | Deeper schema and more tested backend code.                                                                                                                                         | Its worker, sessions and dashboard are unmerged stacks of 6,000 to 20,000 lines each, built for anchor, fee and funding account features that are out of this window. It has never been deployed. Its CI has hit billing limits as a private repository. |
| C. Start a third repository that merges both   | Clean layout.                                                                                                                                                                       | Pays the cost of A and B together, and throws away the live deployment.                                                                                                                                                                                  |

### 2.2 Persistence

| Option                                                                         | For                                                                                                                                                                                                                                                                    | Against                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep the JSON files                                                         | Nothing to build.                                                                                                                                                                                                                                                      | One process, whole file rewrites, no tenancy, no unique constraints, no backups beyond the volume. It cannot meet the data rules.                                                                                                                                |
| B. Port all 71 monorepo migrations as they are                                 | Tested together.                                                                                                                                                                                                                                                       | They enforce invariants that need machinery we are not porting: mandate instances that only the chain indexer may activate, payout attempts tied to the fee stack, funding accounts and sweeps, compliance marks. We would have to port the monorepo worker too. |
| C. Port the foundation verbatim, write the domain tables new in the same shape | The tenancy, money, token, idempotency and audit layers are self contained and already proven. The domain tables keep the monorepo column names and composite tenant keys, so its later features (attempts, fees, funding accounts) can arrive as additive migrations. | The new domain migrations need their own tests.                                                                                                                                                                                                                  |

### 2.3 The dashboard stack

| Option                                 | For                                                                                                                                 | Against                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A. Keep the Vite and React console     | Live, approved look, already talks to wallets and signs mandate actions. Static files served by the same server, no second runtime. | No server rendering.                                                                                                         |
| B. Port the monorepo Next.js dashboard | Matches the original plan.                                                                                                          | A second runtime and deploy target, a different look the owner rejected, and screens that were never wired to a running API. |

### 2.4 The HTTP layer for `/v1`

| Option                                                        | For                                                                                                                                                                             | Against                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A. Mount a Hono app for `/v1` inside the existing Node server | The monorepo API middleware (token auth, idempotency, rate limits, error envelope, OpenAPI) is written for Hono and ports with little change. The existing routes keep working. | Two routing styles side by side until the console routes move to `/v1`. |
| B. Extend the hand written router                             | One style.                                                                                                                                                                      | Rewrites the middleware we would otherwise port.                        |

### 2.5 App hosting

| Option             | For                                                                             | Against                                                                                  |
| ------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A. Stay on Railway | Live today with `ujira.co`, TLS and a volume. Deploys from a Dockerfile.        | Not the host the original plan named.                                                    |
| B. Move to Render  | The host the plan named, where the testnet SDP already runs on company credits. | A move in the middle of the build, a domain and TLS cutover, and no gain in this window. |

### 2.6 How principals sign in

| Option                                                                             | For                                                                                                                                                                              | Against                                                                                                                    |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A. Sign a one time message with the Stellar wallet (SEP-53), then a server session | Principals already connect Freighter or Albedo to sign every mandate action. No passwords, no email provider, no second factor to build now. The monorepo has a SEP-53 verifier. | A lost wallet loses dashboard access until another member is added. Wallet message signing needs checking in both wallets. |
| B. Email and password with TOTP                                                    | Familiar.                                                                                                                                                                        | Needs an email provider, password storage, recovery and MFA: the monorepo member stack is 8,000 lines and unmerged.        |
| C. Passkeys                                                                        | Strong and phishing resistant.                                                                                                                                                   | The passkey wallet flow is P1 and browser support needs its own spike.                                                     |

### 2.7 Agent keys

| Option                                                         | For                                                                                                            | Against                                                                                                                                                        |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. One shared agent key for every mandate, as today            | Nothing to build.                                                                                              | Isolation between principals rests only on our application code: a bug that picks the wrong mandate row could request a payout on another principal's mandate. |
| B. One agent key per project, named in that project's mandates | The chain itself refuses project B's key on project A's mandate, so isolation holds even if our code is wrong. | Key generation, encryption at rest and funding per project.                                                                                                    |

### 2.8 Where the worker runs

| Option                                                   | For                                                                                                     | Against                                                                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Same image, two roles, both in one service on testnet | One deploy, one bill. The worker scales out later by starting the same image with only the worker role. | A web deploy restarts the worker. Graphile Worker releases or retries the jobs, and every job is idempotent, so this costs time, not money. |
| B. A separate worker service now                         | Independent scaling and deploys.                                                                        | A second paid service before we have load that needs it.                                                                                    |

## 3. Decision

1. This repository is the product base (2.1 A). New product work lands here. The monorepo is a source to port from and is not built further as its own product.
2. Postgres is the system of record, with Graphile Worker for queued work (2.2 C). The monorepo database foundation is ported verbatim; the domain tables are new migrations in the monorepo's shape.
3. The dashboard stays the Vite and React console at `/app` (2.3 A).
4. The public API is versioned REST at `/v1`, a Hono app mounted in the existing server, with OpenAPI generated from the route schemas (2.4 A).
5. Hosting stays on Railway for the testnet launch (2.5 A). The mainnet host is decided before mainnet.
6. Principals sign in with a SEP-53 message signed by their Stellar wallet and hold an HttpOnly server session (2.6 A). Email, TOTP, invitations and passkeys come after the testnet launch.
7. Every project gets its own agent key, generated by UJIRA, encrypted at rest, and named as the agent in that project's mandates (2.7 B). One UJIRA executor key executes approved payouts for every mandate; it can only pay the legs the mandate recorded.
8. One image runs as `web`, `worker` or both (2.8 A). Testnet runs both in one service.
9. Funding at launch is a USDC transfer to the mandate contract from the principal's wallet. Fee bump sponsorship covers the network fee of every transaction a principal signs through UJIRA.
10. The SDP rail leaves the product money path. It pays the person from an SDP distribution account that UJIRA controls, which would hold principal funds between two transfers, and UJIRA is non-custodial. It stays as a demo feature only, behind `UJIRA_DEMO_FEATURES`, and is removed before mainnet.
11. Local-currency payouts are out of this build; a partner will supply them. The rail interface stays open so a partner rail plugs in without changing the payout model, the API or the receipts.
12. The testnet take rate is zero. The fee field exists on payouts, legs and receipts from day one, so the fee stack ports as an additive change before mainnet.

## 4. What this changes from the original plan

| Original plan                                                           | Now                                                                                                        | Why                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Next.js dashboard and website in the monorepo                           | Vite and React console at `/app`, static site in `site/`                                                   | 2.3. Live and approved; no second runtime.                                  |
| App hosting on Render                                                   | Railway for the testnet launch                                                                             | 2.5. Live today; a move gains nothing in this window.                       |
| The monorepo as the product, this repository as a published MCP package | This repository is the product; the monorepo is a port source                                              | 2.1.                                                                        |
| The MCP server is a separate package published from the monorepo        | The MCP server lives here and calls the same service layer as `/v1` in process                             | One codebase; the tools and the API share the code that enforces the rules. |
| `packages/ui` shared design system with Storybook                       | Console components in `console/src/components`; brand tokens from the landing page                         | The owner chose the landing page look.                                      |
| Members sign in with email, sessions and TOTP                           | Wallet message sign in; email and TOTP after testnet                                                       | 2.6.                                                                        |
| UJIRA held agent keys in a KMS signer service                           | Per project keys encrypted with a key encryption key from the environment on testnet; a KMS before mainnet | Speed; the KMS port is a mainnet item.                                      |
| Anchor rails at launch                                                  | Out; a partner rail later                                                                                  | Owner decision.                                                             |

Unchanged: Postgres (Supabase is the named production host, subject to the owner's approval), Graphile Worker, Hono, versioned REST with OpenAPI, the mandate spec and the deployed contracts, the chain adapter boundary, and every data rule in section 8.

## 5. What is ported, adapted or dropped

"As is" means the code is copied with import paths and the licence header changed and its tests come with it. "Adapted" means the shape is kept and the code is cut down or rewired.

| Monorepo source                                                                                                                                                                                                                            | Disposition                                                                                                                   | Target here                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `packages/db` foundation: `config`, `connection-url`, `tls` (pinned Supabase CA), `database`, `tenant`, `session-state`, `errors`, `migrate`, `money-mapper`, `unavailable`, `testing/`                                                    | As is                                                                                                                         | `src/db/`                                 |
| Migrations: amount domain and reference data, roles and tenant context, principals, projects and API tokens, token lineage, format, expiry and rate limit buckets, idempotency keys, audit log and action catalog, outbox, security events | As is, renumbered from `1800000000000` so the order is ours                                                                   | `db/migrations/`                          |
| Migrations for mandates, recipients, payout methods, payouts, legs, approvals, receipts                                                                                                                                                    | Adapted: same column names and composite tenant keys, without attempts, fee terms, instance lifecycle and funding accounts    | `db/migrations/`                          |
| Migrations for funding accounts and sweeps, compliance, managed signers, fee estimates and fallback, identity evidence, attestation, chain cursors, mandate flags                                                                          | Dropped for now; ported additively when their feature is                                                                      | none                                      |
| Repositories: tenancy, idempotency, audit, outbox, page, retention                                                                                                                                                                         | As is                                                                                                                         | `src/db/repositories/`                    |
| Repositories: mandates, recipients, payouts, payout legs, payout views, receipts                                                                                                                                                           | Adapted to the new domain tables                                                                                              | `src/db/repositories/`                    |
| `packages/core` money (`money`, `allocate`, `parse`, `format`, `currencies`, `errors`)                                                                                                                                                     | As is                                                                                                                         | `src/money/`                              |
| `packages/api`: `app`, `route`, `errors`, `body`, `log`, `openapi`, `cursor`, `auth`, `token`, `token-auth`, `api-key-service`, `rate-limit`, `client-address`, `idempotency`, `embed-auth`, `embed-token`                                 | As is or nearly                                                                                                               | `src/api/`, `src/auth/`                   |
| `packages/api`: payout, mandate, recipient and signing services and routes                                                                                                                                                                 | Adapted to the engine and the adapter here                                                                                    | `src/api/routes/`, `src/payouts/`         |
| `packages/api-schema`: `money`, `common`, `envelope`, `enums`, `payouts`, `receipts`, `recipients`, `mandates`, `errors`                                                                                                                   | Adapted: only the token amount and wallet rail shapes, same field names                                                       | `src/api/schema/`, shared with `console/` |
| `packages/chain-adapter`: `types` (interface), `stellar/sep53`, `wallet-proof`, `stellar/check-destination`, `receipt-ref`, `codecs/envelope`, `retry`, `errors`                                                                           | Adapted into the interface in 7.1                                                                                             | `src/chain/`                              |
| `packages/chain-adapter` funding accounts, sweeps, rent, TTL, forwarder, executor channels, XLM rates                                                                                                                                      | Dropped for testnet; channel accounts and sponsored reserves return as mainnet items                                          | none                                      |
| `packages/receipts`: `model`, `canonical`, `document`, `views`, `export`, `verify`                                                                                                                                                         | Adapted to the wallet rail; receipt signing comes later                                                                       | `src/receipts/`                           |
| `packages/identity`: `wallet-proof/*`, `destination`, `timeout`, `errors`                                                                                                                                                                  | Adapted                                                                                                                       | `src/identity/`                           |
| `packages/identity`: `self/*`                                                                                                                                                                                                              | Later (P1), behind a flag, once a Self account exists                                                                         | `src/identity/self/`                      |
| `packages/embed` (Lit widget, i18n, theme)                                                                                                                                                                                                 | Adapted to the wallet method only                                                                                             | `embed/`                                  |
| `packages/payouts` worker stack (open pull requests)                                                                                                                                                                                       | Not ported as code. Its ideas are: tenant safe job payloads, one queue per signing key, a dead letter path, a reconcile sweep | `src/worker/`, `src/payouts/`             |
| `packages/router`                                                                                                                                                                                                                          | Adapted to a config table of rails per network, one rail enabled                                                              | `src/payouts/rails.ts`                    |
| `packages/signer` (AWS KMS)                                                                                                                                                                                                                | Mainnet item                                                                                                                  | `src/keys/` later                         |
| `packages/funding`, `packages/indexer`, `packages/mandates` policy rules                                                                                                                                                                   | Dropped for testnet. Deposits are read from the mandate's balance on chain.                                                   | none                                      |
| `packages/mcp`                                                                                                                                                                                                                             | Dropped; the MCP server here is the base                                                                                      | `src/mcp/`                                |
| `apps/dashboard`, `packages/ui`                                                                                                                                                                                                            | Not ported as code; screen designs and table patterns (filters in the URL, CSV export) are reused in the console              | `console/`                                |

Licence: the monorepo code carries a proprietary header and this repository is public under Apache 2.0. Ported files take the Apache 2.0 header here. That is a licensing change for Qomira Labs' own code, so the owner confirms it before the first port merges.

## 6. Module layout

One npm package for the server, plus the console and the embed widget as their own Vite builds, as the console is today. Every arrow below is an allowed import; anything else is refused by the lint rules in 8.3.

```
src/
  server/      entry point; composes web, api, mcp and worker by UJIRA_ROLES
  config/      env parsing with zod, one schema per role
  money/       bigint minor units, allocation, parsing and formatting
  db/          the only code that imports pg or kysely; tenant transactions; repositories
  chain/       the ChainAdapter interface and its Stellar implementation; the only code that imports @stellar/stellar-sdk
  keys/        agent key storage and signers (decrypt in memory only)
  auth/        wallet sign in, sessions, API keys, scopes, rate limits
  tenancy/     principals, projects, members
  payouts/     payout service, status machine, legs, rails (wallet rail, partner rail slot)
  receipts/    issue, read, export, verify
  identity/    recipient wallet proof; Self later
  worker/      Graphile Worker runner, task list, cron schedule
  api/         Hono app for /v1, schemas, OpenAPI, error envelope, idempotency
  mcp/         MCP over stdio and HTTP; tools call the payouts and receipts services
  demo/        faucet, test recipients, recycler, the public demo mandate, the SDP rail; testnet only
  web/         static site, console and embed files
console/       Vite and React dashboard
embed/         Lit widget, built to /embed/v1/ujira-embed.js
db/migrations/ node-pg-migrate SQL files
```

`api`, `mcp` and `worker` call `payouts`, `receipts`, `tenancy`, `auth` and `identity`. Those call `db` and `chain`. `money` is imported by anything. Nothing outside `chain` branches on the network or imports a Stellar library; nothing outside `db` touches SQL.

## 7. Interfaces

### 7.1 Chain adapter

Kept to what the testnet product calls. It reuses the monorepo's names so that the full interface can return additively.

```ts
export const CHAIN_ADAPTER_VERSION = 1;
export type NetworkId = 'stellar:testnet' | 'stellar:pubnet';
export type Hex32 = string; // 64 lower case hex digits

export interface CallOptions {
  readonly signal: AbortSignal; // every call is bounded; default 10 s
  readonly correlationId: string; // the payout or request id, for logs
}

export interface SigningRequest {
  readonly network: NetworkId;
  readonly xdr: string; // unsigned transaction envelope, base64
  readonly signer: string; // the account that must sign
  readonly action: MandateAction['kind'];
  readonly summary: string; // what the wallet is about to sign, in words
  readonly expiresAt: string; // ISO 8601
}

export type MandateAction =
  | {
      kind: 'create';
      principal: string;
      agent: string;
      executor: string;
      approvers: readonly string[];
      approvalsRequired: number;
      limits: Limits;
      recipients: readonly AllowEntry[];
    }
  | { kind: 'fund'; from: string; amount: bigint }
  | { kind: 'allow_recipients'; entries: readonly AllowEntry[] }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'revoke' }
  | { kind: 'approve'; approver: string; payoutId: Hex32 }
  | { kind: 'reject'; approver: string; payoutId: Hex32 }
  | { kind: 'withdraw'; amount: bigint };

export interface PayoutIntent {
  readonly mandate: string; // contract address
  readonly payoutId: Hex32; // sha256 over the mandate and the task id, as the engine derives it today
  readonly taskRef: Hex32;
  readonly recipientRef: Hex32;
  readonly legs: readonly { readonly destination: string; readonly amount: bigint }[];
  readonly fee: bigint; // 0 on testnet
  readonly deadline: bigint; // unix seconds
}

export type ChainPayoutState =
  | { kind: 'absent' }
  | { kind: 'pending'; approvals: number }
  | { kind: 'approved' }
  | { kind: 'executed' }
  | { kind: 'rejected' }
  | { kind: 'cancelled' };

export type CheckResult = { ok: true } | { ok: false; specError: string }; // e.g. DAILY_CAP_EXCEEDED

export interface ChainAdapter {
  readonly version: typeof CHAIN_ADAPTER_VERSION;
  readonly network: NetworkId;
  health(o: CallOptions): Promise<{ ok: boolean; latestLedger: number }>;
  parseAccount(raw: string): string;
  readMandate(
    contract: string,
    o: CallOptions,
  ): Promise<{ config: MandateConfigView; state: MandateStateView }>;
  prepareMandateAction(
    contract: string | null,
    action: MandateAction,
    o: CallOptions,
  ): Promise<SigningRequest>;
  submitSigned(
    signedXdr: string,
    expected: SigningRequest,
    o: CallOptions,
  ): Promise<{ txHash: string }>;
  sponsorFee(signedXdr: string, principal: string, o: CallOptions): Promise<string>; // fee bump envelope
  checkPayout(intent: PayoutIntent, agent: string, o: CallOptions): Promise<CheckResult>; // simulation only
  requestPayout(intent: PayoutIntent, agent: TxSigner, o: CallOptions): Promise<{ txHash: string }>;
  executePayout(
    contract: string,
    payoutId: Hex32,
    executor: TxSigner,
    o: CallOptions,
  ): Promise<{ txHash: string }>;
  payoutState(contract: string, payoutId: Hex32, o: CallOptions): Promise<ChainPayoutState>;
  transaction(
    txHash: string,
    o: CallOptions,
  ): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; ledger?: number }>;
  checkDestination(
    account: string,
    asset: string,
    o: CallOptions,
  ): Promise<
    | { receivable: true }
    | { receivable: false; reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO' }
  >;
  walletProofMessage(p: {
    purpose: 'sign_in' | 'recipient_wallet';
    address: string;
    origin: string;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
  }): string;
  verifyWalletProof(address: string, message: string, signatureBase64: string): boolean; // SEP-53
  receiptRef(txHash: string, eventIndex: number): string; // ujira:tx:v1:stellar:testnet:<hash>:<index>
}
```

`Limits`, `MandateConfigView`, `MandateStateView`, `AllowEntry` and `TxSigner` are the types the engine already has. Errors are one class, `ChainError`, with `code` in `TIMEOUT`, `UNAVAILABLE`, `INVALID_ADDRESS`, `CONTRACT_REFUSED` (with `specError`), `TX_FAILED`, `SIGNATURE_INVALID`, `SIGNING_REQUEST_MISMATCH`. `submitSigned` refuses any envelope whose operations, source, contract or arguments differ from the `SigningRequest` it was built from (the console's transaction allowlist moves here).

### 7.2 Rails

The existing `PayoutRail` stays. Its names become rail ids: `stellar.wallet` (today `usdc`) is the only product rail; `demo.sdp` lives in `src/demo`. A partner rail implements the same interface with `kind: 'partner'` and is enabled per network in the `rails` config table. Rail choice is config: the recipient's verified methods, filtered by the rails enabled for the network. No enabled rail for a recipient means the payout is `blocked` with `RECIPIENT_HAS_NO_METHOD`. A method counts only when the recipient proved the wallet with a signature or the owner added it through the API (`payout_methods.added_by`); one saved through an embed token and not yet proven is never paid, and the database refuses a leg that names one (UJ014). A payout goes to the oldest method that counts. A recipient holds at most 5 methods (UJ013), so a leaked embed token cannot fill the table. Rows from before `added_by` count as the owner's when they were written in the transaction that created their recipient, which is how the owner's API adds them, and as the recipient's otherwise.

### 7.3 Payout states and legs

Wire status names are the monorepo's, so a later port adds states without renaming any.

| From               | To                                                           |
| ------------------ | ------------------------------------------------------------ |
| `queued`           | `submitting`, `blocked`, `failed`                            |
| `submitting`       | `pending_approval`, `approved`, `blocked`, `needs_attention` |
| `pending_approval` | `approved`, `rejected`, `cancelled`                          |
| `approved`         | `settling`                                                   |
| `settling`         | `paid`, `needs_attention`                                    |
| `needs_attention`  | `submitting`, `settling`, `paid`, `failed`                   |

Terminal: `paid`, `blocked`, `rejected`, `cancelled`, `failed`. `partly_paid` is reserved for split payouts. The table is data (`ujira.status_transitions`) and a trigger refuses any other update. A payout has one or more legs from day one; a wallet payout has one. Leg amounts sum exactly to the payout total, with any remainder on the first leg. Mandate checks run on the total.

### 7.4 Public API `/v1`

Authentication: `Authorization: Bearer ujk_test_...` (the ported token format, scoped to one project) or the `ujira_session` cookie plus `Ujira-Project: <uuid>`. Session writes also need the `Origin` to be the app origin. Every response carries `Ujira-Request-Id`. Bodies are JSON, at most 64 KB, validated by strict zod schemas.

Amounts on the wire are token amounts, the ported shape:

```json
{ "amount": "25000000", "asset": "USDC", "network": "stellar:testnet", "scale": 7 }
```

| Route                                                                                                      | Auth                                                        | Notes                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/auth/challenge`                                                                                  | none                                                        | `{ address }` to `{ challengeId, message, expiresAt }`; 10 minute single use challenge                                                                                                                                                   |
| `POST /v1/auth/session`                                                                                    | none                                                        | `{ challengeId, address, signature }`; sets the cookie; returns the member and their principals                                                                                                                                          |
| `DELETE /v1/auth/session`, `GET /v1/me`                                                                    | session                                                     |                                                                                                                                                                                                                                          |
| `POST /v1/principals`, `GET /v1/projects`, `POST /v1/projects`                                             | session                                                     | creating a principal creates its first project and makes the caller owner                                                                                                                                                                |
| `POST /v1/api-keys`, `GET /v1/api-keys`, `DELETE /v1/api-keys/{id}`                                        | session, owner or admin                                     | the secret is returned once                                                                                                                                                                                                              |
| `POST /v1/mandates/prepare`                                                                                | session                                                     | builds the factory call naming the project's agent key and the UJIRA executor; returns a `SigningRequest`                                                                                                                                |
| `POST /v1/mandates/import`                                                                                 | session                                                     | `{ contractId }`; accepted only if the chain names the member's wallet as principal and the project's key as agent                                                                                                                       |
| `GET /v1/mandates`, `GET /v1/mandates/{id}`                                                                | both, `mandates:read`                                       | chain config and state, balance, committed, deposit address                                                                                                                                                                              |
| `POST /v1/mandates/{id}/actions`                                                                           | session                                                     | `MandateAction` to `SigningRequest`                                                                                                                                                                                                      |
| `POST /v1/signing/submit`                                                                                  | session                                                     | `{ signingRequestId, xdr }`; fee bumped, relayed, recorded                                                                                                                                                                               |
| `POST /v1/recipients`, `GET /v1/recipients`, `GET /v1/recipients/{id}`                                     | both, `recipients:*`                                        | label, optional Stellar address; adding one returns an `allow_recipients` signing request                                                                                                                                                |
| `POST /v1/payouts/quote`                                                                                   | key, `payouts:read`                                         | `{ allowed, approval_required, blocked }` with the spec error name                                                                                                                                                                       |
| `POST /v1/payouts`                                                                                         | key or session, `payouts:write`, `Idempotency-Key` required | 202 with the payout                                                                                                                                                                                                                      |
| `POST /v1/payouts/batch`                                                                                   | key or session, `payouts:write`, `Idempotency-Key` required | up to 100 payouts on one mandate; 202 with the batch and its payouts in item order (section 27)                                                                                                                                          |
| `GET /v1/payouts`, `GET /v1/payouts/{id}`                                                                  | both, `payouts:read`                                        | cursor pages, filters `status`, `mandateId`, `recipientId`, `createdFrom`, `createdTo`                                                                                                                                                   |
| `GET /v1/approvals`                                                                                        | session                                                     | payouts in `pending_approval`; approving is a wallet signed mandate action                                                                                                                                                               |
| `GET /v1/receipts`, `GET /v1/receipts/{id}`, `GET /v1/receipts/export.csv`, `GET /v1/receipts/{id}/verify` | both, `payouts:read`                                        |                                                                                                                                                                                                                                          |
| `POST /v1/embed/sessions`, `GET /v1/embed/sessions`, `DELETE /v1/embed/sessions/{id}`                      | both, `recipients:*`                                        | short lived recipient token for the widget, 30 minutes by default, shown once and stored as a hash; never replayed                                                                                                                       |
| `GET /v1/embed/origins`, `PUT /v1/embed/origins`                                                           | both, `recipients:*`                                        | the project's own pages the widget may run on; the hosted invite page always may                                                                                                                                                         |
| `GET /v1/embed/onboarding`, `POST /v1/embed/recipients/{id}/methods`                                       | embed token, from an allowed page                           | the widget's own routes, for the token's one recipient                                                                                                                                                                                   |
| `POST /v1/embed/recipients/{id}/methods/{methodId}/wallet-challenges`, `POST .../wallet-proofs`            | embed token, from an allowed page                           | a one try SEP-53 message, then its proof; marks the method verified once with an audit entry, and prepares the mandate's `allow_recipients` for the owner. A good proof for a wallet that cannot receive yet may be sent again for a day |
| `GET /v1/stats/overview`                                                                                   | session                                                     | paid this period, counts by status, approvals waiting                                                                                                                                                                                    |
| `GET /v1/openapi.json`, `GET /healthz`                                                                     | none                                                        |                                                                                                                                                                                                                                          |

Create a payout:

```json
POST /v1/payouts
Idempotency-Key: 7c1d0b2e-run-42
{
  "mandateId": "0b8f...uuid",
  "recipientId": "5a1e...uuid",
  "amount": { "amount": "25000000", "asset": "USDC", "network": "stellar:testnet", "scale": 7 },
  "taskId": "task-42",
  "metadata": { "batch": "week-48" }
}
```

The response is `202` with `{ "payout": PayoutDetail }`. `PayoutDetail` has `id`, `principalId`, `projectId`, `mandate { id, contractId }`, `recipient { id, label }`, `taskId`, `amount`, `fee`, `status`, `blockedBy` (spec error name or null), `legs [{ index, method, destination (masked), amount, status, txHash }]`, `onChainPayoutId`, `requestTxHash`, `receiptId`, `createdAt`, `updatedAt`, `settledAt`. Metadata holds at most 16 keys of 256 characters and is never shown to recipients.

Reading payouts back (2026-11-27). `GET /v1/payouts` is newest first on `(createdAt, id)`; `status` is a comma list of codes, `createdFrom` is inclusive and `createdTo` exclusive, and an unknown filter or value is `INVALID_REQUEST`. `limit` may ask for up to 200; a page holds at most 100 and `nextCursor` carries on. Each list's cursor names its list, so one handed to the other is refused. `GET /v1/payouts/{id}` adds `timeline`: the steps the record proves, each with its time where one is kept. `GET /v1/approvals` lists `pending_approval` oldest first and adds `budgetLeft`, the total budget less what is spent and committed as the chain reports it, or null when the chain does not answer within one deadline for the page; the queue still loads, and the contract checks the budget again when the approver signs. A leg's `status` is the leg's own (`planned`, `submitted`, `settled`, `failed`, `cancelled`), not the payout's. Metadata is never sent back by these routes.

Errors share one envelope: `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`.

| Code                                                  | Status   | When                                                                                                                                   |
| ----------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_REQUEST`                                     | 400      | schema failure; `details` names paths, never values                                                                                    |
| `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`         | 413, 415 |                                                                                                                                        |
| `TOKEN_MALFORMED`, `TOKEN_INVALID`, `SESSION_INVALID` | 401      |                                                                                                                                        |
| `TOKEN_ENVIRONMENT_MISMATCH`                          | 401      | a `ujk_live_` key on testnet, or a `ujk_test_` key on mainnet                                                                          |
| `FORBIDDEN`, `ORIGIN_NOT_ALLOWED`                     | 403      | missing scope or role, cross site write                                                                                                |
| `NOT_FOUND`                                           | 404      | also for rows of another tenant                                                                                                        |
| `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_INVALID` | 400      |                                                                                                                                        |
| `IDEMPOTENCY_KEY_REUSED`                              | 422      | same key, different body                                                                                                               |
| `DESTINATION_INVALID`                                 | 422      | a wallet the widget sent cannot be paid; `reason` says why                                                                             |
| `WALLET_PROOF_INVALID`, `WALLET_PROOF_EXPIRED`        | 422      | the proof did not hold, or its challenge is spent or lapsed; `reason` says which                                                       |
| `DESTINATION_NOT_RECEIVABLE`                          | 422      | a proven wallet cannot receive yet, such as `NO_TRUSTLINE`; the same proof may be sent again                                           |
| `IDEMPOTENCY_IN_PROGRESS`                             | 409      | same key while the first request runs                                                                                                  |
| `TASK_ID_REUSED`                                      | 409      | same task on the same mandate under another key                                                                                        |
| `API_KEY_LIMIT_REACHED`                               | 409      | the project already holds 20 active keys                                                                                               |
| `PRINCIPAL_LIMIT_REACHED`                             | 409      | the wallet already owns as many principals as one wallet may, 3 by default                                                             |
| `PROJECT_LIMIT_REACHED`                               | 409      | the principal already has as many projects as it may, 10 by default, Main included                                                     |
| `PAYOUT_METHOD_LIMIT_REACHED`                         | 409      | the recipient already holds 5 payout methods, the most one may; a wallet saved before answers as it did                                |
| `RECIPIENT_LABEL_TAKEN`                               | 409      | a recipient on the mandate has that label, any case                                                                                    |
| `MANDATE_REFUSED`                                     | 409      | the mandate refuses the change; `details` names why                                                                                    |
| `MANDATE_PRINCIPAL_MISMATCH`                          | 403      | import: the chain names another wallet as principal                                                                                    |
| `AGENT_KEY_MISSING`                                   | 409      | the project has no agent key on this network yet                                                                                       |
| `MANDATE_TAKEN`                                       | 409      | the contract is attached to another project                                                                                            |
| `SIGNING_REQUEST_USED`                                | 409      | the chain already took a transaction for it                                                                                            |
| `SIGNING_REQUEST_EXPIRED`                             | 410      | the signing window closed; prepare it again                                                                                            |
| `MANDATE_AGENT_MISMATCH`                              | 422      | import: not this project's agent and UJIRA executor                                                                                    |
| `RECIPIENT_MODE_UNSUPPORTED`                          | 422      | attested only recipients, refused at prepare                                                                                           |
| `SIGNING_REQUEST_MISMATCH`, `SIGNATURE_INVALID`       | 422      | the signed envelope is not the one prepared                                                                                            |
| `CONTRACT_REFUSED`, `TX_FAILED`                       | 422      | the chain refused it; `details` names the spec error                                                                                   |
| `RATE_LIMITED`                                        | 429      | with `Retry-After`; a fee sponsor cap adds `reason`, `FEE_SPONSOR_PRINCIPAL_CAP`, `FEE_SPONSOR_MEMBER_CAP` or `FEE_SPONSOR_GLOBAL_CAP` |
| `CHAIN_UNAVAILABLE`, `DB_UNAVAILABLE`                 | 503      |                                                                                                                                        |
| `INTERNAL`                                            | 500      |                                                                                                                                        |

A payout the mandate refuses is not an error: it is created with status `blocked` and the spec error name, so the caller has a record and a receipt of the refusal.

Versioning: `/v1` only grows. New fields are optional, new enum values are announced in the changelog first, and clients must ignore unknown fields. A breaking change is `/v2`, run beside `/v1`.

### 7.5 MCP

`POST /v1/mcp` takes a project API key and serves `quote_payout`, `request_payout`, `payout_status` and `list_receipts`, which call the same services as `/v1`, so the rules and the idempotency are the same. The task id is the idempotency key for `request_payout`. The public demo at `/mcp` and `/m/<mandate>/mcp` keeps working for existing connectors and moves to `src/demo`.

### 7.6 Worker jobs

| Task                | Queue                | What it does                                                                                             |
| ------------------- | -------------------- | -------------------------------------------------------------------------------------------------------- |
| `payout.advance`    | `agent:<project id>` | reads the chain first, then requests the payout or records approval, rejection, block or lapse           |
| `payout.execute`    | `executor`           | executes an approved payout, records the leg transaction, moves to `paid`                                |
| `receipt.issue`     | none                 | writes the receipt of a terminal payout once                                                             |
| `payouts.reconcile` | cron every 2 minutes | finds payouts stuck past their deadline, compares with the chain, fixes drift or marks `needs_attention` |
| `maintenance.prune` | cron daily           | expired challenges, sessions, idempotency keys and refilled rate limit buckets                           |

Every job payload is `{ principalId, projectId, payoutId }` and runs inside a tenant transaction. Job keys are `payout:<id>:<task>`, so a duplicate enqueue collapses. A Graphile queue runs one job at a time, which keeps one signing key from racing its own sequence number. Jobs retry with backoff up to 10 attempts; the last failure moves the payout to `needs_attention` and logs `event=payout_dead_letter`.

### 7.7 Config keys (new)

| Key                                                                                                                                                      | Meaning                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `UJIRA_ROLES`                                                                                                                                            | `web`, `worker` or `web,worker`                                                |
| `UJIRA_DB_APP_URL`                                                                                                                                       | app login through the transaction pooler                                       |
| `UJIRA_DB_WORKER_URL`                                                                                                                                    | worker login through the session pooler (LISTEN needs it)                      |
| `UJIRA_DB_MIGRATOR_URL`                                                                                                                                  | migrator login through the session pooler                                      |
| `UJIRA_DB_POOL_SIZE`                                                                                                                                     | per process, default 5                                                         |
| `UJIRA_STORE`                                                                                                                                            | `file` or `postgres`, for the cutover only                                     |
| `UJIRA_KEY_ENCRYPTION_KEY`                                                                                                                               | 32 bytes, base64; encrypts agent keys and personal data                        |
| `UJIRA_EXECUTOR_SECRET`                                                                                                                                  | existing; the shared executor                                                  |
| `UJIRA_FEE_SPONSOR_SECRET`, `UJIRA_FEE_SPONSOR_DAILY_CAP`                                                                                                | fee bump account and its per principal daily cap in stroops                    |
| `UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP`, `UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP`                                                                               | daily caps per member across principals, and for the whole service, in stroops |
| `UJIRA_MAX_PRINCIPALS_PER_MEMBER`, `UJIRA_MAX_PROJECTS_PER_PRINCIPAL`                                                                                    | how many principals one wallet may own, and projects one principal may have    |
| `UJIRA_DEMO_FEATURES`                                                                                                                                    | `on` enables `src/demo`; refused unless `UJIRA_NETWORK=testnet`                |
| `UJIRA_WORKER_CONCURRENCY`                                                                                                                               | default 4                                                                      |
| `UJIRA_BACKUP_S3_ENDPOINT`, `UJIRA_BACKUP_S3_BUCKET`, `UJIRA_BACKUP_S3_ACCESS_KEY_ID`, `UJIRA_BACKUP_S3_SECRET_ACCESS_KEY`, `UJIRA_BACKUP_AGE_RECIPIENT` | off site backup target and the public key backups are encrypted to             |

## 8. Data rules and how they are enforced

### 8.1 Money is integer minor units

- Database: every amount column uses the ported `ujira.amount` domain (numeric, scale 0, inside i128) next to its asset and scale, with foreign keys to the reference tables of assets and scales.
- Code: `bigint` only. The ported money mapper turns `numeric` into `bigint` on read. Lint refuses `parseFloat`, `Number(` and `Math.round` in `src/money`, `src/payouts`, `src/receipts`, `src/api` and `src/db`.
- Wire: decimal strings of minor units with explicit `asset`, `network` and `scale`. Display formatting happens only in the console and the receipt views, from one formatter.
- Tests: property tests for parsing, formatting and leg allocation (the sum always equals the total).

### 8.2 Idempotency is a unique constraint

| Layer    | Constraint                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| HTTP     | `idempotency_keys` unique on `(principal_id, project_id, idempotency_key)` with the request hash; a replay returns the stored response, a different body is `IDEMPOTENCY_KEY_REUSED` |
| Business | `payouts` unique on `(principal_id, project_id, mandate_id, task_id)`                                                                                                                |
| Chain    | `payouts` unique on `(mandate_id, onchain_payout_id)`; the payout id is derived from the mandate and the task, and the contract refuses an id twice                                  |
| Legs     | `payout_legs` unique on `(payout_id, leg_index)` and on `leg_key`, derived from the payout key                                                                                       |
| Receipts | `receipts` unique on `payout_id`                                                                                                                                                     |
| Jobs     | Graphile job keys; every handler reads chain state before acting                                                                                                                     |

The payout row and its first job are written in one transaction, before any chain call. No transaction is sent for a payout that is not in the database.

### 8.3 Tenant isolation

- Every tenant table has `principal_id` and `project_id`, composite foreign keys `(principal_id, project_id, id)` to its parents, and forced row level security through the ported `apply_tenant_policies`.
- The app connects as `ujira_app`, which has no `BYPASSRLS` and owns nothing. Tenant settings are transaction local and travel with `BEGIN` (the ported `tenant.ts`); a session level setting is refused.
- A catalog test fails if any table in schema `ujira` lacks the columns, the forced policies or the composite key, except an explicit list of reference tables.
- A cross tenant suite creates two principals with two projects each and asserts that every repository read returns nothing and every write is refused across them.
- API keys belong to one project. Sessions name the project in a header and are checked against membership on every request.
- Per project agent keys make the chain refuse a payout request on another project's mandate.
- Lint: `pg` and `kysely` only in `src/db`; `@stellar/stellar-sdk` only in `src/chain` and `src/demo`.

### 8.4 Keys and secrets

Agent secrets are encrypted with AES-256-GCM under `UJIRA_KEY_ENCRYPTION_KEY`, with the project id as associated data, and decrypted only inside a signer. Session tokens and API key secrets are stored as SHA-256 hashes. No secret, signature, session token or personal field is logged. The executor and fee sponsor secrets live in the host's environment only.

### 8.5 Retention

| Data                               | Kept                                                |
| ---------------------------------- | --------------------------------------------------- |
| Sign in challenges                 | 10 minutes, pruned daily                            |
| Sessions                           | 30 days idle, 90 days absolute                      |
| Idempotency keys                   | 7 days                                              |
| Payouts, legs, receipts, audit log | not deleted; append only where money moved          |
| Recipient labels and emails        | encrypted; erasure rules are settled before mainnet |
| Backups                            | 30 days                                             |

## 9. Migrating the JSON stores

1. The registry and the receipt log move behind two ports, `RegistryStore` and `ReceiptStore`, with the file implementation that exists today and a Postgres one. `UJIRA_STORE` picks one.
2. `scripts/import-file-stores.ts` reads `console-registry.json`, `receipts.json` and `test-wallets.json`. Each principal wallet in the registry becomes a principal with a default project and that wallet as owner, so the person sees their mandates after signing in. Mandates, recipients and receipts follow under that tenant. Receipts of the public demo mandate go to a "UJIRA public demo" principal. Test wallet secrets go to the demo schema, encrypted. Faucet claims go to the demo schema.
3. The import is idempotent (upserts on natural keys), has `--dry-run`, and prints counts per table, which must match the counts read from the files.
4. Cutover: deploy with Postgres reachable and `UJIRA_STORE=file`, run the import, compare counts, set `UJIRA_STORE=postgres`. The files stay read only on the volume for 30 days, then are deleted.
5. Mandates created through the old console name the shared agent key. They keep working through it until their principal creates a new mandate, which names the project key. The shared key is retired when no imported mandate is active.

## 10. Failure modes

| Failure                                             | Behaviour                                                                                                                                                                                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RPC timeout or outage                               | Every chain call has a 10 s bound. Jobs retry with backoff; payouts stay `queued` or `submitting`; `/healthz` reports the chain degraded; `/v1` still accepts payouts (202).                                                            |
| Process restart mid payout                          | Graphile releases the job; the retry reads the chain first. A request that landed is not requested again, an execution that landed is recorded, never repeated.                                                                         |
| Request landed, execute failed                      | The engine's existing partial settlement path: the payout stays `settling` and the next attempt resumes from the chain.                                                                                                                 |
| Duplicate client retry                              | HTTP replay from `idempotency_keys`; the business key and the chain refuse a second payout.                                                                                                                                             |
| Two workers on one key                              | One Graphile queue per agent key and one for the executor.                                                                                                                                                                              |
| Database down                                       | `/v1` answers 503 `DB_UNAVAILABLE`; the worker stops taking jobs; nothing is sent on chain without a row.                                                                                                                               |
| Overload                                            | Per key and per address token buckets in Postgres (ported); 429 with `Retry-After`; bounded worker concurrency; pool exhaustion answers 503.                                                                                            |
| Bad input                                           | Strict schemas, 64 KB bodies, account and contract addresses parsed by the adapter, metadata bounded.                                                                                                                                   |
| Mandate paused, revoked, expired or out of budget   | The quote and the contract say so; the payout is `blocked` with the spec error name and a receipt.                                                                                                                                      |
| Approval never arrives                              | The mandate's payout TTL lapses it, which releases its committed funds; reconcile cancels the lapsed payout with the executor, which the contract allows for a lapsed payout, and moves it to `cancelled`. The agent key never cancels. |
| Recipient cannot receive (no account, no trustline) | The destination check blocks before the request; reconcile marks `needs_attention` if it changes later.                                                                                                                                 |
| No rail for the recipient                           | `blocked` with `RECIPIENT_HAS_NO_METHOD`. With one rail there is no fallback; a partner rail later becomes the second.                                                                                                                  |
| Executor or fee sponsor low on XLM                  | Alert log line below a threshold; jobs fail and retry rather than skip.                                                                                                                                                                 |
| One wallet fanning out to drain the sponsor         | Caps on principals per wallet and projects per principal, and daily sponsor caps per principal, per member and for the service, all counted under locks in Postgres (section 20).                                                       |
| A partner rail down                                 | Not in this build; the rail interface reports health so routing can skip it.                                                                                                                                                            |

## 11. Test strategy

- Unit tests with vitest for every module, with the existing fake RPC for the engine and the adapter.
- Database tests on a real Postgres through testcontainers (the ported harness): migrations up and down from empty, the catalog test, the cross tenant suite, transition triggers, every unique constraint.
- Property tests (fast-check) for money and leg allocation.
- Worker tests with a real Graphile Worker against the test database: restart mid job, duplicate enqueue, dead letter.
- API tests against the generated OpenAPI: every route, every error code, idempotency replays, concurrent identical requests.
- Console tests with Testing Library; Playwright flows in CI only.
- A testnet end to end run (sign in, key, mandate, payout, receipt) nightly in CI once its secrets exist, and before each release.
- Coverage holds at least 85 percent overall and 95 percent for money, payouts, auth and keys.

## 12. Rollout and rollback

- Week 1: persistence foundation, adapter interface, `/v1` scaffold, sign in library, widget port, run roles. Nothing user visible changes.
- Week 2: sign in, projects, keys, mandates and payouts on Postgres behind `UJIRA_STORE`; import rehearsed on a copy.
- Week 3: worker, receipts, dashboard on `/v1`, embed, backups, cutover on testnet.
- Week 4: restore drill, security review of auth, tenancy, keys and signing, fixes, launch.
- Each migration is expand and contract with a down migration. Rollback is a redeploy of the previous image; before the cutover, `UJIRA_STORE=file` returns to the files. After product writes begin, rollback of data is a restore.

## 13. Evidence

| Claim                                                                                                                                                 | Kind                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| This repository serves the site, `/app`, `/api` and `/mcp` at ujira.co and its console end to end run passed on testnet (`evidence/console-e2e.json`) | measured                                                                                                                    |
| The engine has paid testnet payouts with blocks and approvals through the deployed mandate (`evidence/testnet-run.json`)                              | measured                                                                                                                    |
| The monorepo has 71 migrations, 120 database source files and 104 database test files on its development branch                                       | measured (counted)                                                                                                          |
| A session level setting leaks to another client through the Supabase transaction pooler, so tenant settings must be transaction local                 | measured, monorepo Supabase spike                                                                                           |
| LISTEN is not delivered through the transaction pooler and is through the session pooler                                                              | measured, same spike                                                                                                        |
| The tenant context costs one round trip when sent with BEGIN, so the database must sit in the same region as the app                                  | measured, same spike                                                                                                        |
| The Supabase direct host is IPv6 only; the shared pooler resolves over IPv4                                                                           | measured (DNS), same spike                                                                                                  |
| Railway reaches the Supabase poolers over IPv4                                                                                                        | assumed; spike issue in the infra track                                                                                     |
| Freighter and Albedo produce SEP-53 signatures our verifier accepts                                                                                   | assumed; spike issue in the auth track                                                                                      |
| One executor key serialised in one queue gives about ten payouts a minute                                                                             | assumed (one transaction per ledger of about five seconds, plus waits); enough for testnet, channel accounts before mainnet |
| Graphile Worker job keys collapse duplicate jobs, and named queues run one job at a time                                                              | referenced, Graphile Worker documentation                                                                                   |

## 14. Why the rejected options lost

- Finishing the monorepo (2.1 B) loses on time: its critical pieces are large unmerged stacks for features outside this window, and it has never been deployed.
- A third repository (2.1 C) costs both migrations at once.
- JSON files (2.2 A) cannot carry unique constraints, tenant policies or backups.
- Porting all migrations (2.2 B) imports invariants that need the monorepo worker, indexer and fee stack.
- Next.js (2.3 B) adds a runtime and a look the owner rejected.
- A hand written `/v1` (2.4 B) rewrites middleware we already have.
- Render now (2.5 B) is a migration with no gain before launch.
- Email and TOTP (2.6 B) and passkeys (2.6 C) are larger than wallet sign in and not needed to launch on testnet.
- A shared agent key (2.7 A) leaves isolation to application code alone.
- A separate worker service now (2.8 B) costs money before load needs it.

## 15. Consequences and reversibility

- The public repository now holds the product. Secrets never enter it; the CI secret scan covers the full history.
- The monorepo pull requests stop. Each is ported into an issue here, closed as superseded, or kept for later, case by case.
- `@ujira/mcp` on npm is not published again from this package until it is a thin client of `/v1`; today's package keeps working.
- Reversible: hosting (one Dockerfile), the dashboard (an API client), the worker placement (a role flag), sign in methods (additive). Hard to reverse: the database schema and the tenancy model, which is why they are ported rather than invented.

## 16. Confidence and what makes us revisit

Confidence: medium high on the base and the persistence design, medium on the timeline.

Revisit when:

- the Railway to Supabase spike fails or the tenant transaction round trip from Railway exceeds 20 ms p50: move the database or the app so they share a region;
- either wallet cannot sign SEP-53 messages: add email sign in earlier;
- payout throughput needs more than one executor transaction per ledger: bring channel accounts forward;
- a partner rail arrives: extend 7.2 and the receipts, additively;
- the owner does not approve the licence change for ported code: keep the ported modules in a private repository and consume them as a package.

## 17. Amendment, 2026-11-27: the database host is Render Postgres

The engineer chose Render Postgres for the product database in place of Supabase, and the CEO approved the spend. One `basic_256mb` instance in Render's Virginia region, the same metro as the Railway service, with Render's PgBouncer in transaction mode on port 6432. What changes:

- The app connects through PgBouncer on 6432; the worker and the migrator connect directly on 5432. Section 7.7's "transaction pooler" and "session pooler" read as PgBouncer and the direct connection.
- TLS is pinned to the Let's Encrypt roots Render's certificates chain to, instead of the Supabase CA.
- Render keeps 3 to 7 days of point in time recovery. The 30 days in 8.5 come from the off site backup job.
- The revisit signal in section 16 now reads "the Railway to Render spike".

The measurements and the open items are in `docs/spikes/render-postgres.md`.

## 18. Amendment, 2026-11-29: one cron task per retention prune, hourly

Section 7.6 planned one daily `maintenance.prune` over every table. The prunes ship instead as one task per table, each hourly at its own minute: `auth_challenges.prune` (7), `wallet_challenges.prune` (17), `sessions.prune` (27), `rate_limit_buckets.prune` (32), `security_events.prune` (37), `embed_sessions.prune` (47) and `idempotency_keys.prune` (57). Each runs on its own queue with one attempt per tick and no catch-up, like `payouts.reconcile`, removes in batches (1000 rows, 10000 for the rate limit buckets) for at most 100 batches a run, and beats its own heartbeat, which `/healthz/deep` reports stale after three hours.

- Why per table: a failure or a slow delete in one table neither holds back nor hides the others, and each has its own heartbeat and log event, so a stopped prune is seen by name.
- Why hourly: small, short deletes rather than one large daily one, and a day's backlog after an outage clears in a single run. The retention windows are set in the database functions, not by the schedule, so a missed run only lets rows wait an hour longer.
- Idempotency keys and rate limit buckets had no prune function. Migration 037 adds one for each, owned by `ujira_retention`, whose row policies already confine it to rows past their window. A bucket stores no capacity, so it is removed once no request has touched it for two days: the slowest refill the server allows (100000 tokens at 1 a second) takes under 28 hours, and a full bucket answers exactly as a missing one, which the next request recreates full. The bucket table gets no index on age, since every request moves `refilled_at`; the prune reads it in larger batches instead.
- The security events prune existed but only `ujira_retention`, which cannot log in, could call it. The worker may now call it too, as it may every other prune.
- Reversible: a task is removed from the schedule in code, and migration 037 rolls back cleanly; the functions stay callable by the worker alone.

## 19. Amendment, 2026-11-29: the old console once sign in is on

The console's `/api` and its per mandate MCP at `/m/<mandate>/mcp` were built with no login, so anyone who knew a contract id could request payouts signed by the shared agent key, and read every recipient's name and address. With `UJIRA_SIGN_IN=on`:

- A payout request on a console mandate, through `POST /api/mandates/<id>/agent/request` or `request_payout` on its MCP URL, runs only for a session that may act for the mandate: the wallet that owns it on chain, signed in, or a member of the project the store filed it under whose role may write. Anyone else gets 403 `not_owner` from the API and a `forbidden` tool error over MCP, before the mandate's hourly payout limit is touched.
- Recipient names, full addresses and the list of a wallet's mandates follow the same rule for reading. Others see masked addresses and no names, an empty list, and an engine that cannot resolve names.
- The session is the `/v1` one, checked by the same sign in service. A write that names another site's Origin is never the owner's. The cookie keeps its `/v1` path, so a browser does not send it to `/api`; the signed in dashboard reads `/v1` (`VITE_V1_SCREENS=all` in the image), and the old routes answer in full only to a client that sends the cookie itself.
- The public demo mandate is unchanged and open to everyone.

Under decision 10, the SDP rail and its distribution account are for the public demo mandate only: a console mandate's allowlist never gets the distribution account, and its engine has no SDP rail, sign in on or off. Mandates that already allowlisted the account keep that entry on chain; nothing pays through it.

## 20. Amendment, 2026-11-29: caps past one tenant, and agent keys on first use

A security review found that one free wallet could sign in, make principals and projects without limit, and draw a fresh 5 XLM daily fee allowance with each principal until the fee sponsor was empty, and that every new project called friendbot inside the request. What changes:

- A wallet may own at most `UJIRA_MAX_PRINCIPALS_PER_MEMBER` principals (3 by default) and a principal may have at most `UJIRA_MAX_PROJECTS_PER_PRINCIPAL` projects (10 by default, Main included). Past either, `POST /v1/principals` answers `PRINCIPAL_LIMIT_REACHED` and `POST /v1/projects` answers `PROJECT_LIMIT_REACHED`, both 409, and nothing is written. Only principals the wallet owns count, not ones it was added to. Each count runs in the same transaction as the write, after an advisory lock on the owner wallet or the principal, so racing creates are counted one after another. A project context sees only its own project, so the project count comes from `ujira.principal_project_count()`, a definer function that counts the context's principal and nothing else.
- The fee sponsor keeps its per principal daily cap and adds two: per member, across every principal the signed in wallet sends for (`UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP`, 10 XLM by default), and for the whole service (`UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP`, 100 XLM by default). The two totals live in sealed tables, `fee_sponsor_member_days` and `fee_sponsor_global_days`, reachable only through functions owned by `ujira_fn_caps`. A reservation locks the principal's day, then the member's and the service's through `ujira.fee_sponsor_shared_lock`, in the same transaction as today; a trigger on `fee_sponsorships` moves the two totals whenever a sponsorship is reserved, settled or released, so the app cannot move them any other way. Every path takes the three locks in the same order, so the caps hold under races and cannot deadlock. A sponsorship names the member it charges, by a key that carries its principal. A refusal is `429 RATE_LIMITED` with `Retry-After` and a `reason` naming the cap.
- Making a principal or a project no longer makes its agent key. The key is made and funded the first time a mandate needs it, at `POST /v1/mandates/prepare` or import, which already provisioned a missing key. Creating a project now does no work outside the database.

Trade off: the service wide total is one row per day that every reservation locks for the length of a short transaction. That is fine at testnet volume and is the first thing to shard, by spreading the day over a fixed number of rows, if reservations ever queue on it.

## 21. Amendment, 2026-11-30: no fee bump outside `submitSigned`

Section 7.1 listed `sponsorFee`, which fee bumped any signed envelope whose source was the principal: no signing request it had to match, no budget charged, and a bump fee that followed whatever inner fee the caller chose. Nothing called it, so it is removed from the interface and the Stellar adapter rather than gated. The fee sponsor now signs in one place only, `submitSigned`, after the envelope matched its signing request and the fee was reserved against the sponsor budget. A future need for sponsorship goes through that path, so it inherits both checks.

## 22. Amendment, 2026-11-30: the wallet challenge prune gets a role of its own

The wallet challenge prune ran as `ujira_fn_tokens`, which also reads every tenant's API token hashes and embed sessions, so a flaw in the prune would have reached all of them. Migration 041 hands `ujira.wallet_challenges_delete_expired` to `ujira_fn_wallet_prune`, a role that cannot log in and holds only delete on `wallet_challenges` and select on the three columns that find a lapsed challenge. Its policies, like the retention role's, show it only challenges that never proved a destination and lapsed more than two days ago, so even a wrong condition in the function could not reach a live challenge or a proof. `ujira_fn_tokens` keeps nothing on the table. The worker still calls the function on the same schedule. Reversible: migration 041 rolls back to the old owner and policies; the role stays, as roles are shared by every database on the server.

## 23. Amendment, 2026-12-03: the embed session prune gets a role of its own

The embed session prune still ran as `ujira_fn_tokens`, which also reads every tenant's API token hashes. Migration 042 hands `ujira.embed_sessions_delete_expired` to `ujira_fn_embed_prune`, a role that cannot log in and holds only delete on `embed_sessions` and select on `id`, `revoked_at` and `expires_at`, the three columns that find a session a week past its end. Its policies show it only sessions that lapsed or were revoked more than seven days ago, so even a wrong condition in the function could not reach a live session. `ujira_fn_tokens` keeps the read and the policy its token lookup needs and loses the delete and the prune policy. The bootstrap login never becomes the new role: it grants it to `ujira_owner`, with SET on Postgres 16 and later, and `ujira_owner` hands the function over, so the migration runs as Render's default user. The worker still calls the function on the same schedule. Reversible: migration 042 rolls back to the old owner, policy and grant; the role stays, as roles are shared by every database on the server.

## 24. Amendment, 2026-12-03: the migrator login stays out of the serving process

The server ran its migrations at start under `UJIRA_DB_MIGRATOR_URL` (and `UJIRA_DB_BOOTSTRAP_URL` when a release carries a bootstrap file), and both stayed in its environment for as long as it served. The web role faces the internet, and those logins own the schema and are not bound by row level security, so code execution in it would have reached every tenant. The web and worker roles also opened a pool on the migrator login they never used.

Options: a Railway pre-deploy command, deleting the URLs from `process.env` once used, or running the step in a process of its own and starting the server without them. A pre-deploy command alone does not help, because Railway hands the same service variables to the running container. Deleting from `process.env` alone leaves the values in `/proc/self/environ`, which any code in the process can read.

Decision: the last two, plus a narrower configuration for the roles. The web and worker roles load their configuration through `loadServiceDatabaseConfig`, which never reads the migrator URL and opens no migration pool; the commands and tests keep `loadDatabaseConfig`, which still requires it. The image's entrypoint runs the migration step in its own process (`node dist/server/migrate-main.js`, same log lines and exit codes) and then starts the server with both URLs removed from its environment. A server started any other way deletes both from `process.env` as soon as its step is done. The variables stay as they are on the host, so nothing changes for a deploy, and a later move to a separate migration service is a change to where the variable is set, not to the code. Reversible: the previous image migrates in process as before with the same variables. What remains: the container's own entrypoint shell holds the URLs until it execs the server, and anyone with access to the Railway service variables can read them. Revisit if Railway can scope a variable to a pre-deploy step, which would let the service hold no migrator login at all. The production steps are in `docs/runbooks/migrator-login.md`.

## 25. Amendment, 2026-12-04: Self verification, off until its account exists

Section 4 listed `packages/identity` `self/*` as later, behind a flag. It is ported now, into `src/identity/self/`, so the work is ready the day a Self account exists. What it decides:

- **Off by settings, not a code flag.** With none of the `UJIRA_SELF_*` variables set, Self is off: the webhook answers 404 and recipients read `identity.status: off`, which the dashboard shows as Soon. Half a configuration stops the server at start. `test` is the only Self environment on testnet and `live` the only one on pubnet.
- **Only the signed webhook is trusted.** The route reads the exact bytes, within the body limit, through a new raw body route kind (`defineRawRoute`), since a JSON parse would let a reformatted body through. The HMAC scheme and payload fields are provisional until recorded deliveries confirm them; Self's own verifier plugs in behind `SelfWebhookVerifier`.
- **Deliveries are tenant rows.** The monorepo kept them in a tenantless `ops` table. Here a result names its identity row, the tenant is found first, and the delivery is recorded in that tenant, in the same transaction as the change, under a key unique across all tenants. A result for an unknown row is answered `ignored` and recorded nowhere, which keeps principal and project on every row and needs no new role.
- **The tenant lookup** is one definer function, `ujira.recipient_identity_resolve(uuid)`, owned by `ujira_fn_tokens` like `embed_session_resolve`, with column grants on the id, the tenant and the provider only.
- **One person per principal.** A unique index on verified nullifier HMACs per principal holds across projects; the check before the write reads under scope all, and a race the index catches is applied again as `duplicate_person`.
- **The nullifier key is its own secret** (`UJIRA_SELF_NULLIFIER_KEY`), not derived from the key encryption key: the HMACs live a year, and rotating the key encryption key must not make a verified person look new.
- **Sessions are built, not served.** Starting a session belongs to the widget step and needs Self's session API, so `createSelfSessions` is tested behind a `SelfClient` port and wired once the client exists.

## 26. Amendment, 2026-12-04: members, invitations, project access and step up

Until now a principal had its owner and nobody else: there was no way to add a person, and every member of a principal could open every project of it. What changes (migration 050):

- Invitations. An owner or admin invites a wallet with a role and, below admin, a list of projects: `POST /v1/invitations` answers once with a secret, `ujinv_` and 32 random bytes, and a link that carries it in the fragment (`/app/team#invite=...`), so no server or proxy log sees it. Only its SHA-256 is stored, in `member_invitations`, and the app login cannot read even that column. The link works for 72 hours, once, and only for a session of the invited wallet; a new invitation for the same wallet withdraws the open one. Accepting (`POST /v1/invitations/accept`) runs in one definer function owned by `ujira_fn_principals`, bound to the caller's live session, which also refuses an invitation whose sender is no longer an active owner or admin able to grant that role. A refusal is `INVITATION_INVALID` with a reason (`UNKNOWN`, `REVOKED`, `USED`, `EXPIRED`, `WALLET_MISMATCH`, `ALREADY_MEMBER`) and spends nothing.
- Project access. Owners and admins open every project. Developers and viewers open only the projects listed for them in `member_projects`; an empty list opens none, and a project made later is not theirs until it is granted. `session_resolve` and `session_projects` read the list, so a change holds on the next request. The list spans the principal while a tenant transaction writes one project, so it is written only by the definer function `member_access_replace`, which takes the principal from the context and refuses scope all. Members below admin who existed before keep every project their principal had, and `add_member` grants the project it was called from.
- Roles. `GET /v1/members`, `PATCH /v1/members/{id}` and `DELETE /v1/members/{id}` need `manage_members`. Nobody may hand out a role above their own or change or remove someone above them, checked against the actor's membership as the writing transaction reads it. A trigger refuses any change that leaves a principal without an active owner (`LAST_OWNER`, 409), after a lock per principal, so two owners demoting each other at once cannot both succeed. Removal keeps the row as `removed` and clears the member's projects; a removed member comes back only through a new invitation.
- Step up. Every change to members and invitations needs the session to have signed a fresh wallet challenge (`step_up` purpose, `POST /v1/auth/step-up/challenge` then `POST /v1/auth/step-up`) within five minutes, counted by the database clock on `sessions.stepped_up_at`; otherwise `STEP_UP_REQUIRED`, 403. A session cookie can be lifted from a browser and the wallet key cannot. Email and TOTP stay out, as in 2.6.
- Limits. Inviting is limited per member and per client address, accepting and step up challenges likewise, on the same Postgres buckets as sign in.

Not done here: sessions are not revoked on a role change, because removal and demotion already hold on the next request and a session spans every principal of a wallet; withdrawing an invitation is logged but has no audit action yet, since adding one takes a catalog migration of its own. Reversible: migration 050 rolls back cleanly and restores the earlier session functions; it needs no bootstrap login.

## 27. Amendment, 2026-12-04: batch payouts

`POST /v1/payouts/batch` takes up to 100 payouts on one mandate under one `Idempotency-Key`: `{ mandateId, items: [{ recipientId, amount, taskId, metadata? }] }`. Each item is still its own payout with its own task, written by the same repository code as `POST /v1/payouts` and checked by the same service code: the same resolution, recipient and wallet checks and mandate simulation. The answer is `202` with `{ batch: { id, mandateId, itemCount, total, blocked, createdAt }, payouts: [PayoutDetail] }`, the payouts in item order.

- Invalid items refuse the whole batch before any chain call or write. An unknown recipient, an amount in another unit or past i128, a recipient with no wallet to pay and a task repeated in the batch answer `400 INVALID_REQUEST`; a task the mandate already has answers `409 TASK_ID_REUSED`. Either way `details` names every such item as `body.items.<index>.<field>`, so a caller fixes them all at once.
- A refusal by the mandate is not an invalid item. As for a single payout, the item is written `blocked` with the spec error and gets a receipt, so the per item results are the payouts' statuses.
- Limits as a whole. Each item's simulation sees the mandate as it is now, not as the items before it will leave it. So the batch is also fitted in item order against what the mandate has left, read once: the total budget less spent, pending and committed money, the free balance, and each recipient's daily cap counting this batch's items. An item that does not fit once the earlier items are counted is written `blocked` with `BUDGET_EXCEEDED`, `INSUFFICIENT_FUNDS` or `DAILY_CAP_EXCEEDED`, in the contract's order of checks; an item already refused takes nothing. When the chain does not answer, the items are written `queued` and the contract checks each request as the worker sends it, as for a single payout in an outage.
- Idempotency. The HTTP layer replays the stored answer for the same key and body. Below it, `payout_batches` is unique on `(principal_id, project_id, idempotency_key)` with the request hash, so a retry after the stored answer lapsed finds the same batch and the same payouts without asking the chain, and the same key with another body is `IDEMPOTENCY_KEY_REUSED`. Each payout's own key is `batch:<batch id>:<index>`, from a batch id the database chose, so no caller can aim a key at another batch's item; the payouts keep their unique keys on the key, the task and the on chain id.
- Atomic. The batch, every payout, their legs and first jobs are one transaction. `payout_batch_items` ties each payout to its place, unique on the index and on the payout. A deferred trigger refuses at commit, with `UJ015`, a batch that does not hold exactly its item count, in places 0 to n-1, all on its own mandate and adding up to its total. Both tables are append only, under the usual tenant policies.
- Size. 100 items keeps a batch inside the 64 KB body limit with room for modest metadata, and one transaction of about 300 short statements. The items are checked on the chain eight at a time, each call bounded as always.

Migration 051 adds the two tables and needs no bootstrap login. Reversible: the route is removed in code, and the migration rolls back while no batch has been written; once one has, its payouts stay valid without the batch rows.

## 28. Amendment, 2026-12-04: the take rate fee leg and fee terms

UJIRA's take rate now travels on each payout as the mandate request's one `fee`, which the contract pays to its factory's fee address last in the same `execute` as the legs, so the fee and the payout land together or not at all, and a rejected, cancelled or lapsed payout pays none. What it decides:

- Fee terms are per project and settlement token: a rate in basis points (0 to 100, the contract's ceiling), a minimum and an optional maximum per payout in the token's minor units, a start time and an agreement reference. They are append only and numbered by the database, so a change is a new version and never reaches a payout already written. Terms cannot start before they are written.
- The fee is worked out once, when a payout is quoted or created: the rate part with the contract's own fee cap expression, `(total / 10000) * bps + ((total % 10000) * bps) / 10000`, rounded down in the principal's favour; then raised to the minimum, lowered to the maximum, and last lowered to the mandate's `max_fee_bps`, which wins over everything. With no terms there is no fee. The worker sends the stored fee, so the quote is what settles.
- Limits. The chain is asked about the payout with its fee on it, so the mandate judges `total + fee` against its fee cap, per payment cap, budget and free funds, as the contract does. The service holds the same checks itself after the chain answers, so no answer can let a fee carry a payout past a limit, and a batch fits its items with their fees. When the mandate's cap is below the terms the request is simulated a second time with the lowered fee; otherwise the mandate read and the simulation stay one round trip.
- The fee leg. `payout_fee_legs` holds one row per payout with a fee: the terms, the rate, which rule decided the amount (`rate`, `minimum`, `maximum`, `mandate_cap`) and the cap it was held to. It is not one of `payout_legs`, which pay the recipient and add up to the total; each leg's `fee_amount` shows its share for the per leg view, with the remainder on leg 0. A trigger works the fee out again from the terms and the payout's total and refuses a leg that disagrees by a unit or on the rule (`UJ005`), and a deferred trigger refuses a payout whose fee is not its fee leg's.
- Receipts keep the fee in their hashed document, as before, and the API adds `charged` and the terms applied, outside the hash. Quotes, payouts and receipts on `/v1` and the MCP quote tool show the same fields, from one wire function.
- Writing terms. Only the operator command `npm run fees:record` writes them, in the project's tenant, with an audit entry in the same transaction; `/v1/fee-terms` is read only. The database role is still the app's, with column grants, so no new role or bootstrap login is needed; a dedicated definer role is the stronger form and is left for the security review.
- Testnet takes no fee, as payouts already said: terms there must be zero.

Not done here: refunds of the fee on a refunded part, reconciliation of fees received at the fee address, standard terms for new projects and a monthly volume job. Every project charges nothing until operations records its terms. Reversible: migration 056 rolls back cleanly while no fee leg exists; the code without it writes no fee.
