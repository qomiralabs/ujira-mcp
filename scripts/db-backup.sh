#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Takes one encrypted off site backup of the product database:
#
#   1. checks the login is the read only backup login and can read every row
#      of every table, and refuses to run if a table would hide rows from it;
#   2. dumps the database with pg_dump in custom format and encrypts the
#      stream with age to the public key(s) in BACKUP_AGE_RECIPIENT, so the
#      dump is never on disk unencrypted;
#   3. uploads it and a checksum file to the bucket under a dated key, checks
#      the stored sizes, then deletes backups older than 30 days;
#   4. records the time and size in the database, for the service's deep
#      health check. A failure here is logged and does not fail the run.
#
# Every line it logs about the run starts with event=, and a failure ends with
# event=backup_failed and the step that failed. Nothing it prints carries a
# credential or the database host.
#
# pg_dump and psql run from the pinned Postgres image (src/db/testing/image.ts),
# whose major version must be at least the server's, under docker with
# logging off, so the dump streamed through the container is never written to
# a container log.
#
# Environment:
#   BACKUP_DATABASE_URL    postgresql://ujira_backup:...@host:5432/db, no query
#   BACKUP_AGE_RECIPIENT   one or more age public keys (age1...), space or
#                          comma separated
#   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
#                          the bucket; see scripts/backup-store.ts
#   BACKUP_DB_TLS          unset: TLS verified against db/certs and the host
#                          name; off: no TLS, for a loopback database only
#   BACKUP_S3_ENDPOINT, BACKUP_S3_REGION
#                          a local S3 server instead of R2, for the CI test
#   BACKUP_PG_IMAGE        another Postgres image, for the CI test
#
# Needs docker, age, node and sha256sum. Exit codes: 0 the backup is stored, 1
# it is not.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

step=start
work=
started=$SECONDS

finish() {
  local status=$?
  [ -z "$work" ] || rm -rf "$work"
  if [ "$status" -ne 0 ]; then
    echo "event=backup_failed step=$step exit=$status" >&2
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      echo "::error title=Database backup failed::the backup failed at step $step; the lines above say why"
    fi
  fi
}
trap finish EXIT

fail() {
  echo "db-backup: $*" >&2
  exit 1
}

say() {
  echo "event=$*"
}

step=settings
[ -n "${BACKUP_DATABASE_URL:-}" ] || fail 'BACKUP_DATABASE_URL is not set'
[ -n "${BACKUP_AGE_RECIPIENT:-}" ] || fail 'BACKUP_AGE_RECIPIENT is not set'
for tool in docker age node sha256sum; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done

recipients=()
for recipient in ${BACKUP_AGE_RECIPIENT//,/ }; do
  case "$recipient" in
    age1*) recipients+=(--recipient "$recipient") ;;
    *) fail 'BACKUP_AGE_RECIPIENT holds something that is not an age public key (age1...)' ;;
  esac
done
[ "${#recipients[@]}" -gt 0 ] || fail 'BACKUP_AGE_RECIPIENT holds no age public key'

# The URL is split into libpq's variables, so no tool is ever given it as an
# argument, where a process list would show it. It must carry no query: the
# TLS settings are this script's, and a parameter could weaken them.
{
  IFS= read -r -d '' PGHOST
  IFS= read -r -d '' PGPORT
  IFS= read -r -d '' PGUSER
  IFS= read -r -d '' PGPASSWORD
  IFS= read -r -d '' PGDATABASE
  IFS= read -r -d '' problem
} < <(
  # shellcheck disable=SC2016 # JavaScript, with template literals of its own.
  node --input-type=module -e '
    const fields = ["", "", "", "", "", ""];
    const raw = process.env.BACKUP_DATABASE_URL ?? "";
    let url;
    try {
      url = new URL(raw);
    } catch {
      url = undefined;
    }
    if (url === undefined) fields[5] = "BACKUP_DATABASE_URL is not a URL";
    else if (url.protocol !== "postgresql:" && url.protocol !== "postgres:")
      fields[5] = "BACKUP_DATABASE_URL must start with postgresql://";
    else if (url.search !== "" || url.hash !== "")
      fields[5] = "BACKUP_DATABASE_URL must carry no query; TLS is set by the backup";
    else if (url.username === "" || url.password === "" || url.pathname.length < 2)
      fields[5] = "BACKUP_DATABASE_URL must name a login, its password and a database";
    else {
      fields[0] = url.hostname.replace(/^\[|\]$/g, "");
      fields[1] = url.port === "" ? "5432" : url.port;
      fields[2] = decodeURIComponent(url.username);
      fields[3] = decodeURIComponent(url.password);
      fields[4] = decodeURIComponent(url.pathname.slice(1));
    }
    process.stdout.write(fields.map((field) => `${field}\0`).join(""));
  '
)
[ -z "$problem" ] || fail "$problem"
export PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
export PGCONNECT_TIMEOUT=20 PGAPPNAME=ujira-backup

