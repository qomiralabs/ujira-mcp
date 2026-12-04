# ADR 0004: Sealed recipient labels with a keyed hash for lookup

Status: accepted. Issue #125.

## Problem

A recipient's label is the name a principal gave the person they pay, so it is personal data. Until now it sat in `ujira.recipients.label` in the clear: anyone with read access to the database or a backup could read every name. The product still needs lookup by name (an agent pays "Ada") and the rule that a name is used once per mandate, ignoring case, and the API must not change. Production already holds rows, and deploys overlap, so the previous release keeps reading and writing the plain column for a while after each deploy.

## Options

1. **Seal the label and keep a keyed hash beside it.** AES-256-GCM under the key encryption key, as emails are, plus HMAC-SHA256 under a separate hash key for equality. Lookup and uniqueness run on the hash. The database never holds a name.
2. **Seal the label and compare in the application.** Uniqueness and lookup would read and open every label of a mandate on each create and each lookup. No unique index can hold the rule, so two concurrent creates can both pass.
3. **Deterministic encryption** (the same name always seals to the same bytes). It gives equality, but anyone holding the key can also read every name, the ciphertext reveals equal names across rows, and it means a second, unusual encryption mode next to the GCM sealer.
4. **Database side encryption** (pgcrypto with a key passed per session). The key reaches the database server and its logs, which defeats the point.

## Decision

Option 1.

- `label_ciphertext`, `label_nonce`: the label sealed by the existing sealer in `src/keys/sealer.ts`, with associated data `ujira/recipient-label/v1:<principal>:<project>:<recipient>`, so a value copied to another row does not open. The recipient id is made in code before the insert so it can be bound.
- `label_hash`: HMAC-SHA256 over `<mandate id>:<label in lower case>` under a per project key, HKDF-SHA256 of `UJIRA_LABEL_HASH_KEY` with info `ujira:recipient-label-hash:v1:<principal>:<project>`. Unique per `(principal, project, mandate, label_hash)`.
- `label_key_version`: the hash key's version, written into the variable as `<version>:<base64>`. `UJIRA_LABEL_HASH_KEY_PREVIOUS` is loaded during a rotation; lookups try both, new rows take the current one.
- The hash key is never the key encryption key, and the server refuses to start if they are equal.

## Interfaces

- `RecipientLabelProtector` in `src/db/repositories/recipient-labels.ts`: `seal`, `open`, `hash`, `lookupHashes`, `currentVersion`. Implemented in `src/keys/recipient-labels.ts`; built from the environment by `requireRecipientLabels` in `src/keys/settings.ts`.
- `createDatabase(config, hooks, { recipientLabels })` hands the protector to every transaction it opens. The recipient, receipt and payout view repositories find it there, so no caller above the database package handles a sealed label or a hash, and moving the store stays a change to one package.
- `npm run db:backfill-recipient-labels [--dry-run | --verify]`, over `runLabelBackfill` and `verifyLabels` in `src/db/label-backfill.ts`.

## Data rules

- New rows never hold a plain label. Rows from before keep it until the backfill seals them; reads and lookups accept either until then.
- The checks the plain column had (1 to 100 characters, trimmed, no control character) move into the repository, since the database sees ciphertext.
- Two `NOT VALID` checks hold the sealed columns together and require a label in one form. They are validated by the contract migration that drops the plain column.

## Failure modes

- Missing or malformed hash key: the web role with sign in on, the worker and `db:seed` refuse to start, naming the variable and how to make one, never the value.
- A database opened without the protector: any label read or write throws `RecipientLabelKeysMissingError`; nothing is ever read or written in the clear by mistake.
- During the deploy overlap, the previous release reads a recipient the new one created as having no label, for those seconds.
- A plain row the previous release wrote that clashes in case with a sealed one: the backfill leaves it and names it, for a person to resolve.
- During a hash key rotation the unique index cannot compare rows across versions; the lookup before each create refuses duplicates, and a duplicate from a race in that window shows up as a backfill conflict.

## Test strategy

Units for sealing round trips, associated data binding, case folding, per project hashes, rotation lookups and every refusal of the setting. Database tests (testcontainers) for no plain label in any column, lookup by hash in any case, uniqueness through the hash index, plain rows still read and found, two tenants with the same name getting unrelated hashes and never finding each other, a moved ciphertext refusing to open, rotation, a keyless database refusing, and the backfill: batches, resume after a stop, conflicts, unreadable rows, rehash, skipping a locked row without waiting, verify, and no label in its log.

## Rollout and rollback

Set `UJIRA_LABEL_HASH_KEY`, deploy (expand migration, migrator login), run the backfill once the previous release has stopped, then `--verify`. The plain column goes in two later releases: one that stops reading it, then a contract migration. Rollback before the backfill: redeploy the previous image, which reads plain rows, and any recipient created since shows no label until rolled forward. After the backfill, roll forward rather than back. Steps are in `docs/runbooks/recipient-labels.md`.

## Evidence

- Referenced: HMAC as a keyed equality index is the blind index pattern; GCM with a random nonce per value is what the sealer already uses for agent keys and emails.
- Assumed: recipients is a small table, so the unique index build in the migration holds writes only briefly.

## Why the others lost

Option 2 cannot enforce uniqueness under concurrency and costs a decryption per row per lookup. Option 3 leaks equal names across rows and makes the read key the lookup key. Option 4 sends the key to the database.

## Consequences

A second key to hold, back up and rotate. Equal names on one mandate are still detectable by whoever holds the hash key and the database together, which is the price of lookup by name.

## Revisit when

Keys move to a KMS with per subject data keys (planned before mainnet in the key encryption key runbook), or a feature needs search by part of a name, which a keyed hash cannot serve.
