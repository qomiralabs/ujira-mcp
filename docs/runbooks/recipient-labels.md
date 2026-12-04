# Runbook: sealed recipient labels

A recipient's label, the name the principal gave the person, is personal data. Since migration `1800000000050_recipient_label_sealed.sql` it is stored the way a recipient email is:

- `label_ciphertext` and `label_nonce`: the label sealed with AES-256-GCM under `UJIRA_KEY_ENCRYPTION_KEY`, bound to the recipient's principal, project and id, so a value copied to another row does not open.
- `label_hash`: HMAC-SHA256 of the mandate id and the lower case label, under a key derived for each project from `UJIRA_LABEL_HASH_KEY`. Lookup by name and the rule that a name is used once per mandate, ignoring case, run on it (`recipients_label_hash_per_mandate`). The same name in two projects hashes to unrelated values.
- `label_key_version`: the version of the hash key the row was hashed under, for rotation.

The plain `label` column stays until the backfill is verified (below), and is dropped in a later release. New rows leave it null. The API, the dashboard, the MCP server, receipts and payout views show the same names as before: the repositories open the label on the way out.

## The hash key

- Format: a version, a colon, and 32 random bytes in standard base64, for example `1:` followed by 44 characters ending in `=`.
- Make one with `printf '1:%s\n' "$(openssl rand -base64 32)"`. Paste it without the newline. The server refuses anything else, and never repeats the value in the refusal.
- It is never `UJIRA_KEY_ENCRYPTION_KEY`; the server refuses that too. One key per environment; testnet and mainnet never share one.
- Keep an offline copy with the key encryption key. Losing the hash key loses nothing: the labels still open under the key encryption key, so a new key with a new version and a backfill run rehash every row (see "Rotating the hash key").

## Where it is required

The web role with `UJIRA_SIGN_IN=on`, the worker role with the queue on, `npm run db:seed`, and the backfill. Each refuses to start without it, or with a malformed one, naming the variable and how to make one. A malformed value refuses to start even where nothing needs it yet.

## Releasing the change where recipients already exist

1. Before deploying: set `UJIRA_LABEL_HASH_KEY` on the service, beside `UJIRA_KEY_ENCRYPTION_KEY`. Without it the new release fails its health check and the previous one keeps serving.
2. Deploy. The migration is an expand migration run by the migrator login; it does not need the bootstrap login. It adds nullable columns, makes `label` nullable, adds two `NOT VALID` checks and a unique index on the hash.
3. While both releases run, the previous one still writes plain labels, which the new one reads and finds. A recipient the new release created reads with no label in the previous release for those few seconds.
4. Once the rollout is complete and the previous release has stopped, run the backfill from a shell in the service (`railway ssh`), which has the service variables, including `UJIRA_DB_MIGRATOR_URL`:

   ```sh
   node dist/server/backfill-recipient-labels.js --dry-run
   node dist/server/backfill-recipient-labels.js
   ```

   Locally, `npm run db:backfill-recipient-labels -- <options>`. Options: `--batch-size <1-1000>` (default 200), `--max-batches <n>`, `--pause-ms <n>` between batches.

   It runs as the schema owner, in short transactions of one batch each, skips rows another transaction holds, and reads every row it changes back inside the same transaction: the sealed label must open to the label it had and the hash must be the current key's, or the batch rolls back and the run stops. Each batch commits on its own and finished rows no longer match, so a stopped run resumes when run again. It prints counts and recipient ids, never a label. It exits 0 only when nothing is left.

5. If it names a conflict: the previous release wrote a label that a sealed recipient on the same mandate already holds in another case. Agree with the principal which name changes, change the plain row's label as the owner (for example append ` (2)`), and run the backfill again. If it names an unreadable row, its sealed label does not open under the loaded key encryption key: stop and find out why before going on.
6. Verify, which reads every row and changes nothing:

   ```sh
   node dist/server/backfill-recipient-labels.js --verify
   ```

   It exits 0 only when no row holds a plain label, every row is on the current hash key, and every sealed label opens and hashes back to its stored hash.

7. Backups taken before step 4 still hold plain labels until they expire (30 days).

## Dropping the plain column

Deploys overlap, so the column goes in two later releases, each only once the step before it is verified:

1. A release whose code no longer reads or writes `label`: remove the plain fallback in `labelOf` and the `lower(label)` branch of `findByLabel` in `src/db/repositories/recipients.ts`, and the plain constraint name in `src/payouts/recipients.ts`. Run `--verify` against production first; it must exit 0.
2. The release after it: a `-- contract` migration that validates `recipients_label_sealed_whole` and `recipients_label_present`, sets the four label columns `NOT NULL`, drops `recipients_label_per_mandate`, and drops `label`.

## Rotating the hash key

1. Make a new key with the next version, such as `2:...`.
2. Deploy with `UJIRA_LABEL_HASH_KEY` set to the new key and `UJIRA_LABEL_HASH_KEY_PREVIOUS` set to the old one. New rows take the new key; lookups try both.
3. Run the backfill, then `--verify`. It rehashes every row still on the old version; it needs only the key encryption key to open them.
4. Deploy without `UJIRA_LABEL_HASH_KEY_PREVIOUS`, then destroy the old key.

While both keys are loaded, the unique index cannot compare a row on the old key with one on the new, so the check that a name is free before a recipient is created is what refuses a duplicate. Two creates of the same name in the same instant during that window could both pass; the backfill then reports the second as a conflict, resolved as in step 5 above. Keep the window short.

## The key encryption key

Labels are sealed under `UJIRA_KEY_ENCRYPTION_KEY`, so its rotation (`docs/runbooks/key-encryption-key-rotation.md`) has to re-seal `ujira.recipients.label_ciphertext` as well, with the associated data `ujira/recipient-label/v1:<principal>:<project>:<recipient>`.
