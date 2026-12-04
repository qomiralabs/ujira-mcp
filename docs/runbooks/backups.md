# Runbook: database backups

Every night at 03:17 UTC, `.github/workflows/backup.yml` takes an encrypted copy of the product database and stores it off site in a Cloudflare R2 bucket, then deletes the copies older than 30 days. This is in addition to Render's own point in time recovery (3 days on a Hobby workspace, 7 on Pro), which stays the first thing to reach for after a bad migration or a mistaken delete. The off site copy is for losing the database, the Render account or the region.

How a run goes (`scripts/db-backup.sh`):

1. It refuses to start unless the login is the read only backup login, and unless that login can read every row of every table. A table with row level security and no read policy for the backup would otherwise dump empty without an error, so the run fails and names it.
2. `pg_dump` (custom format, from the Postgres image pinned in `src/db/testing/image.ts`) streams straight into `age`, which encrypts to the public keys in `BACKUP_AGE_RECIPIENT`. The unencrypted dump never touches a disk or a log. The connection uses TLS verified against the two roots in `db/certs` and the host name.
3. It uploads `postgres/ujira-<UTC time>.dump.age`, then `postgres/ujira-<UTC time>.dump.age.sha256` beside it, checks both stored sizes, and deletes backups whose name says they are more than 30 days old. It never deletes the backup it just made, and deletes nothing when the run failed.
4. It tells the service the backup is stored: `ops.record_backup_completion(bytes)` adds one row to `ops.backup_completions` with the server's time and the size, and drops rows older than 90 days. A failure here logs `event=backup_record_failed` with the server's error line and a warning on the run, and the run still succeeds, since the backup is stored; the deep health check then reads stale after 26 hours.

Each step logs a line starting with `event=`. Success ends with `event=backup_succeeded key=... bytes=... sha256=... seconds=...`; a failure ends with `event=backup_failed step=<step>`. A run that does not succeed opens an issue titled "Nightly database backup failed" labelled `incident` (or comments on the open one), and the next one that succeeds closes it.

The job queue's tables (`graphile_worker`) allow their owner, the worker login, and nobody else, so their definitions are copied and their waiting jobs are not. After a restore, the reconcile sweep queues a check for every payout no job has moved for ten minutes, so no payout is left behind.

## The backup login

`ujira_backup`, made by `db/migrations/1800000000049_backup_role.sql`. It holds SELECT on every table and sequence, a `backup_read` policy on every table with row level security, a read only default, at most 3 connections, EXECUTE on `ops.record_backup_completion(bigint)` (`1800000000056_backup_completions.sql`), and nothing else: no table write, no membership, no BYPASSRLS. That function runs as `ujira_ops` and adds a row timed by the server, so the most a leaked backup password can do with it is make a missing backup look fresh for a day. The migrator and Render's default user can read everything too, but they own the schema and can change or drop any of it, so their password in a CI secret would be worth far more than a backup. The tenant policy template gives every new tenant table the backup's policy; `src/db/backup-role.test.ts` fails for any table that lacks it.

## Secrets

Set as secrets of the GitHub environment `backups` (Settings, Environments), never as repository secrets, so only the backup job can read them.

| Secret                 | What it is                                                                                                                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_DATABASE_URL`  | `postgresql://ujira_backup:<password>@<host>:5432/<database>`: the backup login, Render's external host, port 5432 (not the 6432 pooler), and no query string. The job refuses any `?sslmode=...` or other parameter; it sets TLS itself. |
| `BACKUP_AGE_RECIPIENT` | One or more age public keys (`age1...`), separated by spaces or commas. Every backup can be opened by any one of the matching private keys. Public keys only: a private key never goes here.                                              |
| `R2_ACCOUNT_ID`        | The Cloudflare account id, 32 hex digits. The job writes to `https://<account id>.r2.cloudflarestorage.com`.                                                                                                                              |
| `R2_ACCESS_KEY_ID`     | The access key id of an R2 API token with Object Read and Write on the backup bucket only.                                                                                                                                                |
| `R2_SECRET_ACCESS_KEY` | That token's secret access key.                                                                                                                                                                                                           |
| `R2_BUCKET`            | The bucket name, such as `ujira-db-backups`.                                                                                                                                                                                              |

## Setting it up

Once, in this order.

