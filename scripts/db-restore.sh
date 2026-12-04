#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Restores one off site backup into a scratch Postgres and checks it:
#
#   1. target    a throwaway Postgres in docker on this machine, from the
#                pinned image, or the scratch server in
#                RESTORE_TARGET_ADMIN_URL. A hosted host (Render, Railway,
#                Supabase), the host of any database URL in this environment,
#                and any host but this machine unless RESTORE_ALLOW_REMOTE_HOST
#                names it, are refused before anything is downloaded;
#   2. download  the chosen backup (the newest by default) and its checksum;
#   3. verify    the checksum;
#   4. decrypt   with the age private key given at run time (--identity);
#   5. restore   the roles the dump names, then the dump into a new database
#                named ujira_restore_<time>, leaving out column options a
#                standard Postgres does not know (Render's pg_attver);
#   6. checks    the migrations against this checkout, the tenant catalog
#                rules, tenant integrity and the rows of every table; and the
#                counts against a source when RESTORE_EXPECT_COUNTS is given.
#
# It prints a report with the time each phase took and ends with RESULT: PASS
# or RESULT: FAIL. The decrypted dump lives only in a directory this user
# alone can read, removed on exit with the throwaway server (keep the server
# with RESTORE_KEEP=1). On a scratch server of your own, the restored
# database is dropped afterwards unless RESTORE_KEEP=1.
#
# Usage: scripts/db-restore.sh --identity <age identity file> [--key <backup key>]
#
# Environment: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
# (read access is enough), and optionally RESTORE_TARGET_ADMIN_URL,
# RESTORE_ALLOW_REMOTE_HOST, RESTORE_KEEP, RESTORE_REPORT (a file for the
# report as JSON), RESTORE_EXPECT_COUNTS, BACKUP_S3_ENDPOINT, BACKUP_S3_REGION,
# BACKUP_PG_IMAGE.
#
# Needs docker, age, node, sha256sum and `npm ci` in this checkout. Exit codes:
# 0 every check passed, 1 something failed, 2 a usage error.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

usage() {
  echo 'usage: scripts/db-restore.sh --identity <age identity file> [--key postgres/ujira-YYYYMMDDTHHMMSSZ.dump.age]' >&2
  exit 2
}

identity=
key=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --identity)
      [ "$#" -ge 2 ] || usage
      identity=$2
      shift 2
      ;;
    --key)
      [ "$#" -ge 2 ] || usage
      key=$2
      shift 2
      ;;
    *) usage ;;
  esac
done
[ -n "$identity" ] || usage

step=start
work=
container=
database=
own_target=
timings=

finish() {
  local status=$?
  if [ -n "$container" ]; then
    if [ "${RESTORE_KEEP:-}" = 1 ]; then
      echo "db-restore: kept the scratch server: docker exec -it $container psql -U postgres -d $database"
    else
      docker rm --force "$container" >/dev/null 2>&1 || true
    fi
  elif [ -n "$database" ] && [ -z "$own_target" ] && [ "${RESTORE_KEEP:-}" != 1 ]; then
    checks drop "$database" || echo "db-restore: could not drop $database on the scratch server; drop it by hand" >&2
  fi
  [ -z "$work" ] || rm -rf "$work"
  if [ "$status" -ne 0 ] && [ "$step" != checks ]; then
    echo "db-restore: failed at step $step" >&2
    echo 'RESULT: FAIL'
  fi
}
trap finish EXIT

fail() {
  echo "db-restore: $*" >&2
  exit 1
}

# Milliseconds since an earlier $EPOCHREALTIME.
since() {
  local start=${1/./} now=${EPOCHREALTIME/./}
  echo $(((now - start) / 1000))
}
mark() {
  timings="${timings:+$timings,}$1=$(since "$2")"
}

checks() {
  node_modules/.bin/tsx scripts/db-restore-checks.ts "$@"
}

step=settings
total_start=$EPOCHREALTIME
for tool in docker age node sha256sum; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
[ -x node_modules/.bin/tsx ] || fail 'run npm ci in this checkout first'
[ -r "$identity" ] || fail 'the identity file cannot be read'
image=${BACKUP_PG_IMAGE:-}
if [ -z "$image" ]; then
  image=$(node --input-type=module --eval \
    "import { POSTGRES_IMAGE } from './src/db/testing/image.ts'; console.log(POSTGRES_IMAGE);")
fi
work=$(mktemp -d)
chmod 700 "$work"

step=target
phase=$EPOCHREALTIME
if [ -z "${RESTORE_TARGET_ADMIN_URL:-}" ]; then
  own_target=1
  POSTGRES_PASSWORD=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')
  export POSTGRES_PASSWORD
  container="ujira-restore-$(date -u +%Y%m%d%H%M%S)-$$"
  # The work directory is mounted, so the server's own pg_restore reads the
  # dump with no network between them.
  docker run --detach --name "$container" --publish 127.0.0.1::5432 --log-driver none \
    --env POSTGRES_PASSWORD --volume "$work:/work:ro" "$image" >/dev/null
  port=$(docker port "$container" 5432/tcp | sed -n '1s/.*://p')
  [[ "$port" =~ ^[0-9]+$ ]] || fail 'the scratch server published no port'
  for attempt in $(seq 1 60); do
    docker exec "$container" pg_isready --host 127.0.0.1 --username postgres --quiet && break
    [ "$attempt" -lt 60 ] || fail 'the scratch server did not start'
    sleep 1
  done
  export RESTORE_TARGET_ADMIN_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
  unset POSTGRES_PASSWORD
