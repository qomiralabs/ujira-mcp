# Runbook: restoring a database backup, and the restore drill

A backup that has never been restored is not a backup. `scripts/db-restore.sh` restores one of the nightly off site backups (see `docs/runbooks/backups.md`) into a scratch Postgres and checks it, and the drill below runs it on a schedule so we know the backups open, how long a restore takes, and who can do it.

The restore never touches the live database. It refuses a Render, Railway or Supabase host, the host of any database URL in its environment (`BACKUP_DATABASE_URL`, `UJIRA_DB_*_URL`), and any host but the machine it runs on unless `RESTORE_ALLOW_REMOTE_HOST` names it, before it downloads anything. By default it starts its own throwaway Postgres in docker, from the image pinned in `src/db/testing/image.ts`, on a random loopback port, and removes it at the end.

## What it does

| Phase      | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`   | Starts the throwaway server, or checks the scratch server in `RESTORE_TARGET_ADMIN_URL`.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `download` | Downloads the chosen backup (`--key`, or the newest one with a checksum beside it) and its `.sha256` from the bucket.                                                                                                                                                                                                                                                                                                                                                                         |
| `verify`   | Checks the checksum file names this backup and matches it. A mismatch stops the restore: do not use that backup.                                                                                                                                                                                                                                                                                                                                                                              |
| `decrypt`  | Decrypts with the age private key given with `--identity`, into a directory only you can read. A passphrase protected key asks for its passphrase.                                                                                                                                                                                                                                                                                                                                            |
| `restore`  | Creates the roles the dump names that the server lacks (without login), a new database `ujira_restore_<UTC time>`, then restores the schema through `psql` and the rows, indexes and constraints with `pg_restore`, stopping at the first error. Column options a standard Postgres does not know are left out of the schema, each named in a `left out column option` line: Render's server sets `pg_attver` on the job queue's columns, and pg_dump has no way to leave it out of a backup. |
| `checks`   | Migrations: every migration in the backup is known to this checkout, and the latest is named. Tenant catalog: the restored schema passes the same tenant rules as every migration. Tenant integrity: no tenant row outside a project of its own principal. Row counts of every table.                                                                                                                                                                                                         |

It prints a report with the milliseconds each phase took, every check, and the rows of every table, and ends with `RESULT: PASS` or `RESULT: FAIL`. The exit code is 0 only on a pass.

The job queue's waiting jobs are not in a backup (see the backups runbook): after a real recovery, the reconcile sweep queues a check for every payout no job is moving.

## Who holds the decryption keys

The age private keys are held by the people named in the "Key holders" table of `docs/runbooks/backups.md`, in the company password manager, with an offline copy in a safe. The drill is run by one of them. The key file is only ever on the drill machine for the length of the drill.

## Running the drill

Once a month, after every change to the backup or restore scripts, and before launch. It needs a machine with docker, age 1.3 or later, Node 22 and this repository; the WSL workspace qualifies once Docker Desktop's WSL integration is on.

1. Check out `development` (or the release production runs) and install:

   ```sh
   git switch development && git pull
   npm ci --ignore-scripts --no-audit --no-fund
   ```

2. Read the bucket credentials into this shell without echoing them. A read only R2 token is enough; the backup job's token also works.

   ```sh
   set -a; . <(tr -d '
   ```

' < ~/.config/ujira-prod/r2.env); set +a # R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET

````

3. Put the age private key on the machine from the password manager, readable only by you, and note the start time:

```sh
umask 077
mkdir -p ~/restore-drill && $EDITOR ~/restore-drill/backup.key   # paste the key, save
````

4. Restore the newest backup (or name one with `--key postgres/ujira-YYYYMMDDTHHMMSSZ.dump.age`) and keep the report:

   ```sh
   RESTORE_REPORT=~/restore-drill/report.json scripts/db-restore.sh --identity ~/restore-drill/backup.key | tee ~/restore-drill/report.txt
   ```

5. Remove the key at once, whatever the result:

   ```sh
   shred -u ~/restore-drill/backup.key
   ```

6. Spot check three receipts by hand: pick three rows of `ujira.receipts` from the restored data (`RESTORE_KEEP=1` keeps the throwaway server, and the script prints how to open psql on it), look each chain reference up on a Stellar explorer for the network it names, and check the payout amount and destination match. Remove the kept server afterwards with `docker rm --force <name>`.
7. Record the drill in the log below, in a pull request, with the template.

If a check fails, open an issue labelled `incident` with the report (it holds counts and names, no credential and no row data), and treat the backups as unproven until a drill passes again.

## A real recovery

Render's point in time recovery comes first: it is faster and loses less. Use an off site backup when that is gone. Then:

1. Restore and check the backup as in the drill, with `RESTORE_KEEP=1`, so you know it is sound before you spend time on it.
2. Create the new database server (Postgres 17 or later). On a server where you hold a superuser, set `RESTORE_TARGET_ADMIN_URL` to it and, if it is not this machine, `RESTORE_ALLOW_REMOTE_HOST` to its host; the restore makes the roles and the database, and `RESULT: PASS` means it is ready, apart from the login passwords. On Render, the default user is not a superuser, so the script cannot give every object its owner back there: that path is not scripted or rehearsed yet, and needs its own drill before it is relied on.
3. Set every login's password with `\password <login>` from the bootstrap login.
4. Apply again every recipient erasure made since the backup was taken, before any traffic reaches the new database: `docs/runbooks/recipient-erasure.md`, "After any restore".
5. Point the service at the new database, and deploy.

## Drill record template

Copy this into the log below for every drill, filled in:

```text
Date (UTC):          YYYY-MM-DD HH:MM
Run by:              name, and which key holder's key
Backup used:         postgres/ujira-YYYYMMDDTHHMMSSZ.dump.age (bytes)
Backup age:          hours between the backup and the drill
Checkout:            commit the drill ran from
Duration:            total ms from the report, and the slowest phase
Result:              PASS or FAIL
Rows restored:       tables and rows from the report; principals
Receipts checked:    three chain references, and whether each matched
Notes:               anything that was slow, unclear or wrong, with issue numbers
```

## Drill log

| Date (UTC) | Run by | Backup used | Duration | Result | Notes |
| ---------- | ------ | ----------- | -------- | ------ | ----- |
