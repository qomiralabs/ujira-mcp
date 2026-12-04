# ADR 0005: erasing a recipient's personal data, and keeping it erased through a restore

- Status: accepted for the build. The legal review of what must be kept, and for how long, is open: counsel signs off on section 8 before mainnet.
- Date: 2026-12-04
- Issue: qomiralabs/ujira-mcp#107
- Amends: ADR 0001 section 8.5, the row "Recipient labels and emails: erasure rules are settled before mainnet"
- Companion: `docs/privacy-review.md` lists every personal field the product stores, and `docs/runbooks/recipient-erasure.md` is the operator's procedure.

## 1. Problem

A principal pays people. To do it we store who those people are to the principal: a label, sometimes an email, the wallets they are paid at, proofs that they control those wallets, the result of an identity check, invite links, and copies of all of these in stored API answers and the old console's tables. A person can ask for that to be erased, through the principal or directly to us.

Two things pull the other way. The money records must stay: a payout, its legs and its receipt are what the principal and an auditor rely on, and a receipt is checked against the public chain by its mandate, destination and amount. And a backup holds whatever the database held the night it was taken, so an erasure undone by a restore is not an erasure.

## 2. Options

### 2.1 How the data is erased

| Option                                                                                                      | For                                                                                                               | Against                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Erase in place: overwrite or delete every copy in one transaction, keep a ledger of erasures             | Works with the schema as it is. One transaction, so it lands everywhere or nowhere. Every copy can be tested for. | A backup still holds the data until it ages out, so a restore must apply the ledger again.                                                                                                                                                                                             |
| B. Per subject keys: encrypt each recipient's fields under a key of their own, and destroy the key to erase | A backup becomes unreadable for that person the moment the key goes, if the keys live outside the backup.         | The keys live in the same database today (the key encryption key is the only outside secret), so a restore brings them back too and nothing is gained until a KMS holds them. Every read of a label or an email needs a key lookup. Labels need a keyed hash for lookup anyway (#125). |
| C. Delete the recipient row and everything under it                                                         | Simple to state.                                                                                                  | Payouts, legs and receipts reference the recipient and are append only by design; deleting them destroys the financial record, and breaking the references breaks receipt verification.                                                                                                |

### 2.2 How an erasure survives a restore

| Option                                              | For                                                                                         | Against                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A. Replay a ledger kept outside the restored copy   | The ledger holds ids and times only, so it can be copied anywhere. Replaying is idempotent. | The copy outside must exist: the erasure's log line, and a ledger export from the old database when it is reachable.       |
| B. Shorten backup retention to the erasure deadline | Nothing to build.                                                                           | Thirty days of backups is the recovery promise (ADR 0001 section 8.5); cutting it costs every tenant to serve one request. |

## 3. Decision

1. Erasure is in place (2.1 A). One repository call, `recipientErasures.erase`, does all of it in the caller's tenant transaction:
   - the label becomes `erased:<recipient id>`, the sealed label, its nonce and its keyed hash are cleared, the recipient is suspended and `erased_at` is stamped by the database;
   - the email row is deleted;
   - wallets no payout leg used are deleted, with every wallet proof challenge of the recipient;
   - unsigned `allow_recipients` signing requests that name a deleted wallet are deleted;
   - open invite links (embed sessions) are revoked;
   - identity check rows keep that a check ran and lose every link to the person: provider references, the keyed nullifier hash, the session they were sent to, the result digest; status becomes `rejected`;
   - stored idempotent answers that name the recipient have the label replaced by the marker, the email and the masked address set to null, and a signing request in them that names a deleted wallet loses its envelope and summary;
   - the old console's entry for the same recipient reference is removed from the mandate's list, and its receipts for that address read the marker as the recipient;
   - one row is written to `recipient_erasures` (who asked, by id, and when), and one `recipient.erased` row to the hash chained audit log, with the recipient id only.
2. What is kept, on purpose: payouts, legs and receipts unchanged; the wallet a leg paid, on the leg and on its method, because the receipt is verified against it and the chain holds it publicly whatever we do; signed signing requests, the record of what the principal allowed on chain; the recipient reference, a random value that says nothing about the person; the identity provider's delivery keys and digests, which stop a delivery being applied twice and hold nothing personal; request digests in idempotency keys, which lapse within 7 days.
3. Per subject keys (2.1 B) are not built now. They help only once keys live outside the database; they are revisited with the KMS work before mainnet.
4. After a restore, every erasure recorded after the backup was taken is applied again (2.2 A) with `recipients:erasure replay`. Its input is either the ledger export of the old database (`recipients:erasure export`) or the `recipient_erased` log lines, which the logging sink writes as JSON with the three ids a replay needs. A replay records the erasure again with `requested_by = restore`.
5. A principal erases with `POST /v1/recipients/{id}/erase`, with an API key holding `recipients:write` or a session whose role may write, like adding a recipient. An operator erases with `recipients:erasure erase`, recorded as `operator`. Both run the same repository call.
6. Signing requests nobody signed are pruned 30 days after they lapse, by a new hourly prune (`signing_requests.prune` at minute 52), since they hold the wallets they would have allowed and serve nothing once lapsed.

## 4. Interfaces

```
POST /v1/recipients/{id}/erase
200 { "erasure": { "id", "recipientId", "requestedBy", "erasedAt", "alreadyErased" } }
404 NOT_FOUND for a recipient of another tenant or none
```

```
npm run recipients:erasure -- erase --principal <id> --project <id> --recipient <id>
npm run recipients:erasure -- export [--after-time <iso> --after-id <id>]
npm run recipients:erasure -- replay --file <ledger export or log file>
```

