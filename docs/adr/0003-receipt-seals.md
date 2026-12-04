# ADR 0003: receipt seals, signed and anchored on chain

- Status: accepted
- Date: 2026-12-04
- Scope: receipts, the worker's scheduled tasks, the chain adapter and `/v1/receipts`
- Issue: #237

## 1. Problem

A paid receipt can be checked against the transaction that paid it. A receipt of a payout that never paid (blocked, rejected, cancelled, failed) names no transaction, so today it can only be read from our own rows, and those are the receipts a principal most needs to show later: the agent tried to pay someone off the allowlist, over a cap, or after the mandate was paused, and the mandate said no. Anyone checking such a receipt has to trust UJIRA's database.

## 2. Options

| Option                                                                   | For                                                                                                                    | Against                                                                                                 |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A. Sign each receipt's document hash at issue, and nothing else          | Cheap, offline to check                                                                                                | UJIRA could sign a changed document later; nothing fixes when it was declared                           |
| B. Publish each document hash on chain                                   | Public time for every receipt                                                                                          | One transaction per receipt: cost and throughput grow with payout volume                                |
| C. Sign at issue, then publish a signed Merkle root per project per hour | Each receipt is signed at once and gets a public time within the hour, for one transaction per active project per hour | A batch table and a sweep to run                                                                        |
| D. A third party notary or IPFS pinning service                          | No chain transaction of our own                                                                                        | A new vendor, cost and account outside the stack, and a public record we do not control the lifetime of |

## 3. Decision

C. Every receipt gets a seal in the transaction that issues it: the SHA-256 of its canonical document and an Ed25519 signature over it with the receipt key. An hourly worker sweep batches each project's new seals into a Merkle tree, signs the root with the same key, and publishes the root as the hash memo of a Stellar transaction from the receipt key's own account. The chain gives the root a ledger close time and names the account that sent it, so anyone can tell who declared each receipt and by when, with a Stellar explorer and any Ed25519 library. Paid receipts keep the chain check they have.

This answers the issue's two questions: anyone outside the project may check (the proof is self contained and the check route is open), and seals are signed per receipt and published in batches.

## 4. Interfaces

- Tables `ujira.receipt_seals` (one per receipt, keyed by tenant and receipt) and `ujira.receipt_seal_batches`, migration `1800000000048`, expand only, no new role.
- `DigestPublisher` in the chain adapter: `publishDigest(digest, signer, o)` and `digestRecord(txHash, o)`. Only the Stellar adapter knows the memo and the account.
- `GET /v1/receipts/{id}/proof`, `GET /v1/receipts/keys`, `POST /v1/receipts/check`, and a `seal` field added to `GET /v1/receipts/{id}/verify`. Nothing existing changes shape.
- Settings: `UJIRA_RECEIPT_SIGNER_SECRET` or `UJIRA_RECEIPT_SIGNER_KEY_FILE`, `UJIRA_RECEIPT_PAST_SIGNERS`.
- The formats a third party needs are in `docs/receipts.md`.

## 5. Failure modes

- No receipt key: seals are written with the hash only and the sweep does not run. Setting a key later batches, signs and publishes them all.
- The chain is down or the account has no XLM: batches wait and are tried hourly, counted per batch, up to 48 tries, then logged as `receipt_batch_dead_letter`. No payout or receipt waits on it.
- A publication whose answer was lost may have landed; it is sent again, and a root on chain twice proves the same thing.
- A changed row: the seal pins the hash at issue, so a document that reads differently later fails the check.

## 6. Data rules

Seals and batches carry principal and project, under the same row level policies as receipts. Neither holds a destination or an amount: only hashes, signatures and proofs. The sweep's one read across tenants is a definer function answering tenant ids only. One seal per receipt is a primary key.

## 7. Tests

Units for the tree, the signatures, every kind of tampering, the publication check, the adapter's transaction and the sweep; database tests for sealing at issue, the sweep over a chain in memory and the checks of paid, blocked and tampered receipts; the tenancy matrices for the new repository.

## 8. Rollout and rollback

The migration only adds. Without the key set, nothing is signed or published, and every route answers as before plus the new fields. Rollback is to unset the key; seals already written stay valid.

## 9. Revisit when

One transaction per active project per hour stops scaling, at about a thousand active projects in an hour on one account. Then publish one root over the hour's project roots instead.