# Holds the trust roots, mounted into the client container, and the encrypted
# dump. Removed on exit, whatever happened.
work=$(mktemp -d)
chmod 700 "$work"
if [ "${BACKUP_DB_TLS:-}" = off ]; then
  case "$PGHOST" in
    127.0.0.1 | localhost | ::1) ;;
    *) fail 'BACKUP_DB_TLS=off is allowed for a loopback database only' ;;
  esac
  export PGSSLMODE=disable
  say "backup_tls mode=off reason=loopback"
elif [ -n "${BACKUP_DB_TLS:-}" ]; then
  fail 'BACKUP_DB_TLS must be unset, or off for a loopback database'
else
  # The same two roots the service pins, and the host name checked.
  cat db/certs/isrg-root-x1.crt db/certs/isrg-root-yr.crt >"$work/roots.crt"
  export PGSSLMODE=verify-full PGSSLROOTCERT=/certs/roots.crt
  say "backup_tls mode=verify-full roots=isrg-root-x1,isrg-root-yr"
fi

image=${BACKUP_PG_IMAGE:-}
if [ -z "$image" ]; then
  image=$(node --input-type=module --eval \
    "import { POSTGRES_IMAGE } from './src/db/testing/image.ts'; console.log(POSTGRES_IMAGE);")
fi
[ -n "$image" ] || fail 'no Postgres image to run pg_dump from'

# pg TOOL ARGS... runs a Postgres client tool from the image, with the
# connection in its environment, and with docker's log driver off.
pg() {
  local tool=$1
  shift
  docker run --rm --interactive --network host --log-driver none \
    --env PGHOST --env PGPORT --env PGUSER --env PGPASSWORD --env PGDATABASE \
    --env PGSSLMODE --env PGSSLROOTCERT --env PGCONNECT_TIMEOUT --env PGAPPNAME \
    --volume "$work:/certs:ro" \
    --entrypoint "$tool" "$image" "$@"
}

psql_rows() {
  pg psql --no-psqlrc --quiet --tuples-only --no-align --field-separator='|' \
    --set ON_ERROR_STOP=1 --command "$1" </dev/null
}

step=connect
server=$(psql_rows "select current_setting('server_version_num')")
[[ "$server" =~ ^[0-9]+$ ]] || fail 'the database did not answer with its version'
client=$(pg pg_dump --version </dev/null | sed -n 's/^pg_dump (PostgreSQL) \([0-9]*\).*/\1/p')
[[ "$client" =~ ^[0-9]+$ ]] || fail 'pg_dump did not say its version'
[ "$client" -ge "$((server / 10000))" ] ||
  fail "pg_dump $client is older than the server's Postgres $((server / 10000)); pin a newer image"
say "backup_connected server_major=$((server / 10000)) pg_dump_major=$client login=$PGUSER"

step=login
# The backup login reads and does nothing else. A login with more rights works
# too, which is exactly why it is refused: its password in the job's secrets
# would be worth far more than the backup.
rights=$(psql_rows "select concat_ws(',', rolsuper, rolcreaterole, rolcreatedb, rolbypassrls,
  exists (select from pg_auth_members m where m.member = r.oid))
  from pg_roles r where r.rolname = current_user")
[ "$rights" = 'f,f,f,f,f' ] ||
  fail 'the login is a superuser, can create roles or databases, bypasses row level security or is a member of a role; use the read only ujira_backup login'

