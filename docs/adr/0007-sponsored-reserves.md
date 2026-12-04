# ADR 0007: sponsored reserves for principals with no Stellar account

- Status: accepted
- Date: 2026-12-04
- Scope: the chain adapter, `/v1/account-sponsorship`, the console's create flow, the fee sponsor's caps
- Issue: #102

## 1. Problem

A principal signs in with a wallet (Freighter, Albedo, a passkey). A wallet that was never used on Stellar has a key and no account, and an account only exists once someone sends it at least the network's minimum balance in XLM. Fee bumps already pay every fee a principal would owe, but they cannot help here: a transaction needs an existing source account, and the factory call that creates a mandate is sourced from the principal. So a principal with a fresh key gets stuck at the first signature of the create flow (`account_not_found`), and the only way out was to go and buy XLM, which the product promises they never need.

## 2. Options

| Option                                                                                                                                                                                             | For                                                                                                                                                                                                                                                                        | Against                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Send each new principal 1.5 XLM from a UJIRA account (create account with a starting balance)                                                                                                   | One operation, every wallet understands it                                                                                                                                                                                                                                 | The XLM is the principal's from then on: UJIRA has given money away, cannot get it back, and has nothing to stop the same person draining it with many keys. It also mixes UJIRA's funds into an account it does not control |
| B. Sponsored reserves (CAP-33): the sponsor begins sponsoring, creates the account with 0 XLM, the new account adds its USDC trustline and ends the sponsorship, in one transaction signed by both | The reserve stays in the sponsor's own account, locked against the sponsored entries; nothing is given to the principal and nothing of theirs is held. It comes back when the entries go. The new account holds a USDC trustline at once, so it can take its first deposit | The sponsor is the transaction's source, so it uses the sponsor's sequence number between prepare and submit                                                                                                                 |
| C. A custodial or smart wallet account that UJIRA controls                                                                                                                                         | No reserve per principal                                                                                                                                                                                                                                                   | UJIRA would hold principal funds or keys: refused outright, UJIRA is non custodial                                                                                                                                           |
| D. Leave it to the principal (an exchange withdrawal, a friend)                                                                                                                                    | Nothing to build                                                                                                                                                                                                                                                           | The principal is stuck in the first minute, which is the problem                                                                                                                                                             |

## 3. Decision

B. The server builds one transaction:

1. `BeginSponsoringFutureReserves(sponsoredId = principal)`, source the sponsor;
2. `CreateAccount(destination = principal, startingBalance = 0)`, source the sponsor;
3. `ChangeTrust(USDC)`, source the principal;
4. `EndSponsoringFutureReserves`, source the principal.

The transaction's source is the sponsor (the account it opens does not exist yet to be one), so the sponsor also pays its fee directly; no fee bump is involved. The principal's wallet signs first, in the console; the server checks the envelope is exactly the one it prepared and stored, that it is exactly these four operations, and that the wallet signed it, and only then does the sponsor sign and send it. The sponsor is never added as a signer on the account and none of the operations can move anything the principal holds: the two the principal authorises only add a trustline and close the sponsorship.

The sponsor is the fee sponsor account that already pays every fee bump, so the alert on its balance (`fee_sponsor_low`) covers this too, and every send goes through that account's turns (`src/chain/turns.ts`), the same in process queue and cross process lock that the shared entry renewals and the keep alive pass use. Reading the sponsor's sequence at prepare also takes a turn, so a send already under way lands before the sequence is read.

## 4. Interfaces

- `AccountSponsor` in `src/chain/adapter.ts`: `sponsorsAccounts`, `accountExists(owner)`, `prepareAccountOpening(owner)` answering `exists` or a request, `submitAccountOpening(signedXdr, expected, o, budget)`. Only the Stellar adapter (`src/chain/stellar/account-opening.ts`) knows the operations.
- Routes: `GET /v1/account-sponsorship`, `POST /v1/account-sponsorship/prepare`, `POST /v1/account-sponsorship/submit` (Idempotency-Key). A dashboard session only; an API key has no wallet.
- New error code `409 ACCOUNT_SPONSORSHIP_REFUSED` with reason `ACCOUNT_EXISTS`, `ALREADY_SPONSORED` or `SPONSOR_OFF`. Past the daily total, `429 RATE_LIMITED` with reason `ACCOUNT_SPONSOR_GLOBAL_CAP` and `Retry-After` to the next UTC midnight. The fee caps answer as they always have (`FEE_SPONSOR_*_CAP`).
- Table `ujira.account_sponsorships`, expand only, no new role, no bootstrap login.
- Setting `UJIRA_ACCOUNT_SPONSOR_DAILY_CAP`, stroops of reserve for everyone per UTC day, default `300000000` (30 XLM, twenty accounts).

