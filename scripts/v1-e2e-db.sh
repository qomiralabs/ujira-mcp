#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Prepares an empty, throwaway Postgres on this machine for the /v1 end to end
# run (examples/v1-e2e.ts): runs every migration as the superuser, gives the
# app, worker and reader logins a password, installs the job queue as the
# worker, and appends the database settings the server reads to ENV_FILE.
# The server serves as the app and worker logins, so row level security
# applies as in production. Its migrator URL is the superuser's, as for any
# local Postgres (see the README): it finds nothing to migrate at start.
#
# The login passwords are fixed and published on purpose, as in the database
# test harness: the server is reachable on a loopback address only and is
# thrown away after the run, so they protect nothing and are not secrets.
#
# Usage: UJIRA_E2E_DB_ADMIN_URL=postgresql://user:pass@127.0.0.1:5432/db \
#          scripts/v1-e2e-db.sh ENV_FILE
# Needs psql and the repository's npm dependencies. Exit codes: 0 ready, 1 not.
set -euo pipefail

admin=${UJIRA_E2E_DB_ADMIN_URL:-}
out=${1:-}
if [ -z "$admin" ] || [ -z "$out" ]; then
  echo "usage: UJIRA_E2E_DB_ADMIN_URL=postgresql://... $0 ENV_FILE" >&2
  exit 1
fi

# A URL is never printed: it carries a password.
host=$(node -e 'process.stdout.write(new URL(process.argv[1]).hostname)' "$admin")
case "$host" in
  127.0.0.1 | localhost | '[::1]') ;;
  *)
    echo "v1-e2e-db: refused: UJIRA_E2E_DB_ADMIN_URL must name a loopback host" >&2
    exit 1
    ;;
esac

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

UJIRA_DB_TLS=off UJIRA_DB_MIGRATOR_URL="$admin" npm run --silent db:migrate -- up

# role_url ROLE prints the admin URL with the role's login in place of the admin's.
role_url() {
  node -e '
    const url = new URL(process.argv[1]);
    url.username = process.argv[2];
    url.password = `ujira-e2e-login-not-secret-${process.argv[2]}`;
    process.stdout.write(url.toString());
  ' "$admin" "$1"
}

for role in ujira_app ujira_worker ujira_reader; do
  psql "$admin" --no-psqlrc --quiet -v ON_ERROR_STOP=1 \
    --command "alter role $role login password 'ujira-e2e-login-not-secret-$role'"
done

app=$(role_url ujira_app)
worker=$(role_url ujira_worker)
reader=$(role_url ujira_reader)

# Nothing left to migrate; with the worker's URL set this installs the queue's tables.
UJIRA_DB_TLS=off UJIRA_DB_MIGRATOR_URL="$admin" UJIRA_DB_WORKER_URL="$worker" \
  npm run --silent db:migrate -- up

{
  echo "UJIRA_DB_TLS=off"
  echo "UJIRA_DB_APP_URL=$app"
  echo "UJIRA_DB_WORKER_URL=$worker"
  echo "UJIRA_DB_READER_URL=$reader"
  echo "UJIRA_DB_MIGRATOR_URL=$admin"
} >>"$out"
echo "v1-e2e-db: migrated, logins set, job queue installed; settings appended to $out"