1. **The bucket.** In Cloudflare, create an R2 bucket for backups alone, with a location hint away from Render's Virginia region (Western Europe, for example). Add a lifecycle rule that deletes objects under `postgres/` after 45 days. The job prunes at 30 days but only after a backup succeeds, so the rule is the backstop, set later than 30 so a run of failures never empties the bucket by itself. If the account offers bucket lock rules, add one on `postgres/` for 30 days, so a leaked token cannot delete a backup before its time.
2. **The R2 token.** Create an R2 API token with Object Read and Write, scoped to this bucket only. Keep its secret in the company password manager until it goes into the environment below.
3. **The age keys.** On a trusted machine, not a CI runner, make two key pairs, one for the owner and one for a second named key holder, so losing one key loses no backup:

   ```sh
   age-keygen -o ujira-backup-owner.key        # prints "Public key: age1..."
   age-keygen -o ujira-backup-second.key
   ```

   Store each private key file in the company password manager (a secure note or file attachment, one per holder), and keep an offline copy, printed or on an encrypted drive, in a safe. Never in the repository, GitHub, Railway, Render or the database. Delete the files from the machine afterwards. The two public keys go into `BACKUP_AGE_RECIPIENT`. Write down who holds each private key in the "Key holders" table below.

4. **The backup login.** Deploy the release carrying `1800000000049_backup_role.sql`. **It is marked `-- bootstrap` and needs the bootstrap login**: run it by hand first, as `docs/runbooks/migrator-login.md` says. Then give the login a password from a workstation with the bootstrap login, with psql's `\password`, which sends only a SCRAM verifier computed on the client, so the password never reaches the server or a log:

   ```sh
   psql "$UJIRA_DB_BOOTSTRAP_URL"   # read from the operator's env file, never typed on the command line
   \password ujira_backup
   ```

5. **Network.** GitHub's hosted runners have no fixed addresses. If the database's inbound allow list is not open already, it has to admit them: either `0.0.0.0/0`, with the database then protected by TLS and strong per login passwords, or GitHub's published Actions ranges, which are long and change. This is the owner's decision.
6. **The environment.** In GitHub, create the environment `backups`, limit its deployment branches to `development` (scheduled runs come from the default branch), and add the six secrets above.
7. **The first run.** Actions, Backup, Run workflow, on `development`. It should end with `event=backup_succeeded` and a summary naming the key, its size and checksum; the bucket then holds the `.dump.age` and its `.sha256`.
8. **The first drill.** Restore that backup as `docs/runbooks/restore.md` says, and record it in its drill log.

## When a backup fails

Read the line `event=backup_failed step=<step>` and the lines above it.

| Step                | Usual cause                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings`          | A secret is missing or malformed. The message names which one, never its value.                                                                                                     |
| `connect`           | The allow list refused the runner, the password is wrong, or the server is down. Also when the server's Postgres major version is newer than the pinned image's `pg_dump`: bump it. |
| `login`             | `BACKUP_DATABASE_URL` names a login with more rights than reading. Use `ujira_backup`.                                                                                              |
| `coverage`          | A new table the backup cannot read in full; the run names it. Add the grant and a `backup_read` policy in a migration, as `1800000000049_backup_role.sql` does.                     |
| `dump`              | `pg_dump` failed, often a lock it waited on for more than 60 seconds, such as a long migration. Run the workflow again.                                                             |
| `upload` or `prune` | The R2 token, the bucket name or R2 itself. The message names the call and R2's error code.                                                                                         |

Run the workflow again by hand once the cause is fixed; a success closes the incident.

## Backup health

`/healthz/deep` reports a `backup` part read from `ops.newest_backup_completion()` on the app login: `ok` while the newest recorded backup is under 26 hours old, `stale` after that, `not_configured` before the first one is recorded, and `failing` with a code when it cannot be read. A stale or failing backup makes the status `degraded`, never `down`, and the uptime check names it (`backup stale`) in its incident issue. The part carries the time and the age only, never the bucket, a key or a credential.

When it reads stale:

- The backup workflow failed: its own incident issue says at which step; see the table above.
- The backup ran but logged `event=backup_record_failed`: the backup is in the bucket, and the line above it is the server's error. Usually the migration is not on that database yet, or the grant was lost. Once fixed, the next run records itself; run the workflow by hand to clear it sooner.
- Neither ran: the schedule is paused, or the `backups` environment lost a secret.

A restore drill leaves `ops.backup_completions` out of its count comparison: the backup records itself after its dump, so the source always holds a row the copy does not.

## Rotation

- R2 token: create the new token, replace `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, run the workflow by hand, then revoke the old token.
- Backup login password: set a new one with `\password ujira_backup`, then replace `BACKUP_DATABASE_URL`.
- age keys: make the new pair, put its public key in `BACKUP_AGE_RECIPIENT` in place of the old one, and keep the old private key until the last backup encrypted to it has gone from the bucket (45 days with the lifecycle rule above). A suspected leak of a private key means every backup still encrypted to it is readable by whoever holds it: rotate at once and treat it as an incident.

## Key holders

| Key               | Public key (`age1...`) | Holder | Where the private key is kept | Since |
| ----------------- | ---------------------- | ------ | ----------------------------- | ----- |
| Owner             |                        |        |                               |       |
| Second key holder |                        |        |                               |       |
