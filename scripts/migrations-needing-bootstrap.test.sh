#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Self test for migrations-needing-bootstrap.sh. Run:
#   scripts/migrations-needing-bootstrap.test.sh
# Builds a throwaway repository with a history of migrations and checks the
# exit code, the listed files and the instruction for each range.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/migrations-needing-bootstrap.sh"
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

passed=0
failures=0
ok() {
  passed=$((passed + 1))
  echo "ok: $1"
}
bad() {
  failures=$((failures + 1))
  echo "FAILED: $1"
}

repo="$work/repo"
git init -q -b main "$repo"
git -C "$repo" config user.name Test
git -C "$repo" config user.email test@example.invalid
git -C "$repo" config commit.gpgsign false
git -C "$repo" config core.hooksPath /dev/null
# Keep carriage returns as written, whatever the global config says, so the
# CRLF case below commits one.
git -C "$repo" config core.autocrlf false

# migration <file> <second line or ''>: a migration whose second line is the
# one given, or that has no second line of its own when it is ''.
migration() {
  local file="$repo/$1"
  mkdir -p "$(dirname "$file")"
  {
    echo '-- expand'
    [ -n "$2" ] && printf '%s\n' "$2"
    echo '-- Up Migration'
    echo 'select 1;'
    echo '-- Down Migration'
    echo 'select 1;'
  } >"$file"
}

commit() {
  git -C "$repo" add -A
  git -C "$repo" commit -q --allow-empty -m "$1"
  git -C "$repo" rev-parse HEAD
}

# c0: what production runs. One migration for each login.
migration db/migrations/100_first.sql ''
migration db/migrations/101_roles.sql '-- bootstrap'
c0=$(commit c0)

# c1: one bootstrap migration and one migrator migration, plus files that are
# not migrations the runner reads: a fixture folder, a nested folder, a file
# that is not SQL, and a migrator file marked no-transaction.
migration db/migrations/110_new_role.sql '-- bootstrap'
migration db/migrations/111_new_table.sql ''
migration db/migrations/112_concurrent_index.sql '-- no-transaction'
migration scripts/fixtures/migrations/900_fixture.sql '-- bootstrap'
migration db/migrations/nested/120_nested.sql '-- bootstrap'
printf -- '-- expand\n-- bootstrap\n' >"$repo/db/migrations/README.txt"
c1=$(commit c1)

# c2: a bootstrap migration written with CRLF line endings, and a change to a
# migration production has already run, which does not run again.
migration db/migrations/130_crlf_role.sql '-- bootstrap'
sed -i 's/$/\r/' "$repo/db/migrations/130_crlf_role.sql"
echo '-- a comment added later' >>"$repo/db/migrations/101_roles.sql"
c2=$(commit c2)

# c3: a bootstrap migration renamed. The runner knows a migration by its file
# name, so the new name is a migration it has not run.
git -C "$repo" mv db/migrations/110_new_role.sql db/migrations/140_new_role.sql
c3=$(commit c3)

# c4: files the runner does not take for bootstrap ones: the marker on the
# third line, the marker with a trailing space, the marker in another case,
# a file with only one line, and an empty file. One migration is deleted.
{
  echo '-- expand'
  echo '-- no-transaction'
  echo '-- bootstrap'
  echo '-- Up Migration'
  echo 'select 1;'
  echo '-- Down Migration'
} >"$repo/db/migrations/150_marker_on_third_line.sql"
migration db/migrations/151_trailing_space.sql '-- bootstrap '
migration db/migrations/152_upper_case.sql '-- BOOTSTRAP'
echo '-- expand' >"$repo/db/migrations/153_one_line.sql"
: >"$repo/db/migrations/154_empty.sql"
git -C "$repo" rm -q db/migrations/111_new_table.sql
c4=$(commit c4)

# c5 on a branch from c0 that never saw c1 to c4: a bootstrap migration with
# a space in its name.
git -C "$repo" checkout -q -b side "$c0"
migration 'db/migrations/160_side role.sql' '-- bootstrap'
c5=$(commit c5)
git -C "$repo" checkout -q -

out="$work/out"

# run <args...>: run the script in the repository, keep its output in $out
# and print its exit code.
run() {
  local rc=0
  (cd "$repo" && "$script" "$@") >"$out" 2>&1 || rc=$?
  echo "$rc"
}

