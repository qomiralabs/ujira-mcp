#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Migrates a throwaway Postgres the way the Render database is migrated, and
# fails if any migration needs more than Render's default user holds.
#
# Render's default user is not a superuser: it logs in with CREATEROLE and
# CREATEDB, no BYPASSRLS, and owns the database. On Postgres 16 and later the
# role that creates a role is made a member of it with ADMIN alone, which
# cannot SET ROLE, so a migration that hands an object to a role it created, or
# becomes that role, fails there and nowhere a superuser runs the migrations.
# The database suites all migrate as a superuser, so this is the one place that
# runs them as Render does.
#
# The superuser in UJIRA_REHEARSAL_ADMIN_URL is used only to make that login
# and its database, as Render's platform does, and to read the catalog at the
# end. Everything else goes through `npm run db:migrate`, with the bootstrap
# and migrator logins and then the worker's, as a deploy does:
#
#   1. up the leading bootstrap files, which create the login roles;
#   2. the bootstrap login gives each login role a password, as provisioning
#      does (it can: it created them);
#   3. up the rest;
#   4. down every migration, each under its own login;
#   5. up again, now with roles and grants that outlived the down, and with the
#      worker's URL, so the job queue is installed as the worker;
#   6. up once more, which must find nothing to do and leave the queue as is.
#
# Roles belong to the server, not the database, so the server must be fresh: a
# grant left over from another run would hide exactly what this looks for. It
# refuses a server that already has a ujira_ role, one older than Postgres 16,
# and any host that is not loopback.
#
# The login passwords are fixed and published on purpose, as in the database
# test harness and scripts/v1-e2e-db.sh: the server is reachable on a loopback
# address only and thrown away after the run, so they protect nothing.
#
# Usage: UJIRA_REHEARSAL_ADMIN_URL=postgresql://user:pass@127.0.0.1:5432/postgres \
#          scripts/migrate-like-render.sh
# Needs node and the repository's npm dependencies. Exit codes: 0 every step
# passed, 1 one did not.
set -euo pipefail

admin=${UJIRA_REHEARSAL_ADMIN_URL:-}
if [ -z "$admin" ]; then
  echo "usage: UJIRA_REHEARSAL_ADMIN_URL=postgresql://... $0" >&2
  exit 1
fi

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
# Globs sort by the collation, so the files are taken in the runner's order.
export LC_ALL=C

fail() {
  echo "migrate-like-render: $*" >&2
  exit 1
}

# A URL is never printed: it carries a password.
host=$(node -e 'process.stdout.write(new URL(process.argv[1]).hostname)' "$admin")
case "$host" in
  127.0.0.1 | localhost | '[::1]') ;;
  *) fail "refused: UJIRA_REHEARSAL_ADMIN_URL must name a loopback host" ;;
esac

readonly DATABASE=ujira_render
readonly BOOTSTRAP=ujira_bootstrap
readonly LOGINS='ujira_migrator ujira_app ujira_worker ujira_reader'

# url_for ROLE DATABASE prints the admin URL with the role's login and the
# database in place of the admin's.
url_for() {
  # shellcheck disable=SC2016 # JavaScript, with template literals of its own.
  node -e '
    const url = new URL(process.argv[1]);
    url.username = process.argv[2];
    url.password = `ujira-rehearsal-login-not-secret-${process.argv[2]}`;
    url.pathname = `/${process.argv[3]}`;
    process.stdout.write(url.toString());
  ' "$admin" "$1" "$2"
}

# sql URL STATEMENT runs one statement and prints the first column of each row.
# On an error it prints the message only, never the connection settings.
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

bootstrap=$(url_for "$BOOTSTRAP" "$DATABASE")
migrator=$(url_for ujira_migrator "$DATABASE")
worker=$(url_for ujira_worker "$DATABASE")

logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT

# The migration tool prints every file's SQL as it runs it, so a run's output
# is kept aside: its summary lines are printed, and on a failure its last lines
# too, which name the file and the statement that failed.
migrate() {
  local log="$logs/run.log" status=0
  UJIRA_DB_TLS=off UJIRA_DB_BOOTSTRAP_URL="$bootstrap" UJIRA_DB_MIGRATOR_URL="$migrator" \
    npm run --silent db:migrate -- "$@" >"$log" 2>&1 || status=$?
  if [ "$status" -ne 0 ]; then
    tail -n 60 "$log" >&2
    fail "db:migrate $* exited $status"
  fi
  grep '^db:migrate:' "$log" || true
}

