#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# The nightly backup, end to end, against a throwaway Postgres and a local S3
# compatible server, as the CI job `backups` runs it:
#
#   1. migrates a database the way Render's is (scripts/migrate-like-render.sh),
#      gives the backup login a password and seeds several tenants;
#   2. puts backups of 40 and 29 days ago in the bucket;
#   3. checks the backup refuses a login with more than read rights, and a
#      table that would hide rows from it, and stores nothing either time;
#   4. runs the backup and checks: a new backup and its checksum are stored,
#      the checksum matches, the object is age ciphertext and decrypts with
#      the test key to a custom format dump holding the tenant tables' rows,
#      the 40 day old pair is pruned and the 29 day old pair kept, and no file
#      was left behind.
#
# With KEEP_BACKUP_DIR set, the test identity and the key of the backup are
# left there for the restore test that follows.
#
# Everything here is local and thrown away with the runner, so the passwords
# and the age key below protect nothing.
#
# Usage: UJIRA_BACKUP_TEST_ADMIN_URL=postgresql://postgres:...@127.0.0.1:5432/postgres \
#        BACKUP_S3_ENDPOINT=http://127.0.0.1:9000 R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
#          scripts/db-backup.test.sh
# Needs docker, age, age-keygen, node and the repository's npm dependencies.
set -euo pipefail

admin=${UJIRA_BACKUP_TEST_ADMIN_URL:?set UJIRA_BACKUP_TEST_ADMIN_URL to a loopback superuser URL}
: "${BACKUP_S3_ENDPOINT:?set BACKUP_S3_ENDPOINT to the local S3 server}"
: "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

export R2_BUCKET=ujira-backup-test BACKUP_S3_REGION=${BACKUP_S3_REGION:-us-east-1}
unset R2_ACCOUNT_ID

sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT

