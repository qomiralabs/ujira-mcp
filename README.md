# ujira-mcp

Mandate bound payouts on Stellar. A payout engine and an MCP server that let an agent key pay people in USDC only inside the limits a principal set on chain in a UJIRA mandate: a total budget, a per-payment cap, a per-recipient daily cap, an allowlist of recipients, an approval threshold and an expiry. The principal can pause or revoke the mandate at any time. Funds never leave the mandate except to an allowlisted recipient or back to the principal.

This package talks straight to Stellar testnet over Soroban RPC. It does not need the hosted UJIRA API. Testnet only for now.

There are two ways to use it: add the hosted public demo to Claude or Cursor by URL (below), or run the server yourself over stdio or HTTP with your own mandate and keys.

## Use the hosted server

A public demo of the server runs on Stellar testnet at:

```
https://ujira.co/mcp
```

It needs no account, key or install. It is a **shared public testnet demo**: everyone who connects pays from the same demo mandate, signed by the same demo agent key, and `list_receipts` shows everyone's receipts, not only yours. Testnet tokens are not real money. Because task IDs and receipts are public, never put personal data in them.

The demo keeps strangers inside small limits, on top of the mandate's own rules:

- A payout or quote above 10 USDC is answered `blocked` with reason `public_demo_limit`, so a visitor never reaches the mandate's approval threshold. Nothing is sent.
- One address may call `request_payout` 5 times an hour, and the whole server answers at most 120 tool calls a minute. Past either, the tool answers `rate_limited`.
- Only recipients on the demo mandate's allowlist can be paid. The server lists them in its instructions and in the `request_payout` description. Anyone else is `blocked` with `recipient_not_allowed`.
- The SDP rail is not available on the hosted server; asking for it answers `rail_unavailable`.

### Claude (claude.ai and Claude Desktop)

1. Open **Settings**, then **Connectors**, and choose **Add custom connector**. Custom connectors need a Claude plan that allows them.
2. Name it `UJIRA demo` and paste `https://ujira.co/mcp` as the URL. Leave the OAuth fields empty; the demo has no sign in.
3. Choose **Add**. In a chat, turn the connector on from the tools menu, then ask, for example, "quote a 2 USDC payout to the first demo recipient, then pay it as task demo-1".

A connector added on claude.ai shows up in Claude Desktop under the same account, and the other way round.

### Cursor

Open **Settings**, then **MCP**, and add a server, or put this in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ujira-demo": { "url": "https://ujira.co/mcp" }
  }
}
```

### Check it from a shell

```sh
curl -s https://<your-app>.up.railway.app/healthz
curl -s https://ujira.co/mcp   -H 'content-type: application/json' -H 'accept: application/json, text/event-stream'   -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## How a payout runs

1. **Quote.** `quote_payout` reads the mandate's config and state and predicts `allowed`, `approval_required` or `blocked`, with the contract's own reason (`payment_cap_exceeded`, `recipient_not_allowed`, `daily_cap_exceeded`, `budget_exceeded`, `mandate_paused` and so on). Nothing is spent.
2. **Request.** `request_payout` builds a `request_payout` call signed by the agent key. The payout ID is derived from the mandate and the task ID, and `task_ref` from the task ID, so the mandate never accepts the same task twice. A blocked request is confirmed by simulating it against the contract and is never sent.
3. **Approve (people only).** At or above the approval threshold the payout waits. An approver signs `approve` with their own key. This is deliberately not an MCP tool.
4. **Pay.** An approved payout is executed by the executor key through a rail. The `stellar.wallet` rail calls the mandate's `execute`, which transfers USDC to the recipient's Stellar account. Calling `request_payout` again with the same task after approval pays it, once.
5. **Receipt.** Every task gets one receipt in a local JSON log: task ID, recipient, amount in integer minor units, asset, rail, outcome (`paid`, `blocked`, `approval_required`, `approved_then_paid`), payout ID and transaction hashes. `list_receipts` with `verify` cross-checks each receipt against the mandate's payout record and the ledger.

Amounts are always whole minor units as strings. USDC has 7 decimals, so `"10000000"` is 1 USDC.

## Quickstart