fi
{
  IFS= read -r -d '' PGHOST
  IFS= read -r -d '' PGPORT
  IFS= read -r -d '' PGUSER
  IFS= read -r -d '' PGPASSWORD
  IFS= read -r -d '' where
} < <(checks target) || fail 'refused the restore target (the line above says why)'
export PGHOST PGPORT PGUSER PGPASSWORD PGCONNECT_TIMEOUT=20 PGAPPNAME=ujira-restore
if [ "$where" = remote ]; then
  export PGSSLMODE=verify-full PGSSLROOTCERT=system
else
  export PGSSLMODE=disable
fi
database="ujira_restore_$(date -u +%Y%m%d%H%M%S)"
mark target "$phase"

step=download
phase=$EPOCHREALTIME
[ -n "$key" ] || key=$(node scripts/backup-store.ts latest)
file=${key##*/}
node scripts/backup-store.ts get "$key" "$work/$file" >/dev/null
node scripts/backup-store.ts get "$key.sha256" "$work/$file.sha256" >/dev/null
bytes=$(stat -c %s "$work/$file")
echo "db-restore: downloaded $key ($bytes bytes)"
mark download "$phase"

step=verify
phase=$EPOCHREALTIME
# The checksum file must name this backup and nothing else.
if [ "$(wc -l <"$work/$file.sha256")" != 1 ] ||
  ! grep -Eq "^[0-9a-f]{64}  ${file//./\\.}\$" "$work/$file.sha256"; then
  fail 'the checksum file does not name this backup'
fi
(cd "$work" && sha256sum --check --strict --quiet "$file.sha256") ||
  fail 'the backup does not match its checksum; do not use it'
echo 'db-restore: the checksum matches'
mark verify "$phase"

step=decrypt
phase=$EPOCHREALTIME
age --decrypt --identity "$identity" --output "$work/backup.dump" "$work/$file" ||
  fail 'age could not decrypt the backup with this identity'
rm "$work/$file"
[ "$(head -c 5 "$work/backup.dump")" = PGDMP ] || fail 'the decrypted backup is not a pg_dump custom format archive'
echo 'db-restore: decrypted'
mark decrypt "$phase"

# pg TOOL ARGS... runs a Postgres client tool against the target, with the
# work directory at /work: inside the throwaway server itself, or from the
# image on the host's network for a scratch server of your own.
pg() {
  local tool=$1
  shift
  if [ -n "$container" ]; then
    docker exec --env PGHOST=127.0.0.1 --env PGPORT=5432 --env PGUSER --env PGPASSWORD \
      --env PGSSLMODE --env PGAPPNAME "$container" "$tool" "$@"
  else
    docker run --rm --network host --log-driver none \
      --env PGHOST --env PGPORT --env PGUSER --env PGPASSWORD \
      --env PGSSLMODE --env PGSSLROOTCERT --env PGCONNECT_TIMEOUT --env PGAPPNAME \
      --volume "$work:/work:ro" --entrypoint "$tool" "$image" "$@"
  fi
}

# As pg, with this script's standard input passed through.
pg_in() {
  local tool=$1
  shift
  if [ -n "$container" ]; then
    docker exec --interactive --env PGHOST=127.0.0.1 --env PGPORT=5432 --env PGUSER --env PGPASSWORD \
      --env PGSSLMODE --env PGAPPNAME "$container" "$tool" "$@"
  else
    docker run --rm --interactive --network host --log-driver none \
      --env PGHOST --env PGPORT --env PGUSER --env PGPASSWORD \
      --env PGSSLMODE --env PGSSLROOTCERT --env PGCONNECT_TIMEOUT --env PGAPPNAME \
      --entrypoint "$tool" "$image" "$@"
  fi
}

step=restore
phase=$EPOCHREALTIME
pg pg_restore --schema-only --file=- /work/backup.dump | checks prepare "$database"
# The schema goes through psql rather than straight in, so one kind of
# statement can be edited on the way: the column options a hosted server
# keeps that a standard Postgres refuses, such as Render's pg_attver on the
# job queue's columns. Each one left out is named. Every other statement goes
# in as dumped, and the first error still stops the restore. The rows and the
# indexes, constraints and triggers then go in with pg_restore as before.
pg pg_restore --section=pre-data --file=- /work/backup.dump |
  checks strip-column-options |
  pg_in psql --no-psqlrc --quiet --no-password --set ON_ERROR_STOP=1 --dbname="$database" >/dev/null
pg pg_restore --exit-on-error --no-password --section=data --section=post-data \
  --dbname="$database" /work/backup.dump
rm "$work/backup.dump"
echo "db-restore: restored into $database"
mark restore "$phase"

step=checks
RESTORE_KEY=$key RESTORE_BYTES=$bytes RESTORE_TIMINGS=$timings \
  RESTORE_STARTED_US=${total_start/./} checks check "$database"