step=coverage
# Every table and sequence, with whether this login reads all of it. A table
# with row level security and no read policy for this login would dump empty
# without an error, so it fails the run here. The job queue's tables allow
# their owner alone: their definitions are dumped and their jobs are not, and
# after a restore the reconcile sweep queues again every payout no job moves.
coverage_sql="
select format('%I.%I', n.nspname, c.relname),
       case
         when not has_schema_privilege(n.oid, 'USAGE') or not has_table_privilege(c.oid, 'SELECT')
           then 'unreadable'
         when c.relkind in ('r', 'p') and c.relrowsecurity and (
                not exists (
                  select from pg_policy p
                   where p.polrelid = c.oid and p.polpermissive and p.polcmd in ('r', '*')
                     and (to_regrole(current_user) = any(p.polroles) or 0::oid = any(p.polroles))
                     and pg_get_expr(p.polqual, p.polrelid) = 'true')
                or exists (
                  select from pg_policy p
                   where p.polrelid = c.oid and not p.polpermissive
                     and (to_regrole(current_user) = any(p.polroles) or 0::oid = any(p.polroles))))
           then case when n.nspname = 'graphile_worker' then 'queue' else 'hidden' end
         else 'ok'
       end
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p', 'S')
   and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
 order by 1"
coverage=$(psql_rows "$coverage_sql")
[ -n "$coverage" ] || fail 'the database has no tables'
problems=$(grep -E '\|(unreadable|hidden)$' <<<"$coverage" || true)
if [ -n "$problems" ]; then
  echo "db-backup: the backup login cannot read all of these, so the dump would be incomplete:" >&2
  while IFS= read -r line; do echo "  $line" >&2; done <<<"$problems"
  fail 'grant SELECT and add a backup_read policy (see db/migrations/1800000000049_backup_role.sql)'
fi
exclude=()
while IFS='|' read -r table state; do
  [ "$state" = queue ] && exclude+=("--exclude-table-data=$table")
done <<<"$coverage"
relations=$(wc -l <<<"$coverage")
say "backup_coverage relations=$relations queue_tables_without_rows=${#exclude[@]}"

step=dump
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="ujira-$stamp.dump.age"
key="postgres/$file"
dump_started=$SECONDS
pg pg_dump --format=custom --no-password --enable-row-security --lock-wait-timeout=60s \
  "${exclude[@]}" </dev/null |
  age --encrypt "${recipients[@]}" --output "$work/$file"
bytes=$(stat -c %s "$work/$file")
[ "$bytes" -gt 0 ] || fail 'the encrypted dump is empty'
sha256=$(sha256sum "$work/$file" | cut -d' ' -f1)
printf '%s  %s\n' "$sha256" "$file" >"$work/$file.sha256"
say "backup_dumped key=$key bytes=$bytes sha256=$sha256 seconds=$((SECONDS - dump_started))"

step=upload
# The backup first and its checksum second, so a backup with a checksum file
# beside it is always complete. backup-store checks each stored size.
node scripts/backup-store.ts put "$work/$file" "$key" >/dev/null
node scripts/backup-store.ts put "$work/$file.sha256" "$key.sha256" >/dev/null
say "backup_uploaded key=$key bytes=$bytes sha256=$sha256"

step=prune
node scripts/backup-store.ts prune "$key" | sed 's/^/db-backup: /'

step=record
# Tells the service when the newest backup was stored, for its deep health
# check: one row with the server's time and the size, through the one
# function this login may call. The login is read only by default, so this
# one transaction asks for read write. A failure here leaves the backup
# stored, so the run still succeeds; the deep check then turns stale after
# 26 hours, which is the alert. Only the server's own error line is shown:
# a connection error can name the host.
if psql_rows "begin read write; select ops.record_backup_completion($bytes); commit;" \
  >/dev/null 2>"$work/record.err"; then
  say "backup_recorded bytes=$bytes"
else
  grep -E '^(psql:[^ ]* )?ERROR: ' "$work/record.err" | sed 's/^psql:[^ ]* //; s/^/db-backup: /' >&2 || true
  say "backup_record_failed"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::warning title=Backup not recorded::the backup is stored, but the service was not told; its deep health check will read stale in 26 hours"
  fi
fi

step=finished
say "backup_succeeded key=$key bytes=$bytes sha256=$sha256 seconds=$((SECONDS - started))"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo '### Database backup'
    echo
    echo "| Key | Bytes | SHA-256 | Seconds |"
    echo '| --- | --- | --- | --- |'
    echo "| \`$key\` | $bytes | \`$sha256\` | $((SECONDS - started)) |"
  } >>"$GITHUB_STEP_SUMMARY"
fi
