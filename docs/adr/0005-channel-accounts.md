# ADR 0005: channel accounts for parallel payout execution

- Status: accepted
- Date: 2026-12-04
- Scope: the chain adapter, the payout jobs, the worker's scheduled tasks, `/healthz/deep`
- Issue: #99

## 1. Problem

Every Stellar transaction carries its source account's next sequence number, and the network takes at most one transaction per source account in each ledger. Every payout execute had the executor as its source, so however many workers ran, payouts executed one per ledger, about one every five seconds, and executes sent together were refused with `txBadSeq` and waited for a retry.

## 2. Options

| Option                                                                          | For                                                                                  | Against                                                                              |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| A. More executor keys on each mandate                                           | Each key has its own sequence number                                                 | Every mandate must name every key; adding one needs every principal to sign a change |
| B. Channel accounts as the transaction source, the executor as operation source | No contract or mandate change; the executor still authorizes; channels added at will | A pool of accounts to fund, top up and keep apart across instances                   |
| C. The executor's authorization as a signed Soroban auth entry, any source      | Same throughput as B                                                                 | Two simulations per send, and auth entry expiry to manage, for nothing B lacks       |

## 3. Decision

B. A channel is an account of UJIRA's own. It is the transaction's source, so it pays the fee and supplies the sequence number, and it signs for that alone. The executor is the source of the `execute` (and lapsed `cancel`) operation and signs the transaction, so the contract's `require_auth` sees the executor exactly as before. A channel holds only XLM for fees and has no trustline: UJIRA stays non custodial, and the mandate never sees a channel.

- One send per channel, across instances, through the transaction level advisory lock of #262 keyed on the channel's account. The pool tries each channel with a short wait and moves on, round robin from a random start per process.
- A lease of 3 minutes, above the 2 minute send bound: a stalled send lets its channel go locally and in Postgres (the transaction's idle timeout). A send that lands late makes the next one on that channel fail `txBadSeq` before anything applies; the gateway builds again on a fresh load and sends once more, and the payout's legs move to the new hash before it goes out.
- Idempotency is unchanged: the hash is recorded on the legs before every send, a retry on any channel looks that hash up first, and the contract executes a payout once at most.
- Keys are sealed under the key encryption key, bound to network and account, in `ops.channel_accounts`, which only the worker login reaches. The table sits in `ops` because it belongs to no tenant.
- The worker's `channels.upkeep` cron makes, funds (from the fee sponsor, on its turns) and tops up channels, and records the pool's state for `/healthz/deep`.

## 4. Interfaces

- `ChannelPool` and `ChannelAccounts` in `src/chain/channels.ts`; the Stellar adapter takes an optional pool. Callers of the adapter do not change.
- `InvokeOptions.source` on the Soroban gateway.
- Migration `1800000000054_channel_accounts.sql`, expand only, no new role.
- Settings: `UJIRA_CHANNELS`, `UJIRA_CHANNEL_FUND_STROOPS`, `UJIRA_CHANNEL_LOW_STROOPS`. `npm run channels:upkeep` runs one pass.

## 5. Failure modes

- No channel free within 30 seconds: `UNAVAILABLE` `account_busy`, nothing sent, the job retries.
- The channel list cannot be read: the last list read stays in use; with none, the executor is the source, as before.
- A channel runs out of XLM: its sends fail before applying, the upkeep tops it up within 5 minutes, and the health check reads `low` meanwhile.
- A row whose key does not open is left out of the pool and logged by id.
