#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# The restore, end to end, from the backup scripts/db-backup.test.sh just
# made, as the CI job `backups` runs it after that test:
#
#   1. counts the rows of every table in the source database;
#   2. checks the restore refuses a Render host and the host of the database
#      that was backed up, a backup that does not match its checksum, and an
#      age identity the backup was not encrypted to;
#   3. restores the newest backup into a throwaway Postgres it starts itself,
#      and checks the report passes, every table's rows match the source, the
#      throwaway server is gone and nothing was left in the temporary
#      directory;
#   4. restores a dump whose source carries a column option only Render's
#      Postgres knows (pg_attver), beside one every Postgres knows, and checks
#      the first is left out and named, and the second is kept.
#
# Usage: KEEP_BACKUP_DIR=<what the backup test kept> \
#        UJIRA_BACKUP_TEST_ADMIN_URL=postgresql://postgres:...@127.0.0.1:5432/postgres \
#        BACKUP_S3_ENDPOINT=http://127.0.0.1:9000 R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
#          scripts/db-restore.test.sh
# Needs docker, age, age-keygen, node and the repository's npm dependencies.
set -euo pipefail

kept=${KEEP_BACKUP_DIR:?set KEEP_BACKUP_DIR to the directory the backup test kept}
admin=${UJIRA_BACKUP_TEST_ADMIN_URL:?set UJIRA_BACKUP_TEST_ADMIN_URL to a loopback superuser URL}
: "${BACKUP_S3_ENDPOINT:?set BACKUP_S3_ENDPOINT to the local S3 server}"
: "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

export R2_BUCKET=ujira-backup-test BACKUP_S3_REGION=${BACKUP_S3_REGION:-us-east-1}
unset R2_ACCOUNT_ID RESTORE_TARGET_ADMIN_URL

sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT

fail() {
  echo "db-restore.test: FAIL $*" >&2
  [ ! -f "$sandbox/out" ] || sed 's/^/  | /' "$sandbox/out" >&2
  exit 1
}
ok() {
  echo "db-restore.test: ok   $*"
}
store() {
  node scripts/backup-store.ts "$@"
}

# sql URL STATEMENT prints the first column of each row; errors say the message only.
sql() {
  # shellcheck disable=SC2016 # JavaScript, with template literals of its own.
  node --input-type=module -e '
    import pg from "pg";
    const client = new pg.Client({ connectionString: process.argv[1] });
    try {
      await client.connect();
      const { rows, fields } = await client.query(process.argv[2]);
      const first = fields[0]?.name;
      for (const row of rows) process.stdout.write(`${String(row[first])}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : "the statement failed"}\n`);
      process.exitCode = 1;
    } finally {
      await client.end().catch(() => {});
    }
  ' "$1" "$2"
}

key=$(cat "$kept/key")
identity="$kept/identity.txt"
[ "$(store latest)" = "$key" ] || fail 'the backup the backup test made is not the newest'

# 1. The source's counts.
source_db=$(node -e 'const u = new URL(process.argv[1]); u.pathname = "/ujira_render"; process.stdout.write(u.toString());' "$admin")
RESTORE_COUNTS_URL=$source_db node_modules/.bin/tsx scripts/db-restore-checks.ts counts >"$sandbox/expected.json"
ok "counted the rows of $(grep -c '": ' "$sandbox/expected.json") source tables"

restore() {
  mkdir -p "$sandbox/tmp"
  TMPDIR="$sandbox/tmp" scripts/db-restore.sh "$@" >"$sandbox/out" 2>&1
}
expect_refusal() {
  local what=$1 pattern=$2
  shift 2
  if restore "$@"; then fail "$what was restored"; fi
  grep -q -- "$pattern" "$sandbox/out" || fail "$what: no line matching '$pattern'"
  grep -q '^RESULT: FAIL$' "$sandbox/out" || fail "$what: no RESULT: FAIL"
  ok "$what is refused"
}

# 2. Refusals.
RESTORE_TARGET_ADMIN_URL='postgresql://u:p@dpg-abc123-a.virginia-postgres.render.com:5432/x' \
  expect_refusal 'a Render host' 'names a hosted database' --identity "$identity"
RESTORE_TARGET_ADMIN_URL=$admin BACKUP_DATABASE_URL="postgresql://ujira_backup:x@127.0.0.1:5432/ujira_render" \
  expect_refusal 'the host of the backed up database' 'same host as BACKUP_DATABASE_URL' --identity "$identity"

# A copy of the real backup with one byte changed, beside the real checksum.
store get "$key" "$sandbox/real" >/dev/null
cp "$sandbox/real" "$sandbox/tampered"
printf 'X' | dd of="$sandbox/tampered" bs=1 seek=200 conv=notrunc status=none
tampered_key="postgres/ujira-$(date -u -d '-1 day' +%Y%m%dT%H%M%SZ).dump.age"
store get "$key.sha256" "$sandbox/real.sha256" >/dev/null
sed "s#  .*#  ${tampered_key#postgres/}#" "$sandbox/real.sha256" >"$sandbox/tampered.sha256"
store put "$sandbox/tampered" "$tampered_key" >/dev/null
store put "$sandbox/tampered.sha256" "$tampered_key.sha256" >/dev/null
expect_refusal 'a backup that does not match its checksum' 'does not match its checksum' \
  --identity "$identity" --key "$tampered_key"
store delete "$tampered_key" >/dev/null
store delete "$tampered_key.sha256" >/dev/null

age-keygen -o "$sandbox/other.txt" 2>/dev/null
expect_refusal 'an identity the backup was not encrypted to' 'could not decrypt' --identity "$sandbox/other.txt"