In the image: `node dist/server/erasure-cli.js` with the same arguments. It connects with the service logins (`UJIRA_DB_APP_URL`, `UJIRA_DB_WORKER_URL`, `UJIRA_DB_READER_URL`), never the migrator.

Database (migration `recipient_erasure`, no bootstrap login needed):

- `recipients.erased_at`, set only together with a `recipient_erasures` row (checked at commit, UJ017 otherwise). Once set, the row never changes again (UJ017).
- `recipient_erasures`: tenant table, one row per recipient (`recipient_erasures_once`), append only.
- Inserting an email, a wallet or an invite link for an erased recipient is refused (UJ017); an identity row of an erased recipient is blanked on every write.
- The app may delete email rows, wallets and wallet challenges only of an erased recipient, and signing requests only while unsigned; the policies say so, so no other code path can use the grants on a live recipient.
- `ujira.recipient_erasure_ledger(after_time, after_id, page)` and `ujira.signing_requests_delete_lapsed(batch)`, definer functions owned by the retention role, callable by the worker only.

## 5. Failure modes

| Failure                                                             | Behaviour                                                                                                                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Two erasures of one recipient at once                               | The first locks the recipient row; the second waits, then finds it erased and answers with the first erasure.                           |
| An erasure fails half way                                           | One transaction: nothing changed, and the caller may try again.                                                                         |
| A payout to the recipient is in flight                              | Its legs keep the wallet they name, so it settles and gets its receipt; a new payout is refused because the recipient is suspended.     |
| An identity result arrives after the erasure                        | Written blank by the trigger; the webhook answers as usual and is not retried.                                                          |
| A restore from a backup taken before an erasure                     | The data is back until `replay` runs. The restore runbook runs it before traffic is let in.                                             |
| The old database is gone and the logs since the backup are gone too | Those erasures cannot be replayed. Backups are nightly and host logs outlive a day, so this needs both to fail at once; see section 10. |
| The old console process                                             | It holds the console registry in memory from its start, so it shows the removed entry until its next start, which every deploy is.      |

## 6. Data rules

Tenant isolation holds as everywhere: every table here carries principal and project, the repository takes no tenant id, and the cross tenant suite (`src/db/tenancy/erasure.test.ts`) and the scope all suite cover the new methods. No log line carries a label, an email or an address; the erasure line carries ids and counts.

## 7. Test strategy

- `src/db/repositories/erasure.test.ts`: on a real database, two tenants each with every kind of copy; after erasing A's recipient, a text dump of every row of every schema holds none of A's personal values, A's payouts, legs and receipts are byte for byte unchanged, and B is byte for byte unchanged. Every trigger and policy above is exercised, and the signing request prune.
- `test/recipient-erasure.db.test.ts`: the route on a real database, the receipt verifying against the chain before and after with the same document hash, and a restore rehearsal: a copy of the database taken before the erasure holds the data, replaying the erasure log line erases it there, the restored receipt still verifies, and the other tenant comes back whole.
- Unit tests for the route, the service, replay input and the command.

## 8. Retention (for counsel to confirm)

| Data                                                        | Kept                                           |
| ----------------------------------------------------------- | ---------------------------------------------- |
| Label, email, unused wallets, wallet proofs, identity links | until the recipient is erased                  |
| Wallets a payout paid, payouts, legs, receipts              | not deleted; they are the financial record     |
| Unsigned signing requests                                   | 30 days after they lapse                       |
| Erasure ledger                                              | not deleted; ids and times only                |
| Backups                                                     | 30 days; an erasure is replayed on any restore |

The lawful basis for keeping the paid wallet and the receipts after an erasure request (record keeping duties for payments) and the period they are kept for are the open legal questions.

## 9. Rollout and rollback

Expand only: a nullable column, a new table, new triggers, policies and functions. The previous release never sets `erased_at`, so the triggers change nothing for it, and it never reads the new table. Rolling back the code leaves erased rows erased. The down migration drops the additions and fails if an erasure was audited, which is right: the audit log is append only.

## 10. Evidence

| Claim                                                                                       | Kind                                                             |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| The receipt document hash leaves the label out, so erasing a label does not change it       | measured, `src/receipts/views.test.ts` and the rehearsal         |
| Receipt verification reads the mandate, the legs' destinations and amounts, never the label | measured, `src/receipts/verify.ts` and the rehearsal             |
| A copy of the database taken before an erasure is brought in line by replaying the log line | measured, `test/recipient-erasure.db.test.ts`                    |
| Host logs keep the erasure line for longer than a backup interval of one day                | assumed; Railway's log retention is to be checked before mainnet |

## 11. Why the other options lost

- Per subject keys (2.1 B) protect backups only when the keys are kept outside them; today they would be restored with the data.
- Deleting the recipient (2.1 C) destroys the financial record and breaks receipt verification.
- Shorter backups (2.2 B) trade every tenant's recovery for one request.

## 12. Consequences and revisit

- An erased recipient stays as a suspended row under the marker, so payout history still says a payout went to someone, and to which wallet.
- Revisit when a KMS holds keys outside the database (per subject keys then make backups self erasing), when counsel answers section 8, or when a new table stores anything about a recipient: it must be added to the erasure, to `docs/privacy-review.md` and to the erasure test's seed.
- The contract migration that drops the plain `recipients.label` column (ADR 0004) must keep the erasure marker somewhere: an erased row holds the marker there and nothing sealed. The label backfill and its verify skip erased rows.
- Copy the erasure ledger to the off site backup bucket with each nightly backup, so a total loss of the database and the logs together still leaves a ledger to replay. Not built here.
