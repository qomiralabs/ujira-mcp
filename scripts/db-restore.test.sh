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
#      directory.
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
echo 'db-restore.test: every check passed'