# 3. The restore of the newest backup.
if ! RESTORE_EXPECT_COUNTS="$sandbox/expected.json" RESTORE_REPORT="$sandbox/report.json" \
  restore --identity "$identity"; then
  fail 'the restore failed'
fi
cat "$sandbox/out"
grep -q "^db-restore: downloaded $key " "$sandbox/out" || fail 'the restore did not take the newest backup'
grep -q '^RESULT: PASS$' "$sandbox/out" || fail 'no RESULT: PASS'
# shellcheck disable=SC2016 # JavaScript, with template literals of its own.
node -e '
  const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const names = report.checks.map((check) => `${check.name}:${check.pass}`).join(",");
  const want = "migrations:true,tenant catalog:true,tenant integrity:true,row counts:true,counts match the source:true";
  const phases = ["target", "download", "verify", "decrypt", "restore", "checks", "total"];
  if (report.pass !== true || names !== want) throw new Error(`checks were ${names}`);
  for (const phase of phases) {
    if (!Number.isInteger(report.timingsMs[phase])) throw new Error(`no time for ${phase}`);
  }
' "$sandbox/report.json" || fail 'the JSON report is not a full pass with every phase timed'
ok 'restored the newest backup, every check passed and every table matches the source'

[ -z "$(docker ps --all --quiet --filter name=ujira-restore-)" ] || fail 'a throwaway server was left running'
# tsx keeps its compile cache in the temporary directory too; that holds
# compiled source, never data, so it is the one thing allowed to stay.
left=$(find "$sandbox/tmp" -mindepth 1 -maxdepth 1 ! -name 'tsx-*' -printf '%f ')
[ -z "$left" ] || fail "the restore left files behind: $left"
ok 'the throwaway server and the decrypted dump are gone'

# 4. A column option a standard Postgres refuses. Render's server sets
# pg_attver on the job queue's columns and pg_dump carries it into the dump,
# where the first real drill stopped on it. A standard Postgres will not take
# the option through ALTER TABLE, so it is written into the catalog here, as
# a superuser, which is all pg_dump reads. n_distinct beside it is an option
# every Postgres knows, and must survive.
column="attrelid = 'graphile_worker._private_jobs'::regclass and attname = 'id'"
sql "$source_db" "update pg_attribute set attoptions = array['n_distinct=-0.5', 'pg_attver=16242142472'] where $column" >/dev/null
image=$(node --input-type=module --eval \
  "import { POSTGRES_IMAGE } from './src/db/testing/image.ts'; console.log(POSTGRES_IMAGE);")
docker run --rm --network host --log-driver none --entrypoint pg_dump "$image" \
  --format=custom --no-password "--dbname=$source_db" >"$sandbox/render.dump"
sql "$source_db" "update pg_attribute set attoptions = null where $column" >/dev/null
docker run --rm --interactive --log-driver none --entrypoint pg_restore "$image" \
  --section=pre-data --file=- <"$sandbox/render.dump" >"$sandbox/render.sql"
grep -qx 'ALTER TABLE ONLY graphile_worker._private_jobs ALTER COLUMN id SET (n_distinct=-0.5, pg_attver=16242142472);' \
  "$sandbox/render.sql" || fail 'the dump does not carry the column options as a Render dump does'
ok 'made a dump that carries pg_attver, as a Render dump does'

render_key="postgres/ujira-$(date -u -d '+1 day' +%Y%m%dT%H%M%SZ).dump.age"
age --encrypt --recipient "$(age-keygen -y "$identity")" --output "$sandbox/render.age" "$sandbox/render.dump"
rm "$sandbox/render.dump" "$sandbox/render.sql"
(cd "$sandbox" && printf '%s  %s\n' "$(sha256sum render.age | cut -d' ' -f1)" "${render_key#postgres/}" >render.age.sha256)
store put "$sandbox/render.age" "$render_key" >/dev/null
store put "$sandbox/render.age.sha256" "$render_key.sha256" >/dev/null

if ! RESTORE_KEEP=1 restore --identity "$identity" --key "$render_key"; then
  kept_server=$(sed -n 's/^db-restore: kept the scratch server: docker exec -it \([^ ]*\) .*/\1/p' "$sandbox/out")
  [ -z "$kept_server" ] || docker rm --force "$kept_server" >/dev/null
  fail 'the restore of a dump carrying pg_attver failed'
fi
cat "$sandbox/out"
kept_server=$(sed -n 's/^db-restore: kept the scratch server: docker exec -it \([^ ]*\) .*/\1/p' "$sandbox/out")
kept_db=$(sed -n 's/^db-restore: kept the scratch server: docker exec -it [^ ]* psql -U postgres -d \([^ ]*\)$/\1/p' "$sandbox/out")
[ -n "$kept_server" ] && [ -n "$kept_db" ] || fail 'the restore did not say which server it kept'
restored=$(docker exec "$kept_server" psql -U postgres -d "$kept_db" --no-psqlrc --tuples-only --no-align \
  --command "select attoptions from pg_attribute where $column")
docker rm --force "$kept_server" >/dev/null
store delete "$render_key" >/dev/null
store delete "$render_key.sha256" >/dev/null
grep -q '^RESULT: PASS$' "$sandbox/out" || fail 'no RESULT: PASS'
grep -qx 'db-restore: left out column option pg_attver=16242142472 of graphile_worker._private_jobs.id, which a standard Postgres does not know' \
  "$sandbox/out" || fail 'the option left out was not named'
[ "$restored" = '{n_distinct=-0.5}' ] || fail "the restored column options are $restored, not {n_distinct=-0.5}"
ok 'a dump carrying pg_attver restores, the option left out and named, n_distinct kept'

[ -z "$(docker ps --all --quiet --filter name=ujira-restore-)" ] || fail 'a throwaway server was left running'
echo 'db-restore.test: every check passed'