# listed: the files the output lists, one per line, in order.
listed() {
  sed -n 's/^  db\/migrations\//db\/migrations\//p' "$out"
}

# check <name> <expected exit> <expected files, newline separated> <args...>
check() {
  local name=$1 code=$2 files=$3 rc
  shift 3
  rc=$(run "$@")
  if [ "$rc" != "$code" ]; then
    bad "$name: exit $rc, wanted $code: $(cat "$out")"
    return
  fi
  if [ "$(listed)" != "$files" ]; then
    bad "$name: listed [$(listed | paste -sd, -)], wanted [$(paste -sd, - <<<"$files")]"
    return
  fi
  ok "$name"
}

# has <name> <fixed text>: the last output holds the text.
has() {
  if grep -qF -- "$2" "$out"; then ok "$1"; else bad "$1: no '$2' in: $(cat "$out")"; fi
}

check 'a release that adds one bootstrap migration exits 1 and lists only it' 1 \
  'db/migrations/110_new_role.sql' "$c0" "$c1"
has 'the instruction asks for the bootstrap login URL' "export UJIRA_DB_BOOTSTRAP_URL"
has 'the instruction asks for the migrator login URL' "export UJIRA_DB_MIGRATOR_URL"
has 'the URLs are read without echo, never typed into the history' "read -rs UJIRA_DB_BOOTSTRAP_URL"
has 'the instruction runs the migrations up' "npm run db:migrate -- up"
has 'the instruction checks out the release' "git checkout $c1"
has 'the instruction says to run them before deploying' "before deploying"
has 'the count is given' "1 migration added"

check 'the same commit twice adds nothing and exits 0' 0 '' "$c0" "$c0"
has 'an empty range says nothing needs the bootstrap login' "no migration added"

if git -C "$repo" cat-file blob "$c2:db/migrations/130_crlf_role.sql" | sed -n 2p | grep -q $'\r$'; then
  ok 'the CRLF migration was committed with its carriage returns'
else
  bad 'the CRLF migration lost its carriage returns when committed'
fi
check 'a CRLF bootstrap migration is listed, a changed old one is not' 1 \
  'db/migrations/130_crlf_role.sql' "$c1" "$c2"

check 'a renamed bootstrap migration is listed under its new name' 1 \
  'db/migrations/140_new_role.sql' "$c2" "$c3"

check 'markers the runner does not read, and a deletion, exit 0' 0 '' "$c3" "$c4"

check 'two releases at once list both bootstrap migrations in order' 1 \
  "db/migrations/110_new_role.sql
db/migrations/130_crlf_role.sql" "$c0" "$c2"
has 'the count covers both' "2 migrations added"

check 'four releases at once list what the last one holds' 1 \
  "db/migrations/130_crlf_role.sql
db/migrations/140_new_role.sql" "$c0" "$c4"

check 'rolling back adds nothing and exits 0' 0 '' "$c4" "$c0"

check 'a release that is not a descendant compares the trees' 1 \
  'db/migrations/160_side role.sql' "$c4" "$c5"

check 'branch names resolve' 1 'db/migrations/160_side role.sql' main side

short_c0=$(git -C "$repo" rev-parse --short "$c0")
check 'a short commit id resolves' 1 'db/migrations/110_new_role.sql' "$short_c0" "$c1"
has 'the checkout names the full commit id' "git checkout $c1"

check 'no arguments is a usage error' 2 ''
has 'the usage is printed' 'usage:'
check 'one argument is a usage error' 2 '' "$c0"
check 'three arguments is a usage error' 2 '' "$c0" "$c1" "$c2"
check 'an empty argument is a usage error' 2 '' '' "$c1"
check 'an unknown from commit exits 2' 2 '' 0000000000000000000000000000000000000001 "$c1"
has 'the unknown commit is named' 'not a commit'
check 'an unknown to commit exits 2' 2 '' "$c0" no-such-branch
check 'an option-looking argument is not passed to git' 2 '' --output=/tmp/x "$c1"

outside="$work/not-a-repo"
mkdir -p "$outside"
rc=0
(cd "$outside" && GIT_CEILING_DIRECTORIES="$work" "$script" "$c0" "$c1") >"$out" 2>&1 || rc=$?
if [ "$rc" = 2 ]; then ok 'outside a repository exits 2'; else bad "outside a repository exits $rc: $(cat "$out")"; fi

echo "passed: $passed, failed: $failures"
[ "$failures" = 0 ]