version=$(sql "$admin" "select current_setting('server_version_num')")
[ "$version" -ge 160000 ] ||
  fail "Postgres $version is older than 16, where the creator of a role can always become it; this would prove nothing"
[ "$(sql "$admin" "select rolsuper from pg_roles where rolname = current_user")" = true ] ||
  fail "UJIRA_REHEARSAL_ADMIN_URL must be a superuser, to make the bootstrap login"
leftover=$(sql "$admin" "select count(*) from pg_roles where rolname like 'ujira\\_%'")
[ "$leftover" = 0 ] ||
  fail "the server already has $leftover ujira_ role(s); start a fresh one, since a grant left by another run would hide the defect"
# Render leaves this at its default, empty, so a role's creator gets ADMIN and
# nothing else. Anything else here would grant what Render does not.
self_grant=$(sql "$admin" "show createrole_self_grant")
[ -z "$self_grant" ] ||
  fail "createrole_self_grant is '$self_grant' here; Render's is empty"
echo "migrate-like-render: Postgres $(sql "$admin" "show server_version"), createrole_self_grant empty"

# What Render's platform makes: a login that is not a superuser, with CREATEROLE
# and CREATEDB and no BYPASSRLS, owning the database.
sql "$admin" "create role $BOOTSTRAP login createrole createdb nosuperuser nobypassrls password 'ujira-rehearsal-login-not-secret-$BOOTSTRAP'" >/dev/null
sql "$admin" "create database $DATABASE owner $BOOTSTRAP" >/dev/null
echo "migrate-like-render: $BOOTSTRAP (login createrole createdb, not superuser, no bypassrls) owns $DATABASE"

# The leading files that need the bootstrap login: the roles migration is
# among them, so the migrator exists, without a password, once they ran.
files=(db/migrations/*.sql)
[ -e "${files[0]}" ] || fail "no migrations in db/migrations"
leading=0
for file in "${files[@]}"; do
  [ "$(sed -n 2p "$file")" = '-- bootstrap' ] || break
  leading=$((leading + 1))
done
total=${#files[@]}
[ "$leading" -gt 0 ] || fail "the first migration does not need the bootstrap login; the roles moved?"

echo "migrate-like-render: step 1, up the $leading leading bootstrap file(s)"
migrate up "$leading"

echo "migrate-like-render: step 2, the bootstrap login sets the login passwords"
for role in $LOGINS; do
  sql "$bootstrap" "alter role $role password 'ujira-rehearsal-login-not-secret-$role'" >/dev/null
done

echo "migrate-like-render: step 3, up the rest"
migrate up

applied=$(sql "$bootstrap" "select count(*) from public.ujira_migrations")
[ "$applied" = "$total" ] || fail "after up, $applied of $total migrations are recorded"

echo "migrate-like-render: step 4, down all $total"
migrate down "$total"
applied=$(sql "$bootstrap" "select count(*) from public.ujira_migrations")
[ "$applied" = 0 ] || fail "after down, $applied migration(s) are still recorded"

echo "migrate-like-render: step 5, up again, and install the job queue as the worker"
UJIRA_DB_WORKER_URL="$worker" migrate up
applied=$(sql "$bootstrap" "select count(*) from public.ujira_migrations")
[ "$applied" = "$total" ] || fail "after the second up, $applied of $total migrations are recorded"

echo "migrate-like-render: step 6, up once more, which has nothing to do"
output=$(UJIRA_DB_WORKER_URL="$worker" migrate up)
echo "$output"
grep -q 'nothing to do' <<<"$output" || fail "the last up ran something"
grep -q 'job queue .* is installed' <<<"$output" || fail "the last up did not check the job queue"

# The queue's tables are the worker's, and the bootstrap login never gained a
# right Render's default user lacks along the way.
queue_tables=$(sql "$bootstrap" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'graphile_worker' and c.relkind = 'r'")
[ "$queue_tables" -gt 1 ] || fail "the job queue's tables were not installed"
foreign=$(sql "$bootstrap" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'graphile_worker' and c.relowner <> 'ujira_worker'::regrole")
[ "$foreign" = 0 ] || fail "$foreign object(s) in graphile_worker are not the worker's"
rights=$(sql "$admin" "select concat_ws(' ', rolsuper::text, rolbypassrls::text, rolcreaterole::text, rolcreatedb::text) from pg_roles where rolname = '$BOOTSTRAP'")
[ "$rights" = 'false false true true' ] ||
  fail "$BOOTSTRAP ended with superuser, bypassrls, createrole, createdb = $rights"

echo "migrate-like-render: all $total migrations went up, down and up again as Render's default user, and the job queue ($queue_tables tables) is installed as the worker"