fail() {
  echo "db-backup.test: FAIL $*" >&2
  exit 1
}
ok() {
  echo "db-backup.test: ok   $*"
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

url_for() {
  # shellcheck disable=SC2016 # JavaScript, with template literals of its own.
  node -e '
    const url = new URL(process.argv[1]);
    url.username = process.argv[2];
    url.password = process.argv[3];
    url.pathname = "/ujira_render";
    process.stdout.write(url.toString());
  ' "$admin" "$1" "$2"
}

store() {
  node scripts/backup-store.ts "$@"
}

image=$(node --input-type=module --eval \
  "import { POSTGRES_IMAGE } from './src/db/testing/image.ts'; console.log(POSTGRES_IMAGE);")

# 1. The database.
UJIRA_REHEARSAL_ADMIN_URL=$admin scripts/migrate-like-render.sh
login() { url_for "$1" "ujira-rehearsal-login-not-secret-$1"; }
bootstrap=$(login ujira_bootstrap)
backup_password=ujira-backup-test-not-secret
sql "$bootstrap" "alter role ujira_backup password '$backup_password'" >/dev/null
backup_url=$(url_for ujira_backup "$backup_password")

# The seed seals recipient labels, so it needs both keys; throwaway ones do.
UJIRA_DB_TLS=off UJIRA_DB_MIGRATOR_URL=$(login ujira_migrator) UJIRA_DB_APP_URL=$(login ujira_app) \
  UJIRA_DB_WORKER_URL=$(login ujira_worker) UJIRA_DB_READER_URL=$(login ujira_reader) \
  UJIRA_KEY_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  UJIRA_LABEL_HASH_KEY="1:$(openssl rand -base64 32)" \
  npm run --silent db:seed
# The superuser, in the test database, for what only it can see or do.
admin_db=$(node -e 'const u = new URL(process.argv[1]); u.pathname = "/ujira_render"; process.stdout.write(u.toString());' "$admin")
seeded=$(sql "$admin_db" "select count(*) from ujira.principals")
[ "$seeded" -ge 2 ] || fail "expected several seeded principals, found $seeded"
ok "migrated as Render does and seeded $seeded principals"

# 2. The bucket, ready once the server answers, with two older backups in it.
for attempt in $(seq 1 30); do
  store make-bucket >/dev/null 2>&1 && break
  [ "$attempt" -lt 30 ] || fail 'the local S3 server did not come up'
  sleep 1
done
old=$(date -u -d '40 days ago' +%Y%m%dT%H%M%SZ)
recent=$(date -u -d '29 days ago' +%Y%m%dT%H%M%SZ)
echo 'an old backup' >"$sandbox/old"
for stamp in "$old" "$recent"; do
  store put "$sandbox/old" "postgres/ujira-$stamp.dump.age" >/dev/null
  store put "$sandbox/old" "postgres/ujira-$stamp.dump.age.sha256" >/dev/null
done
[ "$(store list | wc -l)" = 4 ] || fail 'the two older backups were not stored'
ok 'the bucket holds backups of 40 and 29 days ago'

identity="$sandbox/identity.txt"
age-keygen -o "$identity" 2>/dev/null
recipient=$(age-keygen -y "$identity")
second=$(age-keygen 2>/dev/null | age-keygen -y)

backup() {
  # A temporary directory of its own, so anything left behind shows.
  mkdir -p "$sandbox/tmp"
  TMPDIR="$sandbox/tmp" BACKUP_DB_TLS=off BACKUP_AGE_RECIPIENT="$recipient, $second" \
    BACKUP_DATABASE_URL=$1 scripts/db-backup.sh >"$sandbox/out" 2>&1
}

# 3. Refusals, each storing nothing.
if backup "$bootstrap"; then fail 'the backup ran as the bootstrap login'; fi
grep -q 'event=backup_failed step=login' "$sandbox/out" || {
  cat "$sandbox/out" >&2
  fail 'the bootstrap login was not refused at the login step'
}
ok 'a login with more than read rights is refused'

# A table with row level security and no policy for the backup, the mistake
# the coverage check exists for.
sql "$admin_db" "create table public.backup_hidden_probe (id int)" >/dev/null
sql "$admin_db" "alter table public.backup_hidden_probe enable row level security" >/dev/null
sql "$admin_db" "grant select on public.backup_hidden_probe to ujira_backup" >/dev/null
if backup "$backup_url"; then fail 'the backup ran with a table hiding its rows'; fi
if ! grep -q 'public.backup_hidden_probe' "$sandbox/out" ||
  ! grep -q 'event=backup_failed step=coverage' "$sandbox/out"; then
  cat "$sandbox/out" >&2
  fail 'the hidden table was not named, or not refused at the coverage step'
fi
sql "$admin_db" "drop table public.backup_hidden_probe" >/dev/null
[ "$(store list | wc -l)" = 4 ] || fail 'a refused backup stored something'
ok 'a table that would hide rows is named and refused'
[ "$(sql "$admin_db" "select count(*) from ops.backup_completions")" = 0 ] ||
  fail 'a refused backup was recorded'

# 4. The backup.
backup "$backup_url" || {
  cat "$sandbox/out" >&2
  fail 'the backup failed'
}
cat "$sandbox/out"
key=$(sed -n 's/^event=backup_succeeded key=\([^ ]*\) .*/\1/p' "$sandbox/out")
[ -n "$key" ] || fail 'no event=backup_succeeded line'
grep -Eq "^event=backup_uploaded key=$key bytes=[0-9]+ sha256=[0-9a-f]{64}$" "$sandbox/out" ||
  fail 'the upload was not logged with its size and checksum'
ok "stored $key"

# The service learns of it: one row, the server's time, the stored size.
bytes=$(sed -n 's/^event=backup_uploaded key=[^ ]* bytes=\([0-9]*\) .*/\1/p' "$sandbox/out")
grep -qx "event=backup_recorded bytes=$bytes" "$sandbox/out" || fail 'the backup was not recorded'
recorded=$(sql "$admin_db" "select count(*) || ' ' || max(bytes) || ' ' || (now() - max(completed_at) < interval '10 minutes') from ops.backup_completions")
[ "$recorded" = "1 $bytes true" ] || fail "expected one fresh row of $bytes bytes, found: $recorded"
ok 'the backup was recorded for the deep health check'

listing=$(store list | cut -f1)
expected=$(printf '%s\n' "postgres/ujira-$recent.dump.age" "postgres/ujira-$recent.dump.age.sha256" "$key" "$key.sha256" | sort)
[ "$listing" = "$expected" ] || fail "the bucket holds:
$listing
expected:
$expected"
[ "$(store latest)" = "$key" ] || fail 'latest is not the new backup'
ok 'the 40 day old backup was pruned, the 29 day old one kept'

mkdir "$sandbox/get"
store get "$key" "$sandbox/get/${key#postgres/}" >/dev/null
store get "$key.sha256" "$sandbox/get/${key#postgres/}.sha256" >/dev/null
(cd "$sandbox/get" && sha256sum --check --strict --quiet "${key#postgres/}.sha256") ||
  fail 'the checksum does not match the stored backup'
[ "$(head -c 21 "$sandbox/get/${key#postgres/}")" = 'age-encryption.org/v1' ] ||
  fail 'the stored backup is not age ciphertext'
[ "$(stat -c %a "$sandbox/get/${key#postgres/}")" = 600 ] || fail 'a download is readable by others'
ok 'the checksum matches and the object is age ciphertext'

age --decrypt --identity "$identity" --output "$sandbox/backup.dump" "$sandbox/get/${key#postgres/}"
[ "$(head -c 5 "$sandbox/backup.dump")" = PGDMP ] || fail 'the decrypted backup is not a custom format dump'
docker run --rm --log-driver none --volume "$sandbox:/work:ro" --entrypoint pg_restore "$image" \
  --list /work/backup.dump >"$sandbox/toc"
for table in principals projects mandates recipients payouts payout_legs audit_log; do
  grep -q " TABLE DATA ujira $table " "$sandbox/toc" || fail "the dump has no rows of ujira.$table"
done
grep -q ' TABLE DATA public ujira_migrations ' "$sandbox/toc" || fail 'the dump has no migration ledger'
grep -q ' TABLE DATA graphile_worker migrations ' "$sandbox/toc" || fail 'the dump has no queue ledger'
ok "the dump holds the tenant tables, the ledgers and $(grep -c ' TABLE DATA ' "$sandbox/toc") tables of rows"

[ -z "$(ls -A "$sandbox/tmp")" ] || fail "the backup left files behind: $(ls -A "$sandbox/tmp")"
ok 'nothing was left in the temporary directory'

# 5. A backup the database cannot be told about is still a stored backup.
sql "$admin_db" "revoke execute on function ops.record_backup_completion(bigint) from ujira_backup" >/dev/null
sleep 1 # a new key: the stamp has whole seconds
backup "$backup_url" || {
  cat "$sandbox/out" >&2
  fail 'the backup failed when only the record failed'
}
grep -qx 'event=backup_record_failed' "$sandbox/out" || fail 'the failed record was not logged'
grep -q '^event=backup_succeeded ' "$sandbox/out" || fail 'no event=backup_succeeded line'
grep -q 'permission denied for function record_backup_completion' "$sandbox/out" ||
  fail 'the server error line was not shown'
if grep -q "$(node -e 'process.stdout.write(new URL(process.argv[1]).host)' "$admin")" "$sandbox/out"; then
  fail 'the output names the database host'
fi
[ "$(sql "$admin_db" "select count(*) from ops.backup_completions")" = 1 ] ||
  fail 'a row was recorded without the right to'
sql "$admin_db" "grant execute on function ops.record_backup_completion(bigint) to ujira_backup" >/dev/null
[ -z "$(ls -A "$sandbox/tmp")" ] || fail "the backup left files behind: $(ls -A "$sandbox/tmp")"
# Stored, then taken out again, so the backup above stays the newest for the
# restore test that follows.
second=$(sed -n 's/^event=backup_succeeded key=\([^ ]*\) .*/\1/p' "$sandbox/out")
[ -n "$second" ] && [ "$second" != "$key" ] || fail 'the second backup has no key of its own'
[ "$(store latest)" = "$second" ] || fail 'the second backup was not stored'
store delete "$second" >/dev/null
store delete "$second.sha256" >/dev/null
[ "$(store latest)" = "$key" ] || fail 'the first backup is not the newest again'
ok 'a backup that could not be recorded is stored, logged and still succeeds'

if [ -n "${KEEP_BACKUP_DIR:-}" ]; then
  mkdir -p "$KEEP_BACKUP_DIR"
  cp "$identity" "$KEEP_BACKUP_DIR/identity.txt"
  printf '%s\n' "$key" >"$KEEP_BACKUP_DIR/key"
  ok "kept the key and identity in $KEEP_BACKUP_DIR for the restore test"
fi
echo 'db-backup.test: every check passed'