You need Node 22 or later, and the [stellar CLI](https://developers.stellar.org/docs/tools/cli) for testnet keys.

### 1. Install

```sh
git clone https://github.com/qomiralabs/ujira-mcp.git
cd ujira-mcp
npm ci
npm run build
```

`npx -y @ujira/mcp` starts the server without a clone (package `@ujira/mcp` on npm).

### 2. Testnet keys and a mandate

The server signs as an agent of a mandate. Create testnet keys with the stellar CLI and fund them from friendbot. Keep them outside any repository:

```sh
mkdir -p ~/.config/ujira-testnet/mine
stellar --config-dir ~/.config/ujira-testnet/mine keys generate agent --network testnet --fund
stellar --config-dir ~/.config/ujira-testnet/mine keys generate executor --network testnet --fund
```

The principal creates the mandate through the UJIRA factory on testnet, names your agent (and optionally your executor) in it, funds it with USDC and allowlists the recipients. `scripts/testnet/smoke.sh` in [ujira-contracts](https://github.com/qomiralabs/ujira-contracts) shows every step. Write the mandate's public facts to a `mandate.json`:

```json
{
  "network": "testnet",
  "mandate": "C...",
  "asset": { "code": "USDC" },
  "recipients": [{ "recipient_ref": "<64 hex digits>", "destination": "G..." }]
}
```

`recipients` maps each allowlisted destination to the `recipient_ref` the principal allowlisted it under. A destination without one uses the default reference `sha256("ujira-mcp/recipient/v1\n" + destination)`.

### 3. Configure

| Variable | Meaning |
| --- | --- |
| `UJIRA_MANDATE_FILE` | Path to `mandate.json`. Or `UJIRA_MANDATE_JSON` with the same content inline, or `UJIRA_MANDATE_ID` with only the contract address. |
| `UJIRA_AGENT_KEY_FILE` | The agent key: a stellar CLI identity file (`seed_phrase` or `secret_key`) or a file holding an `S...` secret. Or `UJIRA_AGENT_SECRET`. |
| `UJIRA_EXECUTOR_KEY_FILE` | Optional executor key, same forms, or `UJIRA_EXECUTOR_SECRET`. Without it the agent key executes, which the mandate allows. |
| `UJIRA_RECEIPTS_FILE` | Optional. The receipt log, default `~/.ujira-mcp/receipts.json`. |
| `UJIRA_RPC_URL` | Optional. Another testnet RPC server. |
| `UJIRA_NETWORK` | Optional. Only `testnet` is accepted. |
| `UJIRA_DEMO_FEATURES` | `on` or `off`, default `off`. `on` runs the testnet demo: the public demo MCP at `/mcp`, the faucet and test recipients, the recycler and the SDP rail. The server refuses to start with it on unless `UJIRA_NETWORK=testnet` is set. https://ujira.co runs with it on. |

Keys are read only from these settings, never from tool input, and no message the server writes contains one.

### 4. Run the demo

`examples/demo.ts` runs a dozen real testnet payouts through a demo mandate: normal payments, three blocked ones (over the per-payment cap, a recipient not on the allowlist, over the daily limit) and two that need approval, which the demo approves with the approver key before they are paid. It writes `evidence/testnet-run.json`, `evidence/RUN.md` and the receipt log `evidence/receipts.json`.

```sh
UJIRA_DEMO_DIR=~/.config/ujira-testnet/demo npm run demo
```

`UJIRA_DEMO_DIR` holds `mandate.json` with three recipients and the identities `stellar/identity/{agent,executor,approver}.toml`. Each can also be set on its own with `UJIRA_MANDATE_FILE`, `UJIRA_AGENT_KEY_FILE`, `UJIRA_EXECUTOR_KEY_FILE` and `UJIRA_APPROVER_KEY_FILE`.

### 5. Add the server to an MCP client

Claude Desktop (`claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "ujira": {
      "command": "npx",
      "args": ["-y", "@ujira/mcp"],
      "env": {
        "UJIRA_MANDATE_FILE": "/home/you/.config/ujira-testnet/mine/mandate.json",
        "UJIRA_AGENT_KEY_FILE": "/home/you/.config/ujira-testnet/mine/identity/agent.toml",
        "UJIRA_EXECUTOR_KEY_FILE": "/home/you/.config/ujira-testnet/mine/identity/executor.toml"
      }
    }
  }
}
```

From a clone, use `"command": "node"` and `"args": ["/path/to/ujira-mcp/dist/mcp/main.js"]` instead. Use absolute paths; the client does not expand `~`.

## Self host

`ujira-mcp` serves stdio for a client on the same machine. `ujira-mcp-http` serves the same four tools over MCP Streamable HTTP for a public URL: `POST /mcp` (stateless, JSON responses, no auth) and `GET /healthz`. It is built to be left open to anyone, so it always applies the public limits above, and its tool descriptions say the demo is shared.

### Run it

```sh
npm ci && npm run build
UJIRA_MANDATE_FILE=/path/to/mandate.json UJIRA_AGENT_KEY_FILE=/path/to/agent.toml UJIRA_RECEIPTS_FILE=/path/to/receipts.json node dist/server/main.js
```

`node dist/mcp/http-main.js` (the `ujira-mcp-http` command) still starts the web role on its own.

Or with Docker. The image runs the server as the `node` user and, with the file store (the default), keeps receipts and the console's files in `/data`, so mount a volume there. With `UJIRA_STORE=postgres` nothing is written to disk and no volume is needed:

```sh
docker build -t ujira-mcp .
docker run --rm -p 8080:8080 -v ujira-data:/data   -e UJIRA_MANDATE_JSON="$(cat mandate.json)"   -e UJIRA_AGENT_SECRET -e UJIRA_EXECUTOR_SECRET   ujira-mcp
```

`-e UJIRA_AGENT_SECRET` with no value passes the variable from your shell, so the key never appears on the command line.

### Roles

One image, and one entry point (`dist/server/main.js`, `npm start`), runs the roles named in `UJIRA_ROLES`:

| `UJIRA_ROLES` | Runs |
| --- | --- |
| unset or empty | `web,worker`, both in one process. The Railway service runs this, so a deploy that does not set the variable serves exactly as before. |
| `web` | The site, `/app`, `/api`, `/mcp`, `/m/<mandate>/mcp` and `/healthz`: everything the HTTP server has always served. |
| `worker` | Queued payout jobs only, with no HTTP listener and none of the web settings. See The job queue below. |
| `web,worker` | Both. Order and spaces do not matter. |

Anything else, such as a typo, an empty entry or a role named twice, refuses to start with exit code 1 and a message such as `ujira-server: UJIRA_ROLES must be web, worker or web,worker; "jobs" is not a role`.

On SIGTERM or SIGINT the web role stops first: it stops taking connections at once, gives requests in flight up to 10 seconds, then closes the rest. The worker stops next. The whole stop has a 20 second budget; the process exits 0 when every role stopped in time and 1 when one did not, and a second signal while stopping changes nothing. The image's health check asks `/healthz` unless the container runs the worker role alone, which has no port; a host running a worker alone needs no HTTP health check either.

### The job queue

The worker role runs payout jobs on Graphile Worker 0.18.0, in schema `graphile_worker`, as the `ujira_worker` login over a session connection (`UJIRA_DB_WORKER_URL`, never the transaction pooler). Without that variable the queue is off: the role logs `ready, queue off: UJIRA_DB_WORKER_URL is not set`, stays up and stops cleanly, so the image deploys ahead of its database. With it, every database setting must be valid or the process refuses to start; a database that is down at start only makes the queue retry every 10 seconds, so the web role in the same process keeps serving.

| Setting | Meaning |
| --- | --- |
| `UJIRA_DB_WORKER_URL` | The worker login. Turns the queue on. |
| `UJIRA_WORKER_CONCURRENCY` | Jobs at once across every queue, 1 to 16, default 4. One queue still runs one job at a time. |

- **Install.** Migration `1800000000024_job_queue.sql` creates the queue's schemas, owned by `ujira_worker`. `npm run db:migrate -- up` then installs the library's tables as the worker login when `UJIRA_DB_WORKER_URL` is set, before any worker of the release starts; without it, the first worker to start installs them. The worker never needs CREATE on the database.
- **Enqueue.** A payout's job is added with `jobs.enqueuePayout(tx, task, payoutId)` inside the transaction that writes the payout, so a rollback leaves neither. It goes through `ujira_jobs.enqueue_payout`, the only way in, which takes the tenant from the transaction. The payload is `{ principalId, projectId, payoutId }`; the job key is `<project id>:payout:<payout id>:<task>`, so a second enqueue of a waiting job collapses into it.
- **Queues.** `payout.advance` runs on `agent:<project id>`, one job at a time per agent key; `payout.execute` and `payout.cancel` on `executor`, one at a time for the executor key; `receipt.issue` and `payout.reconcile` on none, `payout.reconcile` after any payout work that is due and with 3 attempts.
- **Retries and dead letters.** Each job gets 10 attempts with the library's backoff (about 3.6 hours in all). The last failure moves the payout to `needs_attention` and logs `event=payout_dead_letter` with the tenant, the payout, the attempt and an error code, never a message. A job whose payout the tenant does not have ends at once the same way, with `payout_status=not_found`, and moves nothing.
- **Stop.** On SIGTERM the queue takes no new jobs, lets running ones finish, and after 5 seconds aborts them; an aborted job is released to retry, and the next worker picks it up.

### The payout jobs

With the queue on, the worker runs `payout.advance`, `payout.execute`, `payout.reconcile` and `payout.cancel`, and the reconcile sweep and the retention prunes below. It needs `UJIRA_EXECUTOR_SECRET` or `UJIRA_EXECUTOR_KEY_FILE`, `UJIRA_KEY_ENCRYPTION_KEY` and `UJIRA_LABEL_HASH_KEY`, or it refuses to start.

- **Advance** reads the payout on chain first. Absent, it requests it with the project's own agent key, opened from its sealed row only for the signature; the chain refuses any other key. Pending, the payout waits in `pending_approval` and the job looks again later (15 seconds at first, a tenth of the wait after that, at most 5 minutes) without using a retry. Approved, it hands the payout to the executor. A request the contract refuses is `blocked` with the spec error name, such as `PAYMENT_CAP_EXCEEDED`; a rejected or cancelled payout moves there.
- **Execute** moves the payout to `settling`, records the execute's hash on the legs before sending it, and moves to `paid` with the hash once it lands. A retry looks that hash up first: landed, it records it and sends nothing; failed, or past its time bounds, it sends again; otherwise it waits. The contract executes a payout once at most.
- **Receipts.** Every move to a finished status queues `receipt.issue` in the same transaction.
- **Needs attention.** A payout whose mandate names a key this server cannot open, that the chain paid without its record, or whose execute the contract refuses moves to `needs_attention` at once; queuing its job again resumes it from the chain.

### The reconcile sweep

`payouts.reconcile` runs every 2 minutes as a Graphile cron job in the worker role, on its own queue, one run at a time; a tick missed while no worker ran is skipped, not made up. It never reaches the chain itself.

- **Finding.** It reads, across tenants, only the ids of payouts no job has moved for 10 minutes (`queued`, `submitting`, `pending_approval`, `approved`, `settling`, and `needs_attention` for 31 days), through `ujira.reconcile_targets`, a function only the worker may call. It queues a `payout.reconcile` job for each under that payout's own tenant, at most 500 a run, going on from where the last run stopped, and logs `event=reconcile_run queued=<n> complete=<bool> ms=<n>`.
- **Comparing.** `payout.reconcile` reads the payout on chain and makes the record say the same: executed with a recorded hash that landed becomes `paid` with that hash; approved, rejected or cancelled on chain is followed; closed unpaid after approval ends `failed`. It never sends a request or an execute. What it cannot explain goes to `needs_attention` where the status machine allows it, and is logged as `event=payout_drift` where it does not; a payout no job has moved for 4 hours, longer than every retry of a job, is handed to a person.
- **Lapsed payouts.** A payout past its expiry on chain can never execute and holds its funds until it is cancelled. Reconcile queues `payout.cancel`, which cancels it with the executor key, as the contract allows anyone once a payout lapsed, and finishes the record: `cancelled` before approval, `failed` after. The agent key never cancels. A refused cancel, such as on a revoked mandate, logs `event=payout_cancel_refused` and is asked again next sweep.
- **Dead letters.** A payout waiting on its approvers has no way to `needs_attention`, so its dead letter hands it to reconcile instead, which follows it until it is approved, rejected or lapses. A reconcile or cancel job that fails for the last time leaves the payout as it is for the next sweep.
- **Heartbeat.** Each finished run beats the `reconcile` heartbeat, which the worker registers when the queue is on. Six minutes without one reads `stale` in `/healthz/deep` and writes `reconcile_stale`.

### Channel accounts

Every send from one account uses its next sequence number, so with the executor as the source payouts execute one per ledger. With `UJIRA_CHANNELS` above 0 the executes and lapsed cancels go out from channel accounts instead: a channel is the transaction's source and pays the network fee; the executor stays the source of the operation and signs it, so the mandate sees the executor's authorization exactly as before. A channel holds only XLM for fees and has no trustline, so no principal's funds ever reach one, and the mandate never sees it.

- **One send per channel.** The pool picks channels round robin, from a different start in each process, and skips one another instance holds. A channel is held through a transaction level Postgres advisory lock on its account, from loading it until the send is final, so instances on one database never send from it at once. With every channel busy a send waits up to 30 seconds, then fails `UNAVAILABLE` with reason `account_busy` and sends nothing; the job retries.
- **Lease.** A send that hangs lets its channel go after 3 minutes, here and in Postgres. Should it still land, the next send on that channel is refused with `txBadSeq` before anything applies; it is built again on a fresh load and sent once more, and the legs move to the new hash before it goes out.
- **No double pay.** The hash is recorded on the legs before each send, whichever channel it uses, and a retry looks that hash up before sending anything; the contract executes a payout once at most.
- **Keys.** Each channel key is sealed under `UJIRA_KEY_ENCRYPTION_KEY`, bound to its network and account, in `ops.channel_accounts`, which only the worker login can read. No log line carries a key; channels are named by id.
- **Upkeep.** `channels.upkeep` runs every 5 minutes as a cron job in the worker role, on its own queue. It makes the channels that are missing (at most 10 a run), stores each key sealed before creating its account with `UJIRA_CHANNEL_FUND_STROOPS` from the fee sponsor, and tops a channel under `UJIRA_CHANNEL_LOW_STROOPS` back up to the float. Sends from the sponsor take turns on its account with the sponsored prepares. `npm run channels:upkeep` runs one pass now, with the worker's settings (`UJIRA_DB_WORKER_URL` and the keys below), and exits 1 if any channel failed.
- **Health.** `/healthz/deep` reports `checks.channels` with the desired and active counts, how many are low and when the upkeep last ran: `low` when channels are missing or under the line, `failing` when the last run failed, `stale` after 15 minutes without a run, each answering `degraded`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_CHANNELS` | `0` (off) | How many channel accounts to keep, 0 to 100. Testnet only. Needs `UJIRA_FEE_SPONSOR_SECRET` or `UJIRA_FEE_SPONSOR_KEY_FILE`, which funds them. |
| `UJIRA_CHANNEL_FUND_STROOPS` | `50000000` (5 XLM) | What a new channel starts with, and what a top up brings one back to. |
| `UJIRA_CHANNEL_LOW_STROOPS` | `20000000` (2 XLM) | A channel under this is topped up. Above the 1 XLM base reserve, and under the float. |


### Receipt seals

Every receipt is sealed in the transaction that issues it: the SHA-256 of its document and, with a receipt key set, an Ed25519 signature over it. `receipts.seal` runs hourly as a cron job in the worker role, on its own queue: for each project with work it batches new seals into a Merkle tree of up to 4096, signs the root, and publishes it as the hash memo of a transaction from the receipt key's account, so a blocked receipt can be checked by anyone, not only a paid one. The only read across tenants is `ujira.receipt_seal_targets`, which answers tenant ids. A publication that fails is counted on its batch and tried on later runs, up to 48 times, then logged as `event=receipt_batch_dead_letter`; nothing waits on it. `docs/receipts.md` says how to check a receipt, and `docs/adr/0003-receipt-seals.md` why.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_RECEIPT_SIGNER_SECRET` or `UJIRA_RECEIPT_SIGNER_KEY_FILE` | none | The receipt key. Its account publishes batch roots and needs a little XLM for fees; it holds nothing else. Without it seals carry the hash only and the sweep does not run. Read by both roles: the web role only for its public key. |
| `UJIRA_RECEIPT_PAST_SIGNERS` | none | Accounts of receipt keys the current one replaced, comma separated, so their seals still check. |
### The retention prunes

Seven more Graphile cron jobs in the worker role keep expired rows from piling up, one per table. Like the sweep, each has its own queue (`prune:<table>`), runs one at a time, makes one attempt per tick and skips the ticks missed while no worker ran. Each runs hourly at its own minute, so no two start together.

| Task | Minute | Removes | Through |
| --- | --- | --- | --- |
| `auth_challenges.prune` | 7 | sign in challenges once they lapse | `ujira.auth_challenges_delete_expired` |
| `wallet_challenges.prune` | 17 | wallet challenges that never proved a destination, two days after they lapse | `ujira.wallet_challenges_delete_expired` |
| `sessions.prune` | 27 | sign in sessions 30 days after they end, by idling out, expiring or revocation | `ujira.sessions_delete_expired` |
| `rate_limit_buckets.prune` | 32 | rate limit buckets no request touched for two days, which are full again under any limit | `ujira.rate_limit_buckets_delete_refilled` |
| `security_events.prune` | 37 | security events older than 90 days | `ops.delete_expired_security_events` |
| `embed_sessions.prune` | 47 | embed sessions a week past their expiry or revocation | `ujira.embed_sessions_delete_expired` |
| `idempotency_keys.prune` | 57 | idempotency keys whose 7 day answer has lapsed, which already count as gone | `ujira.idempotency_keys_delete_expired` |

- **What goes.** Each task calls one database function that only the worker may call and that removes those rows and nothing else, in every tenant. A wallet challenge that proved a destination stays as the record of that proof; nothing live is touched. The idempotency key and rate limit bucket functions are owned by `ujira_retention`, the wallet challenge one by `ujira_fn_wallet_prune` and the embed session one by `ujira_fn_embed_prune`, roles that hold nothing else; the policies of each show them only rows past their window, so even a wrong condition in the function could not reach a live row.
- **Batches.** A run removes 1000 rows per transaction (10000 for the rate limit buckets, which keep no index on age because every request would pay to maintain it) until a batch comes back short, at most 100 batches a run, so a backlog clears over a few runs rather than in one long delete.
- **Logs.** A run logs `event=<name>_prune_run removed=<n> complete=<bool> ms=<n>`, such as `event=session_prune_run`: a count, never an id. A failed run logs the same event with `_failed` and an error code.
- **Heartbeat.** Each finished run beats its heartbeat, such as `session_prune`. Three hours without one reads `stale` under `checks.prunes.<heartbeat>` in `/healthz/deep`, which then answers `degraded` and names it in `stalePrunes` on its `health_degraded` line, and writes `event=prune_heartbeat_stale level=warn prune=<heartbeat>` every minute until the prune runs again.

### Deploy on Railway

`.railway/railway.ts` is the service's Railway configuration as code: it builds the `Dockerfile`, checks `/healthz` (60 second timeout) before a deploy goes live, keeps the old deployment running 20 seconds after the new one is live and then gives it 30 seconds to stop, restarts the server on failure up to 10 times, and serves `ujira.co` and `www.ujira.co` on port 8080. It mounts no volume: the live service runs `UJIRA_STORE=postgres` and keeps nothing on disk, so Railway overlaps deploys, and a deploy that never gets healthy leaves the old one serving. Moving a service off its volume is in `docs/runbooks/stateless-deploys.md`. Variables, which hold the keys and the mandate, are left unmanaged and stay in Railway. It replaced `railway.json`, which Railway stops reading on 2026-12-01. After `npm ci`, preview a change with `railway config plan` and apply it with `railway config apply`; for your own deployment, change the project, volume and domain names in that file first. The server listens on `PORT`, 8080 in the image.

```sh
railway init
railway volume add --mount-path /data   # only for the file store, UJIRA_STORE=file
railway variables --set "UJIRA_MANDATE_JSON=$(cat mandate.json)"
railway variables --set "UJIRA_AGENT_SECRET=..." --set "UJIRA_EXECUTOR_SECRET=..."
railway up
railway domain
```

Use testnet keys only. Keep the agent key's mandate small: whoever holds the URL can spend from it up to the public cap.

Before every production deploy, run `scripts/migrations-needing-bootstrap.sh <commit production runs> <commit to deploy>` and do not deploy until it exits 0 or its steps have been run; see Migrations on deploy.

### HTTP settings

The mandate and key settings are the ones under Configure. These are for the HTTP server only.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on. |
| `UJIRA_HTTP_HOST` | `0.0.0.0` | Address to listen on. |
| `UJIRA_RECEIPTS_FILE` | `/data/receipts.json` in the image | The file store's receipt log. Put it on a volume. With the file store the server refuses to start if it cannot write there; with `UJIRA_STORE=postgres` it is never read or written. |
| `UJIRA_PUBLIC_MAX_AMOUNT` | `100000000` (10 USDC) | The largest payout a caller may ask for, in minor units. Keep it below the mandate's approval threshold. |
| `UJIRA_PAYOUTS_PER_HOUR` | `5` | `request_payout` calls an hour from one address (an IPv6 caller counts by its /64). |
| `UJIRA_TOOL_CALLS_PER_MINUTE` | `120` | Tool calls a minute from everyone together. |
| `UJIRA_MAX_BODY_BYTES` | `65536` | Larger request bodies get 413. |
| `UJIRA_HTTP_TIMEOUT_MS` | `120000` | A request still unanswered after this gets 504. A payout that was already sent still finishes, and calling `request_payout` again with the same task ID picks it up without paying twice. |
| `UJIRA_ALLOWED_ORIGINS` | none | Browser origins to allow besides `https://claude.ai`, `https://claude.com` and the server's own `UJIRA_PUBLIC_ORIGIN` (always allowed when set, since a request from it is same origin), comma separated. Requests without an `Origin` header, such as from Cursor or a server, are always allowed. Any other origin gets 403. |
| `UJIRA_TRUST_PROXY` | `0` (`1` in the image) | `1` reads the caller's address from a proxy header, for a server behind a proxy such as Railway's. Leave it `0` when the server faces the internet directly, or callers can pick their own address and so their own rate limit. |
| `UJIRA_CLIENT_IP_HEADER` | none (`X-Real-IP` in the image) | The one header holding the caller's address, such as `Fly-Client-IP`; only its last value is read, and with it missing the connection's own address is used. Name a header your proxy overwrites, never one it passes through, or callers pick their own rate limit. Unset, `X-Real-IP` is read and then the last `X-Forwarded-For` entry. To confirm a deployment cannot be spoofed, see `docs/runbooks/client-address-check.md`. |

`/mcp` is the public demo and answers only with `UJIRA_DEMO_FEATURES=on`; otherwise it is a 404. The SDP rail runs only with the demo on and `UJIRA_SDP_URL` and its companions set; otherwise a call that asks for it answers `rail_unavailable`. Errors never carry a stack trace.

### Logs, health and alerts

`ujira-mcp-http` writes one JSON object per line on stdout: `time`, `level`, `service`, `event`, a readable `message`, then the fields of the event. Every request gets a `requestId`, which `/v1` also returns as `Ujira-Request-Id`; every line written while the request runs carries it, and every line about a payout carries its `payoutId`, so `@payoutId:<id>` or `@requestId:<id>` in the Railway log search finds the whole story (`principalId` and `projectId` join them once callers sign in). Each request logs `event=http_request` with the method, the route (never the raw path), the status and the time; each payout logs `payout_requested`, one `payout_recorded` per step with its outcome and transaction hashes, or `payout_request_failed` with an error code.

All lines pass through one sink (`src/log.ts`) that drops fields named like secrets or personal data (keys, tokens, signatures, envelopes, cookies, sessions, emails, labels, recipients, destinations, addresses) and scrubs every value and every free text line of Stellar secret seeds, API keys, bearer tokens, JWTs, credentials in URLs, emails, phone numbers, IP addresses and long base64 or hex runs such as signatures. Stellar account addresses are shortened to `GABC...WXYZ`; contract ids, transaction hashes and payout ids are kept.

`GET /healthz` stays a shallow `{"status":"ok"}` for the platform's restart check. `GET /healthz/deep` asks the database (an empty transaction on the app login, when `UJIRA_DB_APP_URL` is set), the chain RPC, the worker heartbeat, the last reconcile and prune runs and the channel accounts, each within 2 seconds, and shares one round of answers for 5 seconds. It answers `ok`; `degraded` with 200 when only the RPC fails or the worker, reconcile or a prune is late; and `down` with 503 when the database fails. A part the process does not run reads `not_configured` and does not lower the status. Answers name error codes only.

Alert lines are written at level `error` with `alert` set to their name, so a log alert can match `@alert:executor_low`:

| Alert | When |
| --- | --- |
| `payout_dead_letter` | A payout job failed its last attempt and the payout needs a person. The job worker writes it with `deadLetterLine` from `src/worker/alerts.ts`; until the worker runs, nothing does. |
| `executor_low` | The executor account has under 50 XLM, or does not exist; checked every 15 minutes. |
| `fee_sponsor_low` | The fee sponsor (`UJIRA_FEE_SPONSOR_*`) has under 50 XLM, or does not exist; checked every 15 minutes. |
| `reconcile_stale` | The reconcile sweep has not run for 6 minutes; checked every minute, once the sweep registers its heartbeat. |

### Console

The same server hosts the UJIRA dashboard (the console): a web app where anyone with a testnet wallet creates and runs their own mandate. It serves the built UI (`console/dist`) at `/app`, a JSON API under `/api`, and an MCP URL per console mandate at `/m/<mandate>/mcp`. The server never sees a wallet's key: it builds unsigned transactions, the wallet signs, and the server relays only the transactions it would have built (the factory's `create` with this server's agent and executor, owner calls on a mandate it created, a USDC transfer into one, or a USDC trustline). Console mandates use the same engine, rails and receipt log as `/mcp`.

With `UJIRA_SIGN_IN=on`, a console mandate answers in full only to a session that may act for it: the wallet that owns it on chain, signed in, or a member of the project it is filed under in Postgres. `POST /api/mandates/<mandate>/agent/request` and `request_payout` on `/m/<mandate>/mcp` need that session with a role that may write, and anyone else gets `403 not_owner` or a `forbidden` tool error, before the mandate's hourly payout limit is counted. `GET /api/mandates/<mandate>`, its payouts and its MCP instructions show anyone else masked addresses and no recipient names, and `GET /api/mandates?principal=` lists only the caller's own mandates. The session is the `ujira_session` cookie of `/v1`, checked the same way, and a write that names another site's Origin is refused; the cookie stays on `/v1`, so a client calling `/api` or the MCP URL as the owner sends it itself. The public demo mandate stays open to everyone. With sign in off the console works as before.

The faucet, test recipients, the recycler and the SDP rail are the demo's, so the settings marked demo apply only with `UJIRA_DEMO_FEATURES=on`. Without it, `/api/onboard/*` and `/api/recipients/test` are a 404 and `/api/config` reports the faucet and SDP off.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_DATA_DIR` | the directory of `UJIRA_RECEIPTS_FILE`, else `./data` | Where the console registry (mandates it created, recipient names, last faucet top up per wallet) and the test recipients' keys (`test-wallets.json`, mode 600) are kept. Put it on a volume; with the file store the server refuses to start if it cannot write there. With `UJIRA_STORE=postgres` the database holds both instead, the keys sealed under `UJIRA_KEY_ENCRYPTION_KEY`, and the directory is never made, read or written. |
| `UJIRA_TREASURY_SECRET` or `UJIRA_TREASURY_KEY_FILE` | none | Demo. The key that pays test USDC from the faucet. Without it the faucet and the recycler are off, and test recipients' keys are not kept. |
| `UJIRA_FAUCET_AMOUNT` | `500000000` (50 USDC) | Demo. The faucet's target, in minor units: a top up sends the target minus what the wallet holds, and nothing when it holds the target or more. |
| `UJIRA_FAUCET_COOLDOWN_SECONDS` | `600` | Demo. The least time between two top ups of one wallet. Earlier asks answer `faucet_cooldown` with `retryAfterSeconds`. |
| `UJIRA_FAUCET_FLOOR` | twice the amount | Demo. The faucet refuses once the treasury would drop below this. |
| `UJIRA_FAUCET_PER_HOUR` | `3` | Demo. Faucet top ups an hour from one caller address. |
| `UJIRA_RECYCLE_INTERVAL_SECONDS` | `300` | Demo. How often each test recipient sends its whole USDC balance back to the treasury, paying its own fee. Only wallets this server made are swept; past 5000 the oldest are dropped from recycling. |
| `UJIRA_TEST_RECIPIENTS_PER_HOUR` | `10` | Demo. Test recipient wallets an hour from one caller address. |
| `UJIRA_FRIENDBOT_PER_HOUR` | `10` | Demo. Test XLM requests an hour from one caller address. |
| `UJIRA_API_CALLS_PER_MINUTE` | `240` | API calls a minute from one caller address. |
| `UJIRA_MANDATE_PAYOUTS_PER_HOUR` | `30` | Payout requests an hour on one console mandate, from the console and its MCP URL together. |
| `UJIRA_PUBLIC_ORIGIN` | from the request | The origin used in each mandate's MCP URL, such as `https://ujira.co`. Unset, it comes from `Host` and, with `UJIRA_TRUST_PROXY`, `X-Forwarded-Proto`. |
| `UJIRA_SIGN_IN` | `off` | `on` serves wallet sign in on `/v1` (`auth/challenge`, `auth/session`, `me`) and the principal and project routes (`principals`, `projects`), the API key routes (`api-keys`), and the recipient routes (`recipients`), and makes `/api/config` report `signIn: true`, so the dashboard asks people to sign in. It needs `UJIRA_PUBLIC_ORIGIN` set to the https origin the dashboard is served from, `UJIRA_KEY_ENCRYPTION_KEY`, `UJIRA_LABEL_HASH_KEY`, the `UJIRA_DB_*` URLs, and the migrations applied. The session is an HttpOnly, Secure, SameSite=Lax `ujira_session` cookie on `/v1`; only its SHA-256 is stored. |
| `UJIRA_KEY_ENCRYPTION_KEY` | none | 32 random bytes in base64 (`openssl rand -base64 32`). Seals every project's agent key and every recipient email and label with AES-256-GCM. Required with `UJIRA_SIGN_IN=on`, since every project gets its own agent key, made the first time a mandate needs it, and with `UJIRA_STORE=postgres` while the demo has a treasury, since it seals the demo's test recipient keys too; a malformed value refuses to start either way, and is never repeated in the refusal. Rotation is in `docs/runbooks/key-encryption-key-rotation.md`. |
| `UJIRA_LABEL_HASH_KEY` | none | A version, a colon and 32 random bytes in base64 (`printf '1:%s' "$(openssl rand -base64 32)"`). Recipient labels are found, and kept unique per mandate, by an HMAC of the label under a key derived per project from this one; the version is stored on every row. Never the key encryption key, which the server refuses. Required with `UJIRA_SIGN_IN=on`, by the worker role and by `db:seed`; a malformed value refuses to start either way, and is never repeated in the refusal. `UJIRA_LABEL_HASH_KEY_PREVIOUS`, in the same form, is set only while a rotation runs. See `docs/runbooks/recipient-labels.md`. |
| `UJIRA_RATE_LIMIT_KEY_BURST` | `100` | `/v1` requests one API key may make at once. Every request with a valid key spends that key's budget, so one busy key never slows another. A key the server has not looked up in the last 30 seconds also spends one request of its client address's budget first, as any key does that has to be looked up: once an address is out of budget, a key it sends is refused with `429` before any lookup, so made up keys cost no lookups or security events past that point. |
| `UJIRA_RATE_LIMIT_KEY_PER_SECOND` | `20` | How fast a key's budget refills, in whole requests a second. |
| `UJIRA_RATE_LIMIT_ADDRESS_BURST` | `120` | `/v1` requests one client address may make at once without a valid key: dashboard sessions, sign in, the OpenAPI document, and requests whose key is refused. An IPv6 caller counts by its /64. |
| `UJIRA_RATE_LIMIT_ADDRESS_PER_SECOND` | `10` | How fast an address's budget refills, in whole requests a second. Past either budget `/v1` answers `429 RATE_LIMITED` with `Retry-After`, every limited answer carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`, and the server logs `event=v1_rate_limited` with `limit=api_key` or `limit=client_address` (never the key or the address). The fee sponsor's daily cap logs `event=fee_sponsor_cap_reached` instead. The buckets live in Postgres, so a limit holds across instances. When Postgres cannot be reached the limit logs `event=v1_rate_limit_failed` and lets the request on, since every route that needs the database then answers `503 DB_UNAVAILABLE` itself. On the embed widget's routes, a page the token allows can read the 429, and any other refusal made before the route ran, with the same `Access-Control-Allow-Origin` as a normal answer and `Retry-After` exposed, so the widget can say how long to wait; no other page can. Past the address's budget, each server checks a token for that at most 5 times at once and once a second after, per address, so a flood of made up tokens stops costing lookups. When the token cannot be checked for that, the refusal stays unreadable and the server logs `event=v1_refusal_cors_failed`. |
| `UJIRA_STORE` | `file` | Where the console registry, the receipt log and the demo's test wallets are kept. `file` keeps the JSON files in the data folder; `postgres` keeps them in the database, which needs the `UJIRA_DB_*` URLs and the migrations applied, and is for the cutover only. Each console wallet gets its own principal and project there, and the public demo mandate's receipts sit under a principal of their own. Any other value refuses to start. One web process owns the store, as with the files. |
| `UJIRA_CONSOLE_DIR` | `console/dist` in the package | The built dashboard, served under `/app`. |
| `UJIRA_SITE_DIR` | `site` in the repository | The marketing site and the testnet proof page, served at the root. |
| `UJIRA_EMBED_DIR` | `embed/dist` in the repository | The built recipient widget, served under `/embed/v1/`. |
| `UJIRA_CANONICAL_HOST` | none | A host name such as `ujira.co`. When set, a page asked for on any other host (the platform URL, `www`) gets a 301 to `https://<host>` with the same path and query. `/api`, `/v1`, `/mcp`, `/m/<mandate>/mcp`, `/embed/v1/*` and `/healthz` keep answering on every host, so connectors and pages already pointed at an old URL keep working. Set it only once that host serves HTTPS. |
| `UJIRA_SDP_PROOF_URL` | `/instaward` | Demo. Where the dashboard links for proof of the SDP rail: a path on this server or an http or https URL. |
| `UJIRA_HORIZON_URL`, `UJIRA_FRIENDBOT_URL`, `UJIRA_PUBLIC_RPC_URL` | the public testnet ones | Network endpoints; the public RPC URL is the one browsers are told about. |
| `UJIRA_FACTORY`, `UJIRA_USDC_ISSUER`, `UJIRA_USDC_CONTRACT` | the testnet deployment | The mandate factory and the USDC the console uses. |

#### Keeping mandate entries alive

Soroban storage lives a set number of ledgers and is then archived, and the next transaction that touches an archived entry pays to restore it first. A mandate's money sits in the USDC contract's balance entry for the mandate, with its own lifetime, and the mandate never extends its allowlist or day usage entries itself. So the server runs a keep alive pass a minute after start and then every interval: for the demo mandate, every console mandate that is not revoked or expired, and the factory, it reads the live time to live of the instance, the code, the balance entry, and the allowlist and day usage entries of the recipients it knows, extends only those under the threshold, and restores any that are archived. Payout records are left to archive once their payout is over. Each run logs `event=mandate_entry_archived`, `event=mandate_entry_restored`, `event=mandate_entry_extended` with the transaction hash, and a closing `event=mandate_keepalive_run` line. While an entry stays archived, `GET /api/mandates/<mandate>` carries a `ledger_entries_archived` warning. A run reads before it sends, so a repeated run sends nothing.

Entries every mandate shares sit on a higher line: the factory's instance and code, and the code of every mandate, which is one Wasm they all run. The contracts extend those from inside whatever transaction finds them with fewer than 30 days left, and a sponsored prepare renews them itself below 31 days, a day earlier. Either way the renewal lands on some user's transaction, adding a send and a ledger to it. So the pass renews shared entries one interval above the prepare's line, 32 days at the default daily interval, and a pass on schedule always gets there first. The line follows the interval, and the threshold if that is set higher; the extension must stay above it, and the server refuses to start otherwise. A shared entry that is already archived is restored by the next pass, like any other. A sponsored prepare that finds one first has the fee sponsor restore it in a transaction of its own, then renew it, before the call is simulated again, so the principal is never charged for it; that restore is logged as `event=shared_entries_restored` with its fee and transaction hash, and a failed one answers `TX_FAILED` with reason `shared_restore_failed` and hands out no signing request. Without a fee sponsor the user's transaction restores it, at the user's own cost.

The pass and the sponsored prepare both send from the fee sponsor's account, and each transaction uses its next sequence number, so they take turns: one send at a time, from loading the account until the send is final. In one process the turns are a queue. With a database, as when sign in or the Postgres store is on, they also hold across every instance on it, through a Postgres advisory lock keyed on the sponsor account, so two containers overlapping during a deploy never send from the sponsor at once. Each reads the entries again on its turn, so a restore another instance already made is not paid for twice; the pass logs `event=mandate_entry_already_restored` then. A send refused because its sequence number was already used (`tx_bad_seq`), as by an instance still on an older release, is built again on the account loaded afresh and sent once more, logged as `event=fee_sponsor_sequence_retry` or `event=keepalive_sequence_retry`. A turn that does not come within 30 seconds answers `CHAIN_UNAVAILABLE` with `Retry-After` on `/v1` and reason `account_busy` on the console API, and sends nothing; without the database nothing is sent either, with reason `account_lock_unavailable`. A holder that stalls lets the lock go after 10 minutes. Fee bumps take no turn: the network never uses the sponsor's sequence number for them. Without a database, turns hold in one process only, so run one instance with a fee sponsor then.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_FEE_SPONSOR_SECRET` or `UJIRA_FEE_SPONSOR_KEY_FILE` | none | The account that pays for extensions and restores, as the transaction's source. Without it the pass only reads, logs and warns. |
| `UJIRA_KEEPALIVE` | `on` | `off` stops the pass. |
| `UJIRA_KEEPALIVE_THRESHOLD_LEDGERS` | `345600` (20 days) | An entry with fewer ledgers left is extended. Shared entries use the higher line above. |
| `UJIRA_KEEPALIVE_EXTEND_TO_LEDGERS` | `1036800` (60 days) | How far ahead an extended entry then lives. Above the threshold and the shared line, and below the network's 3110400. |
| `UJIRA_KEEPALIVE_INTERVAL_SECONDS` | `86400` | Time between passes. It also sets the shared line: 31 days plus one interval. |
| `UJIRA_KEEPALIVE_MANDATES_PER_RUN` | `200` | Mandates read in one pass; the rest get their turn on the next, round robin. |
| `UJIRA_KEEPALIVE_TRANSACTIONS_PER_RUN` | `50` | Transactions one pass may send; what is left waits for the next. |
| `UJIRA_KEEPALIVE_KEYS_PER_TRANSACTION` | `25` | Entries in one transaction. |

`UJIRA_TESTNET=1 npx vitest run test/keep-alive.testnet.test.ts` prints the live numbers for the demo mandate and the factory; add `UJIRA_TESTNET_KEEPALIVE_SEND=1` and a fee sponsor key to run one paid pass.

#### Fee sponsorship

Principals never need XLM. Every transaction a principal signs through UJIRA (create, fund, allow recipients, pause, resume, revoke, approve, reject, withdraw) is sent inside a fee bump that the fee sponsor pays. The principal's own envelope is checked against the signing request it was built from before anything is reserved or sent.

Each principal may use the sponsor up to a daily cap, counted across all of its projects for the UTC day and kept in Postgres, so every instance sees the same total. Two more caps sit on top: one per member, across every principal the signed in wallet sends for, since one wallet can make several principals, and one for everyone together, so no number of wallets can empty the sponsor. A transaction reserves the fee bump's maximum before it is sent and is settled at what the network charged once it is final; one the network refused without applying is released. Retrying the same signed envelope counts once. Past any cap nothing is sent: the API answers `429 RATE_LIMITED` with `Retry-After` set to the seconds left in the UTC day and a `reason` of `FEE_SPONSOR_PRINCIPAL_CAP`, `FEE_SPONSOR_MEMBER_CAP` or `FEE_SPONSOR_GLOBAL_CAP`, and the server logs `event=fee_sponsor_cap_reached` with the cap that refused. The sponsor's own balance is watched by the `fee_sponsor_low` alert above.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_FEE_SPONSOR_SECRET` or `UJIRA_FEE_SPONSOR_KEY_FILE` | none | The fee sponsor, the same account the keep alive pass pays from. Without it a principal pays its own fee. |
| `UJIRA_FEE_SPONSOR_DAILY_CAP` | `50000000` (5 XLM) | Stroops the sponsor pays for one principal in one UTC day. A testnet mandate create costs about 0.13 XLM. |
| `UJIRA_FEE_SPONSOR_MEMBER_DAILY_CAP` | `100000000` (10 XLM) | Stroops the sponsor pays for one signed in wallet in one UTC day, across every principal it sends for. |
| `UJIRA_FEE_SPONSOR_GLOBAL_DAILY_CAP` | `1000000000` (100 XLM) | Stroops the sponsor pays for everyone together in one UTC day. Raise it with the traffic. |
| `UJIRA_MAX_PRINCIPALS_PER_MEMBER` | `3` | Principals one wallet may own. Past it `POST /v1/principals` answers `409 PRINCIPAL_LIMIT_REACHED`. |
| `UJIRA_MAX_PROJECTS_PER_PRINCIPAL` | `10` | Projects one principal may have, Main included. Past it `POST /v1/projects` answers `409 PROJECT_LIMIT_REACHED`. |

A wallet that has never been used on Stellar has no account, so it could not sign even a sponsored transaction. The fee sponsor opens it with sponsored reserves: one transaction, built by the server and signed by the wallet in the console before the sponsor signs it, that creates the account with 0 XLM and adds its USDC trustline, with the 1.5 XLM of reserves locked in the sponsor's own account. UJIRA is never a signer on the account and nothing in the transaction can move the principal's funds. `GET /v1/account-sponsorship` says whether the signed in wallet has an account; `POST /v1/account-sponsorship/prepare` and `POST /v1/account-sponsorship/submit` open it, and the console does this as the first step of creating a mandate. The sponsor opens one account per principal and one per wallet, ever; a second is answered `409 ACCOUNT_SPONSORSHIP_REFUSED` with reason `ALREADY_SPONSORED`, and a wallet that already has an account `ACCOUNT_EXISTS`. The opening's fee counts against the fee caps above, and its reserve against a daily total for everyone, past which nothing is sent and the API answers `429 RATE_LIMITED` with reason `ACCOUNT_SPONSOR_GLOBAL_CAP`. How a principal who leaves gets the reserves back to UJIRA, or moves them to another sponsor, is in [ADR 0007](docs/adr/0007-sponsored-reserves.md).

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_ACCOUNT_SPONSOR_DAILY_CAP` | `300000000` (30 XLM) | Stroops of reserve the sponsor locks for new principal accounts in one UTC day, for everyone together: twenty accounts at 1.5 XLM. |

`UJIRA_TESTNET=1 UJIRA_FEE_SPONSOR_KEY_FILE=... npx vitest run test/fee-sponsorship.testnet.test.ts` makes a principal that holds only its reserve and has it sign a mandate create, sent with the sponsor paying.

#### Self verification

A recipient can prove who they are with Self Pre-KYC: an adult, OFAC screened, with nothing revealed to UJIRA. Self posts each result to `POST /v1/identity/self-webhook`, signed over the exact bytes it sent in the `self-signature` header (`t=<time>,v1=<HMAC-SHA256 of "<time>.<body>">`, refused more than 5 minutes either side of now). A genuine result is answered 200 with what it changed (`applied`, `duplicate`, `stale` or `ignored`); a bad signature, a body that is not a result, or a result for another environment or flow is answered 400 `WEBHOOK_SIGNATURE_INVALID`, `WEBHOOK_PAYLOAD_INVALID` or `WEBHOOK_REJECTED`. A replay changes nothing. Only references, statuses, a SHA-256 of the body and an HMAC of the nullifier are kept; the proof and any personal value are discarded. One person verified as a second recipient of the same principal, in any of its projects, is rejected as `duplicate_person`, written to the audit log and logged as `event=identity_duplicate_person`. Self out of credits logs `event=self_credits_exhausted`. Recipients carry `identity` on `/v1/recipients`, and the dashboard marks a verified one.

Self is off until all of these are set; with none set the webhook answers 404 and the dashboard says Self is coming. Half a configuration stops the server at start. The signature scheme and the payload fields are provisional until deliveries recorded from the Self account confirm them; Self's own verifier plugs in behind the same interface if they differ. Starting a session (the recipient's step in the widget) is built but not served until Self's session API can be called.

| Variable | Default | Meaning |
| --- | --- | --- |
| `UJIRA_SELF_FLOW_ID`, `UJIRA_SELF_FLOW_VERSION` | none | The Self Pre-KYC flow results must name. |
| `UJIRA_SELF_WEBHOOK_SECRET` | none | Self's webhook secret, at least 32 bytes in base64. Two, separated by a comma, while one is rotated. |
| `UJIRA_SELF_NULLIFIER_KEY` | none | At least 32 random bytes in base64 (`openssl rand -base64 32`). Keys the HMAC of each nullifier. Its own secret, so rotating the key encryption key does not make a verified person look new; never change it once results are stored. |
| `UJIRA_SELF_ENVIRONMENT` | `test` | `test` on testnet, `live` only on pubnet; anything else stops the server. |
| `UJIRA_SELF_EXCLUDED_COUNTRIES` | none | Comma separated ISO country codes the flow excludes. |

Every page of the product is served from this one server:

| Path | Serves |
| --- | --- |
| `/` | The marketing site (`site/index.html`). |
| `/instaward` | The testnet proof page (`site/instaward.html`). |
| `/assets/*`, `/data/*` | The site's images, scripts and evidence files. |
| `/app`, `/app/*` | The dashboard. Hashed files under `/app/assets/` are cached for a year; any other path under `/app` that is not a file gets the dashboard's `index.html`, so its own routes survive a reload. |
| `/embed/v1/ujira-embed.js` | The recipient onboarding widget (`embed/`), for any page to load: CORS open, cached for a day and served stale for a week while it revalidates. The path carries the major version, so a breaking change ships beside it as `/embed/v2/`. Any other path under `/embed` is a 404. |
| `/api/*`, `/mcp`, `/m/<mandate>/mcp`, `/healthz` | The API and MCP routes above. |
| `/v1/*` | The public API, described below. Like `/api`, it answers on every host. |

Old links get a 301: `/instaward.html` to `/instaward`, `/index.html` to `/`, `/app.html` to `/app`, `/?mock=1` to `/app?mock=1`, `/new` to `/app/mandates/new`, and dashboard sections at the root (`/mandates/...`, `/approvals`, `/payouts`, `/receipts`, `/recipients`, `/developers`) to the same path under `/app`. The console once kept its page in the hash (`/#/m/<mandate>`), which a server never sees, so the marketing page forwards those links to `/app` itself. Any other path is the site's 404 page. Pages are read only from inside their folder: a path with a `..` or hidden segment, a backslash or a NUL is a 404, and folders are never listed.

The faucet tops a wallet up rather than paying once, so a reviewer who spent their test USDC can always get more, and the test money flows back: a test recipient made by "Add a test recipient" is a throwaway wallet the server created, and the recycler returns whatever it is paid to the treasury. Its key is kept only in `test-wallets.json`, or with `UJIRA_STORE=postgres` only sealed in `demo.test_wallets` and opened just to sign the payment back, never logged and never returned by any route; the reviewer's own wallet key never reaches the server at all.

The SDP rail pays the person from a distribution account UJIRA controls, so it is the public demo mandate's only. A console mandate has no SDP rail, and the console never adds the distribution account to its allowlist; it reports `sdpAvailable: false` for every console mandate. `UJIRA_SDP_ASSET_ISSUER` must still be the console's USDC issuer.

`UJIRA_CONSOLE_URL=http://127.0.0.1:8080 npm run console:e2e` walks the whole console story against a running server with a throwaway wallet that signs the server-built transactions: onboard, sign in when the server has it on (and then checks that without the session a payout is refused, over the API and the MCP URL, and the recipients are masked), create, allow, fund, pay, an approval, SDP when the mandate offers it (a console mandate never does), pause and resume, receipts over the API and the mandate's MCP URL, then revoke and sweep, then waits for the test recipient's USDC to be recycled to the treasury and for the faucet cooldown, and tops up again. It saves the public transaction hashes to `evidence/console-e2e.json`.

### The nightly testnet run

`.github/workflows/nightly-testnet.yml` walks the product story on Stellar testnet every night at 02:17 UTC and on demand (`gh workflow run nightly-testnet.yml --ref development`). It builds the server, prepares a Postgres service container with `scripts/v1-e2e-db.sh`, and runs `scripts/v1-e2e-run.sh`, which starts both roles on `127.0.0.1` and runs `examples/v1-e2e.ts` against them. A throwaway principal wallet signs in, creates an organisation, a project and an API key, prepares, signs and funds a mandate, and the key adds a throwaway recipient. A 0.5 USDC payout goes in over HTTP (sent twice with one Idempotency-Key) and a 1.5 USDC payout over the MCP at `/v1/mcp`, above the 1 USDC approval threshold; the principal approves it with its wallet, the worker pays both, and both receipts are read and verified against the chain over HTTP and MCP. The principal then withdraws the rest and revokes the mandate, and both wallets send their test USDC back to the treasury. The evidence, ids and transaction hashes only, is kept as the `v1-e2e-evidence` artifact; every value is checked against an allowlist of public shapes before the file is written.

The keys come from the GitHub environment `testnet-nightly`, which only `development` may use: `UJIRA_AGENT_SECRET`, `UJIRA_EXECUTOR_SECRET`, `UJIRA_FEE_SPONSOR_SECRET`, `UJIRA_KEY_ENCRYPTION_KEY` for the server, and `UJIRA_TREASURY_SECRET`, which tops up the principal with 2.5 test USDC, for the run. These are testnet keys used only by this run. Without the environment, or with a secret missing, the run skips with a notice naming what is missing (never a value) and passes. The server never sees the treasury key and the run never sees the server's keys.

The same run works on a laptop with a local Postgres and `psql`:

```sh
UJIRA_E2E_DB_ADMIN_URL=postgresql://ujira:ujira@127.0.0.1:54329/ujira scripts/v1-e2e-db.sh ./e2e.env
npm run build
set -a; . ./e2e.env; . /path/to/testnet-secrets.env; set +a
UJIRA_E2E_PORT=18080 scripts/v1-e2e-run.sh   # writes evidence/v1-e2e.json
```

`scripts/v1-e2e-db.sh` only accepts a loopback database: it migrates as that superuser and sets fixed, published passwords on the service logins. A run takes about two minutes and moves 2 test USDC through the mandate.

### Uptime alerts

`.github/workflows/uptime.yml` checks ujira.co every 10 minutes (at 3, 13, 23 and so on past the hour) and on demand, and tells the team through one GitHub issue labelled `incident`. It runs `scripts/uptime-check.ts` on the runner's Node with no install, using only the workflow's own token with `contents: read` and `issues: write`; no secret is involved.

What is checked, each within 15 seconds:

- `GET /healthz` must answer 200 with `{"status":"ok"}`. Anything else, or no answer, is **down**.
- `GET /healthz/deep` must answer 200 with `status` `ok`, and no part may be `failing` or `stale`: the database, the chain RPC, the worker, the reconcile sweep, each retention prune and the newest off site backup (stale after 26 hours, `not_configured` before the first one is recorded; see `docs/runbooks/backups.md`). A 503 or `status` `down` (the database fails) is **down**; anything else that fails, such as a stale reconcile, prune or backup, a failing RPC or no answer from the deep check alone, is **degraded**. A part the service does not run reads `not_configured` and is fine; the worker does in production today.

How alerts arrive:

- A change of state needs two answers in a row that agree, a minute apart, so one slow answer pages nobody. Two failures with no incident open open one, titled `ujira.co is down` or `ujira.co is degraded`, with the times, a table of what failed and each failing answer, trimmed and scrubbed of anything shaped like a credential. The label is created if it is missing.
- While it stays open, the check comments when what fails changes (and the title follows), and otherwise once an hour. Two passes in a row comment with how long it lasted and close it.
- GitHub notifies everyone watching the repository of new issues and comments, by email and on github.com, as their notification settings say. Watch `qomiralabs/ujira-mcp` with at least "Issues" under "Custom" to get them. A failing run is also red in the Actions tab.
- The issue keeps the check's state in a hidden `uptime-check:state` comment in its body; leave it in place. Only an open `incident` issue carrying it is managed, so incidents people file by hand are left alone.

To silence it during a planned change, set the repository variable `UPTIME_SILENCE_UNTIL` to the end of the window as an ISO 8601 time with a zone, at most 24 hours ahead, then delete it after:

```sh
gh variable set UPTIME_SILENCE_UNTIL -R qomiralabs/ujira-mcp --body 2026-12-02T06:00Z
gh variable delete UPTIME_SILENCE_UNTIL -R qomiralabs/ujira-mcp
```

While silenced, each run still checks and writes what it saw to the run summary, but touches no issue and stays green. A value that is not a zoned time or is more than 24 hours ahead is ignored with a notice, so a forgotten silence cannot hide an outage for long. For a longer stop, disable the workflow with `gh workflow disable uptime.yml -R qomiralabs/ujira-mcp` and enable it again after.

To test the alert path, run it against a URL that fails: `gh workflow run uptime.yml -R qomiralabs/ujira-mcp --ref development -f target=https://example.com`. A test run shares the one incident with the scheduled runs, so two failing answers open (or comment on) the real incident issue, and the next scheduled run against ujira.co closes it once two answers pass. The decision rules are covered by `test/uptime-check.test.ts`, against fake answers and a fake issue tracker.

#### External monitor

An external UptimeRobot account (free plan) also checks `https://ujira.co/healthz/deep` every 5 minutes, with two monitors:

- An HTTP(s) monitor alerts when the endpoint answers anything but 200 or times out. The endpoint answers 503 when its `status` is `down`.
- A keyword monitor alerts when the body contains `degraded`. The endpoint answers 200 with `"status":"degraded"` when the RPC is failing or a job is late.

It exists because GitHub's scheduler ran the 10 minute workflow only once in about 32 hours after it was added. The external monitor is the fast signal; the workflow keeps the incident issue in step.

- Alerts go by email to the account owner's alert contacts. Access to the account is through the account owner.
- During a planned change, pause both UptimeRobot monitors as well as the workflow, and resume them after.
- Nothing secret is configured there; the health endpoint is public.

### Public API (`/v1`)

The versioned public API is being built under `/v1`, beside the routes above, which it does not change. Today it serves `GET /v1/ping` and `GET /v1/openapi.json`, the OpenAPI 3.1 document generated from the route schemas.

- Every answer carries a `Ujira-Request-Id` header. Quote it when asking for support; every server log line written for the request carries it as `requestId`.
- Every failure is `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`. A schema failure adds `details`, which names paths and issue kinds, never the values sent.
- Bodies are JSON (`Content-Type: application/json`) and at most 64 KB: a larger one answers `413 PAYLOAD_TOO_LARGE`, another type `415 UNSUPPORTED_MEDIA_TYPE`.

## Tools

| Tool | Input | Answer |
| --- | --- | --- |
| `quote_payout` | `recipient`, `amount`, optional `rail`, `task_id` | `decision`, `reason`, headroom (cap, threshold, budget left, daily left, free funds) |
| `request_payout` | `task_id`, `recipient`, `amount`, optional `rail` | the receipt: `outcome`, `reason`, `payout_id`, `request_tx_hash`, `tx_hash` |
| `payout_status` | `task_id` | on-chain status (`pending`, `approved`, `executed`, `rejected`, `cancelled`, `not_found`) and the receipt |
| `list_receipts` | optional `task_id`, `outcome`, `limit`, `verify` | receipts newest first, and with `verify` a cross-check of each |

Every input schema is strict: an unknown field is refused by name and its value is never echoed.

## Rails

A rail decides which on-chain destination the mandate pays for a recipient and how an approved payout is settled (`src/rails/rail.ts`). Rails have dotted ids. `stellar.wallet` pays the recipient's Stellar account directly and is the only rail product mandates use. `demo.sdp`, the Stellar Disbursement Platform, pays the person from a distribution account UJIRA controls, so it is a testnet demo feature only, in `src/demo`, and goes before mainnet. Other rails plug in through `createEngine(settings, { extraRails })`.

The rails' old names, `usdc` and `sdp`, are still accepted as `rail` in every tool and in the console API, so connectors set up before the rename keep working. Answers name the rail by its id, except the console API, which keeps the old names for the dashboard. The receipt file keeps the old names too, so a build from before the rename can still read it.

Nothing outside `src/demo` imports from it; a lint rule refuses it, and only the entry points (`src/mcp/main.ts`, `src/mcp/http-main.ts`, `src/server/`) compose the demo, and only when `UJIRA_DEMO_FEATURES` is on.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
```

The unit tests run the engine, the codec and every MCP tool against a fake RPC that holds an in-memory mandate, so they need no network. `test/server-process.test.ts` runs `src/server/main.ts` as a child process to check the roles, the signals and the exit codes. The database suites, everything under `src/db` and every `*.db.test.ts`, start one Postgres container and need a docker daemon: without one they fail rather than skip. Where docker is missing, run the unit tests alone with `npx vitest run --project unit` and let CI run the rest.

### Local Postgres

`docker-compose.yml` holds a Postgres 17 for local runs and the database tests, pinned by digest and published on `127.0.0.1` only:

```sh
docker compose up --detach --wait db   # start it and wait until it is healthy
docker compose down                    # stop it; add --volumes to delete its data
```

Its login, password and database are all `ujira`, fixed local values that no real database uses, on port 54329 so it never clashes with another Postgres on 5432 (set `UJIRA_DB_PORT` to move it). Point the database settings at it:

| Variable | Local value |
| --- | --- |
| `UJIRA_DB_MIGRATOR_URL` | `postgresql://ujira:ujira@127.0.0.1:54329/ujira` |
| `UJIRA_DB_APP_URL` | `postgresql://ujira:ujira@127.0.0.1:54329/ujira` |
| `UJIRA_DB_WORKER_URL` | `postgresql://ujira:ujira@127.0.0.1:54329/ujira` |

The local server has no TLS certificate, so turn TLS off in the database settings when you point them at it. The `ujira` login owns the database and is a superuser, so it bypasses row level security: use it to migrate and to create the test databases, never to prove tenant isolation. The app connects as `ujira_app` (section 8.3 of `docs/adr/0001-product-base.md`), a login the migrations create without a password; give it a local password with `ALTER ROLE` and point `UJIRA_DB_APP_URL` at it, and do the same for the worker's login and `UJIRA_DB_WORKER_URL`. The `local-db` CI job starts this service and logs in from the host with the URL above.

### Development seed data

With those settings (`UJIRA_DB_TLS=off`, the superuser in `UJIRA_DB_MIGRATOR_URL`, the `ujira_app` and `ujira_worker` logins in their URLs):

```sh
npm run db:reset   # drop the database, migrate it from empty, seed it
npm run db:seed    # seed what is there; a second run changes nothing
```

The seed (`src/db/seed.ts`) writes two principals, Acacia Labs with the projects Contractors and Bounties, and Baobab Studio with Creators. Each project has an agent key, mandates in USDC at scale 7, recipients with Stellar wallets (one with no trustline yet) and payouts in every status a payout can reach, `partly_paid` aside since nothing moves into it yet, with legs and receipts to match. It goes through the repositories as the app login, so every policy, trigger and status move applies. Every address is the strkey of a SHA-256 digest of a label, a valid testnet address that no one holds a secret for; the agent keys hold a placeholder that opens under no key. No job is queued for the seeded payouts, so run the server with `UJIRA_ROLES=web` against this data: a worker would find payouts it cannot advance on chain.

Both commands refuse to run unless every URL names the same database on a loopback host, or on the one host named in `UJIRA_DB_RESET_ALLOW_HOST` for a shared development server. A Render, Railway or Supabase host is refused even when named there, as are `NODE_ENV=production`, a `UJIRA_NETWORK` other than `testnet` and the server's own `postgres` and template databases. The reset drops the database with `DROP DATABASE ... WITH (FORCE)`, so it needs a login that may drop and create it.

### Importing the console's JSON files

`npm run db:backfill-recipient-labels` (or `node dist/server/backfill-recipient-labels.js` in the image) seals the labels of recipients written before labels were sealed and rehashes those on an earlier hash key, in short batches, safe while the server serves traffic and safe to run again; `--dry-run` counts and `--verify` checks every row. It runs as the schema owner through `UJIRA_DB_MIGRATOR_URL` and needs the server's two keys. The steps are in `docs/runbooks/recipient-labels.md`.

`npm run db:import-files -- --data-dir <dir>` (or `node dist/server/import-file-stores.js` in the image) brings `console-registry.json`, `receipts.json` and `test-wallets.json` into Postgres for the move to `UJIRA_STORE=postgres`: each console wallet becomes a principal with a `Main` project and itself as owner, receipts follow their mandate, the public demo's receipts go to their own principal, and test wallet keys are sealed under `UJIRA_KEY_ENCRYPTION_KEY`. It is idempotent, has `--dry-run`, prints counts per table from the files and from the database side by side with a digest of each, and exits 0 only when they match. It writes only to a database on this machine unless `--allow-remote-database` is given, and refuses once `UJIRA_STORE` is `postgres`. The cutover is in `docs/runbooks/import-file-stores.md`.

### Migrations on deploy

The server runs the pending migrations up before any role starts (`src/db/migrate-start.ts`), so the web role only takes traffic on a schema that is up to date:

- `UJIRA_DB_MIGRATOR_URL` unset: nothing runs, one log line says so, and the server starts as it did before it had a database.
- `UJIRA_DB_MIGRATOR_URL` set: every pending migration runs under the migrator login, over the pinned TLS, connecting directly on 5432 (the PgBouncer port is refused). A file marked `-- bootstrap` is refused under that login, so a deploy that carries one also needs `UJIRA_DB_BOOTSTRAP_URL`; with it, each file runs under the login it names. `UJIRA_DB_BOOTSTRAP_URL` without the migrator URL refuses to start.
- A failed or refused run exits 1 before the web role listens. The host's health check never passes, the deploy fails and the previous release keeps serving. A migration that fails rolls back whole (under the migrator alone, so do the files before it, up to any `-- no-transaction` file), and the next deploy starts again where the run stopped.
- Instances that start together wait for the migration lock: one runs the migrations and the others find nothing to do. An instance gives up after 5 minutes behind a run that never ends.
- The start step runs the SQL migrations only. The job queue's own tables are installed by the worker when it starts, or by `node dist/db/migrate-cli.js up` with `UJIRA_DB_WORKER_URL` set (see the worker section).
- The roles never hold the migrator or bootstrap login, which own the schema and are not bound by row level security. In the image, the entrypoint runs the step in a process of its own (`node dist/server/migrate-main.js`, with the same log lines and exit codes) and then starts the server with `UJIRA_DB_MIGRATOR_URL` and `UJIRA_DB_BOOTSTRAP_URL` removed from its environment, so they are not in its `/proc` environ either; the server then logs that its migrations ran before start. Run outside the image, the server deletes both from `process.env` as soon as its step is done. Either way the web and worker roles load only the app, worker and reader logins, so the service starts with no migrator URL at all and never opens a pool on one it is given. How to check a deploy is in `docs/runbooks/migrator-login.md`.

**Required before every production deploy.** Production keeps only the migrator URL, so its start step refuses any `-- bootstrap` file, the deploy fails its health check, and the site stays on the previous release until someone runs the file by hand. Check the release first, inside this repository with both commits fetched:

```sh
scripts/migrations-needing-bootstrap.sh <commit production runs> <commit to deploy>
```

It lists the files under `db/migrations` that the second commit has and the first does not (a renamed file counts, as the runner knows a migration by its name) whose second line is `-- bootstrap`, read exactly as the runner reads it. It exits 0 when there are none: deploy as usual. It exits 1 when there are any, and prints the steps to run them before deploying, from a workstation with the bootstrap login: a checkout of the release, `npm ci`, both login URLs read at a prompt so they stay out of the shell history, and `npm run db:migrate -- up`, which runs every pending migration under the login it names. Deploy straight after; the start step then finds nothing to run. It exits 2 on a usage error or a commit it cannot find. Its self test is `scripts/migrations-needing-bootstrap.test.sh`, which the `migrations` CI job runs, and `src/db/migrations-needing-bootstrap.test.ts` checks that it marks exactly the committed files the runner runs under the bootstrap login.

The previous release runs on the new schema until the new one is healthy, which is why every migration is expand and contract. The same run is a command in the image: `node dist/db/migrate-cli.js up`.

`scripts/lint-migrations.sh` lints the up section of every migration with [squawk](https://squawk.dev), and the `migrations` CI job runs it after its self test, `scripts/lint-migrations.test.sh`. An index built without `CONCURRENTLY`, a constraint added without `NOT VALID`, or a statement with no `lock_timeout` fails it. Fix the migration, or accept the finding in the file with `-- squawk-ignore <rule>` on the line before the statement and a comment saying why. The findings in the migrations written before the lint are accepted, each with its reason, in `scripts/migration-lint-baseline.txt`, which can only shrink. To run it locally, put the squawk release CI pins on your PATH or name it in `SQUAWK`.

The database suites migrate as a superuser, which can always become any role. Render's default user is not one: it has `CREATEROLE` and `CREATEDB`, no `BYPASSRLS`, and owns the database, and on Postgres 16 and later the creator of a role holds it with ADMIN alone, which cannot `SET ROLE`. So a migration that hands an object to a role it created, or becomes that role, works in the suites and fails on Render. A migration that acts as a role other than `ujira_owner` from the bootstrap session first makes sure the session can become it, with the version checked block the roles migration uses (`pg_has_role(..., 'SET')`, and `grant ... with set true` on 16 and later). `scripts/migrate-like-render.sh` checks every migration against that login: on a fresh, loopback Postgres it makes such a login owning a new database, then runs every migration through `npm run db:migrate` with the bootstrap and migrator logins, up, down and up again, installs the job queue as the worker, and runs up once more, which must find nothing to do. The `migrations-render` CI job runs it on the Postgres image pinned in `src/db/testing/image.ts`; locally any fresh Postgres 16 or later on a loopback address will do:

```sh
docker run --detach --name rehearsal-db --publish 127.0.0.1:5432:5432 --env POSTGRES_PASSWORD=rehearsal postgres:17.6
UJIRA_REHEARSAL_ADMIN_URL=postgresql://postgres:rehearsal@127.0.0.1:5432/postgres scripts/migrate-like-render.sh
docker rm --force rehearsal-db
```

## Database backups

`.github/workflows/backup.yml` runs `scripts/db-backup.sh` every night and on demand, in the GitHub environment `backups`: `pg_dump` in custom format as the read only `ujira_backup` login, encrypted with [age](https://age-encryption.org) to public keys only, uploaded to a Cloudflare R2 bucket under a dated key with a checksum file beside it, and anything older than 30 days pruned. It refuses a login with more than read rights, and any table that would hide rows from the dump. A run that does not succeed opens or comments on an issue labelled `incident` (`scripts/backup-incident.sh`), and the next success closes it. `scripts/backup-store.ts` is the small S3 client both use, with Node's built ins only. The secrets, the keys, the first run and what to do when it fails are in `docs/runbooks/backups.md`.

`scripts/db-restore.sh --identity <age key file>` restores the newest backup (or `--key <key>`) into a throwaway Postgres it starts in docker, after checking the checksum, and refuses a hosted database or the host of any database URL in its environment. It then checks the migrations against this checkout, the tenant catalog rules, tenant integrity and the rows of every table, and prints a report with the time of each phase ending in `RESULT: PASS` or `RESULT: FAIL`. The restore drill, who holds the keys and the drill log are in `docs/runbooks/restore.md`.

## Dashes

No file may contain an em dash or an en dash. `scripts/check-dashes.sh` searches the content git holds for every tracked file, prints each hit as `path:line:text` and exits 1 on any. Every file is read as text, so a NUL byte cannot make one look binary and skip the check; a file is skipped only when its extension is one of a short list of binary formats and its content starts with that format's signature. A dash in a path fails too, reported as the path with a note, and both kinds are reported in one run. Staged content counts; an edit left only in the working tree does not, and a commit time check covers that. `scripts/test-check-dashes.sh` is its self test. The `dashes` CI job runs the self test, then the check, and the check still reports when the self test fails. Both scripts are shared with ujira, ujira-contracts and ujira-docs, identical apart from the licence header, so a change is made in all four.

## Invisible characters

Literal bidirectional controls and invisible characters can make text read differently from what it is, and they do not show in review. `scripts/check-invisible-characters.py` reads the committed content of every tracked file, plus file names and symlink targets, prints each hit with its path, line and code point, and exits 1 on any. It rejects the Unicode categories Cf, Zl and Zp, control characters other than a tab, a line feed and a carriage return before a line feed, and the other default ignorable characters. Anything that needs one must write it as an escape.

It also rejects the look-alikes U+00A0, U+202F and U+2212, unless the file is listed in `scripts/invisible-characters-allowlist.txt`. Add a file there only with a reason in review.

Binary files are recognized by their content, not their name alone, and text hidden after a valid header is still read. The script is a copy of the one in `ujira-contracts`. `scripts/test-check-invisible-characters.sh` is its self test, and CI runs both in the `invisible-characters` job.

```sh
scripts/check-invisible-characters.py
scripts/test-check-invisible-characters.sh
```

CI pins the Unicode version the character tables must be, with `--unicode-version`. A local Python on a newer version is fine without the flag.

## Tool downloads

Every tool `.github/workflows/ci.yml` downloads retries with a time limit and is followed by its checksum check, so a passing 504 from a release host does not fail a job, and a retry never accepts whatever came back. `scripts/check-workflow-downloads.sh` fails on a `curl` that does not do both, and `scripts/check-workflow-downloads.test.sh` is its self test, including against a real server that answers 504. The same scripts are in `ujira`, `ujira-contracts`, `ujira-mcp` and `ujira-docs`, identical below the licence header.

## Pull requests

Every pull request starts from `.github/pull_request_template.md`: the linked issue, what and why, the tests run with their output, docs, a checklist, the reviews the change type needs, and the merge rules (squash only, and any commit after an approval needs review again). `scripts/check-pr-template.sh` fails if the template loses any of these or stops being plain ASCII, and `scripts/check-pr-template.test.sh` proves it; CI runs both. `.github/CODEOWNERS` names the owner of each top level path. It is advisory: on the current GitHub plan branch protection cannot require code owner review (qomiralabs/ujira#229).

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `development`, `staging` and `main`, with read-only permissions. Its `checks` job runs the pull request template check, the tool download check and the self tests of all three, and of the two test run checks below. Its `secrets` job lints the workflows with actionlint and runs the secret scan below. Its `dashes` job runs the dash check described under Dashes. Its `server` job installs from the lockfile with no install scripts, then runs `tsc`, eslint with zero warnings, the prettier check, vitest with coverage and `npm audit --omit=dev`, within 10 minutes. The vitest run covers the unit tests and the database suites together: it pulls the pinned Postgres image with retries, starts it through the runner's docker and migrates a template database from `db/migrations`, so a broken migration fails every database suite. After the run, `scripts/check-db-suites.sh` fails unless every database suite tracked in git (under `src/db`, or named `*.db.test.ts`) ran and passed with no test skipped, and `scripts/check-test-output.sh` fails if the output carries a test container password or a postgres URL with a password in it, reporting the line number only. Its `console` job does the same in `console/` (vitest without coverage), then the production `vite build`, the license allowlist and the production audit. Its `console-e2e` job builds the console and runs its Playwright flows in mock mode at 375, 768 and 1440 wide in light and dark, with the Chromium build the locked Playwright release names, and keeps the screenshots as the `console-screenshots` artifact for 14 days. Its `image` job builds the `Dockerfile` and runs `scripts/check-image.sh` against it, which starts the image with each value of `UJIRA_ROLES` and checks `/healthz`, the missing listener of the worker role, the refusal of an unknown role and a clean stop within 20 seconds, web first; it makes a throwaway unfunded key for the run and never prints it. Its `local-db` job starts the Postgres in `docker-compose.yml` and logs in from the host. Its `backups` job runs `scripts/db-backup.test.sh`: a database migrated the way Render's is (`scripts/migrate-like-render.sh`) and seeded, backed up to a local S3 compatible server, with the refusals, the checksum, the decryption, the contents of the dump and the 30 day prune checked, then `scripts/db-restore.test.sh` restores that backup and checks the report passes and every table matches the source, after the restore refused a Render host, the backed up host, a tampered backup and the wrong key; the `checks` job runs the incident issue's self test, `scripts/backup-incident.test.sh`. Its `embed` job does what the `console` job does in `embed/`, where the build also fails when `ujira-embed.js` and its chunks are over 60 KB gzipped, then runs the Playwright and axe browser tests against the built file. The server, console and embed jobs run on Node 22, the line the image runs, at the exact version in `NODE_VERSION`. Once the install succeeds, every later step reports even when an earlier one fails. Every action is pinned to a full commit SHA, and actionlint and gitleaks are release binaries checked against a SHA-256 in the workflow; bump a version and its hash together.

## Secret scanning

The `secrets` job in `.github/workflows/ci.yml` runs `scripts/secret-scan.sh` with gitleaks 8.30.1 (MIT licensed), downloaded from its GitHub release and checked against a pinned SHA-256. It checks out the full history and scans every commit reachable from the checked out commit, not only the change, so a key that was committed and later deleted still fails. Merge commits are scanned against each parent, so a key added while resolving a merge is found, and every file is read as text, so a `.gitattributes` entry such as `-diff` or `binary` cannot hide one. The scan refuses a shallow clone and fails unless gitleaks reports scanning exactly the commits it should: every commit with a change in a file it does not delete (commits that only delete, rename or change a mode have nothing to scan). Findings are redacted in the log.

Two limits apply to any line based scanner. Binary files are handed to gitleaks as text, so a key stored as plain text inside one is found, but a compressed or encoded one is not; a commit that only adds binary files still passes. A token split across lines, or assembled from pieces in code, is not caught either. To cover the first, the scan also refuses, by name and in any case, any commit in the history that adds or changes a key or env file, binary or not: `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.p8` and `.der` files, private ssh keys such as `id_rsa` or `id_ed25519` (their `.pub` halves are allowed), and `.env`, `.env.*`, `.envrc` and `*.env` files other than `.env.example`. Names are read unquoted, so non-ASCII names are checked too. Key material and environment values belong in the secret manager.

`.gitleaks.toml` holds the default rules of gitleaks 8.30.1 with upstream's global allowlist removed, so lockfiles, `node_modules`, images, `.pem`, `.key` and `.log` files, `go.sum` and files named `gitleaks.toml` are scanned like any other file. Upstream rule allowlists that list sample keys or passwords (for the GCP API key and NuGet password rules, and one hex stopword) are removed too. The rule allowlists that remain only drop placeholders, words and template syntax, and the self test scans the file with every allowlist stripped so no key shaped literal can return. Its header names the upstream file, its hash and every edit. Inline `gitleaks:allow` comments are ignored and any `.gitleaksignore` fails the scan, so `.gitleaks.toml` is the only allowlist. Each allowlist entry must cover a single synthetic test fixture and say why it is safe; path wide and rule wide exclusions are not allowed.

On pull requests the scan reads `.gitleaks.toml` from the base branch rather than from the change, so an edit to that file in a pull request does not change the rules that pull request is scanned with; the edit takes effect once it is merged. This is not a complete guarantee: a pull request can still edit `scripts/secret-scan.sh` or the workflow, and review is the control for those. A base branch without `.gitleaks.toml` gets the gitleaks built in default rules, never an empty set, and for that run upstream's global allowlist and its path skips apply again.

`scripts/secret-scan.test.sh` plants generated fake keys in throwaway repositories and checks that each one fails: in an ordinary commit, in a commit later deleted, behind `gitleaks:allow`, behind a `.gitleaksignore`, in a merge resolution, in files marked `-diff` or `binary`, in each path upstream skips (lockfiles, `node_modules`, `.svg`, a text `.png`, `.pem`, `.key`, `.log`, `go.sum`, any `gitleaks.toml`), and in a pull request that tries to replace the rules. It checks that key and env files are refused, also when removed later and with non-ASCII names, that `.pub` keys and `.env.example` pass, that delete only, rename only, mode only, binary, symlink and empty commits pass with the commit count matched exactly, and that `.gitleaks.toml` itself holds no key shaped literal. Both scripts run locally once gitleaks is installed (`brew install gitleaks`):

```sh
scripts/secret-scan.sh
scripts/secret-scan.test.sh
```

A manual run of gitleaks must pass the config as an absolute path, as `scripts/secret-scan.sh` does (`--config "$PWD/.gitleaks.toml"`, not `--config .gitleaks.toml`). When a relative config path matches the path of the file inside the repository, gitleaks silently skips findings in the config file itself.

Merging: this repository must stay squash-only. A pull request branch may hold commits, such as test probes or fixups, that never reach `development` only because every merge is a squash merge, and the scan on `development` relies on that. Enabling merge commits or rebase merging requires revisiting the secret scan first.

Keep `.env` files untracked; only `.env.example` belongs in git.
