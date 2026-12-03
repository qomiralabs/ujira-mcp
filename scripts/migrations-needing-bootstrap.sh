#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Lists the migrations a release adds that need the bootstrap login. Run it
# inside this repository before every production deploy:
#
#   scripts/migrations-needing-bootstrap.sh <commit production runs> <commit to deploy>
#
# The deploy's start step runs migrations as the migrator login, and the runner
# refuses a file marked `-- bootstrap` under that login, so a release carrying
# one fails its health check. This finds them first. A migration counts as added
# when its file is in db/migrations at the second commit and not at the first,
# compared tree to tree, so a rollback or a release from another branch is
# judged by what it holds. A renamed file counts as added, because the runner
# knows a migration by its file name. The marker is read the way
# parseMigration in src/db/migrate.ts reads it: the second line, exactly, after
# a trailing carriage return is taken off. src/db/migrations-needing-bootstrap.test.ts
# checks the two agree on every committed migration.
#
# Exit codes: 0 when none needs the bootstrap login, 1 when any does, with the
# steps to run them, and 2 on a usage error or a commit git cannot find.
set -euo pipefail

name=migrations-needing-bootstrap
marker='-- bootstrap'

fail() {
  echo "$name: $1" >&2
  exit 2
}

if [ "$#" -ne 2 ] || [ -z "$1" ] || [ -z "$2" ]; then
  fail 'usage: scripts/migrations-needing-bootstrap.sh <commit production runs> <commit to deploy>'
fi

top=$(git rev-parse --show-toplevel 2>/dev/null) || fail 'run it inside the ujira-mcp repository'
cd "$top"

# The first may be a tree, so the empty tree can stand for a database with no
# migrations yet. The second is checked out to run them, so it is a commit.
resolve() {
  local given=$1 kind=$2
  case $given in -*) fail "$given is not a commit" ;; esac
  git rev-parse --verify --quiet --end-of-options "$given^{$kind}" ||
    fail "$given is not a commit in this repository; fetch it first"
}
from=$(resolve "$1" tree)
to=$(resolve "$2" commit)

needs=()
while IFS= read -r -d '' path; do
  # The runner reads .sql files in db/migrations itself, not in folders below.
  case $path in
    db/migrations/*/*) continue ;;
    db/migrations/*.sql) ;;
    *) continue ;;
  esac
  content=$(git cat-file blob "$to:$path")
  second=$(sed -n 2p <<<"$content")
  second=${second%$'\r'}
  if [ "$second" = "$marker" ]; then
    needs+=("$path")
  fi
done < <(git diff --no-renames --no-ext-diff --diff-filter=A --name-only -z "$from" "$to" -- db/migrations/)

if [ "${#needs[@]}" -eq 0 ]; then
  echo "$name: no migration added between $1 and $2 needs the bootstrap login. The start step runs them all as the migrator; deploy as usual."
  exit 0
fi

if [ "${#needs[@]}" -eq 1 ]; then
  echo "$name: 1 migration added between $1 and $2 needs the bootstrap login:"
else
  echo "$name: ${#needs[@]} migrations added between $1 and $2 need the bootstrap login:"
fi
printf '  %s\n' "${needs[@]}"
cat <<EOF

The deploy's start step runs migrations as the migrator login and refuses these,
so the release would fail its health check and never go live.
Run them before deploying, from a workstation with the bootstrap login, in a
clean checkout of the release:

  git checkout $to
  npm ci
  printf 'bootstrap login URL: '; read -rs UJIRA_DB_BOOTSTRAP_URL; echo; export UJIRA_DB_BOOTSTRAP_URL
  printf 'migrator login URL: '; read -rs UJIRA_DB_MIGRATOR_URL; echo; export UJIRA_DB_MIGRATOR_URL
  npm run db:migrate -- up
  unset UJIRA_DB_BOOTSTRAP_URL UJIRA_DB_MIGRATOR_URL

That runs every pending migration, each under the login it names, while the
previous release keeps serving on the new schema as it does during any deploy.
It ends with a "db:migrate: up applied" line naming what it ran. Then deploy
straight away: the start step finds nothing left to run.
EOF
exit 1