## 5. Cost and caps

Measured on the operations, at today's base reserve of 0.5 XLM: an account takes two base reserves and a trustline one, so the sponsor locks **1.5 XLM per principal** (`15000000` stroops), plus a fee of at most `40000` stroops (four operations at the sponsor's own inclusion bid; the network charges 400 stroops when it is not busy).

- One account per principal and one per wallet, ever: two unique indexes over the rows that hold a reserve (`reserved` or `created`). A per principal daily cap would be looser than this, so there is none. A wallet that is a member of several principals is opened once.
- A daily total of reserves for everyone, read by one definer function under a transaction lock, so racing principals queue and cannot both pass. This is what bounds a crowd of fresh wallets making principals: at the default, the sponsor's locked balance grows by at most 30 XLM a day.
- The opening's fee counts against the fee sponsor's existing daily caps per principal, per member and for everyone, like any transaction the sponsor pays for.

The reserve and the fee are counted before anything is sent and given back when the network never took it. A submit whose answer was lost stays counted until its envelope's time bounds have passed (plus a minute), and the next read then settles it or gives it back from what the chain shows.

## 6. When a principal leaves

Sponsoring gives UJIRA no power over the account. What happens to the 1.5 XLM:

- **The principal removes the trustline** (it must hold no USDC): that entry's 0.5 XLM is released back to the sponsor at once.
- **The principal merges the account away** (`AccountMerge`, once it has no trustlines or other entries): the account's 1 XLM comes back to the sponsor. Whatever XLM the principal added goes to the merge destination, as always.
- **UJIRA revokes the sponsorship** (`RevokeSponsorship`, sent by the sponsor): the principal then pays its own reserves. The network refuses it unless the account holds enough XLM of its own to cover them, so UJIRA can never strand an account by revoking. This is how UJIRA recovers a reserve from a principal who has since funded their own account.
- **Transfer to another sponsor**: the sponsor sends `RevokeSponsorship` inside a `BeginSponsoringFutureReserves`/`EndSponsoringFutureReserves` pair from the new sponsor, signed by both. The principal's new provider can take the reserves over this way without the account being touched.
- **The principal simply leaves**: the reserves stay locked in the sponsor's account for as long as the account and trustline exist. That is the cost the daily total bounds.

None of these is automated yet. Recovering reserves from accounts that have funded themselves is a sweep for later, and needs no schema change: the rows already name each account.

## 7. Failure modes

- The sponsor sent something else between prepare and submit (a shared entry renewal, the keep alive pass, another opening): the network would refuse a reused sequence, so the adapter compares the sequence first, sends nothing, gives the reserve and fee back, and answers `SIGNING_REQUEST_MISMATCH` with reason `sponsor_sequence_moved`. The console prepares again and asks for one more signature. Fee bumps do not use the sponsor's sequence, so ordinary principal traffic never causes this; concurrent openings can.
- The network refuses it before applying it: released. It applies and fails: the fee is settled, the opening released, and it can be prepared again.
- A stored envelope changed by anyone: refused before the sponsor signs, because the four operations are checked on the stored envelope itself, not only its hash.
- The wallet already has an account (it was funded some other way): nothing is built.

## 8. Test strategy

Unit tests on the adapter with a network in memory that keeps sequence numbers (`src/chain/stellar/account-opening.test.ts`), the routes and service end to end with a network that keeps balances, trustlines and who sponsors what (`test/account-sponsorship.test.ts`): an account is created with the sponsor's reserves and fee, a second request is refused (same wallet, another wallet of the principal, another project), the daily total and the fee caps refuse and send nothing, a principal with an account is not sponsored, and the signed transaction holds nothing that could move the principal's funds. Database tests pin the unique indexes, the daily total under races between principals, the transitions, the grants and the cross tenant matrix. The console test walks a wallet new to Stellar through the create flow.

## 9. Rollout and rollback

The migration only adds a table, a function and transitions. The routes are served wherever the sign in routes are; a server without a fee sponsor answers `sponsorAvailable: false` and refuses with `SPONSOR_OFF`, and the console then asks for a little XLM, as before. Rolling back the code leaves the table unused.

## 10. Why not the others

A gives away XLM that no cap can take back. C breaks the non custodial rule. D leaves the problem where it was.

## 11. Revisit when

- Openings collide on the sponsor's sequence often enough to annoy: give each opening its own source with channel accounts, keeping the sponsor as the sponsor of the reserves.
- The daily total is reached on real signups: raise it, with the sponsor's balance.
- Locked reserves grow large: build the recovery sweep in section 6.
- Base reserve changes by validator vote: update `BASE_RESERVE_STROOPS`.
