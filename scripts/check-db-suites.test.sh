#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Self test for check-db-suites.sh. Run: scripts/check-db-suites.test.sh
# Each case builds a throwaway repository with test files and a vitest JSON
# report shaped like the real one, and checks the exit code and the output.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/check-db-suites.sh"
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

passed=0
failures=0

# repo <name> <file>...: a fresh repository with the files committed.
repo() {
  local dir="$work/$1" file
  shift
  git init -q "$dir"
  git -C "$dir" config user.name Test
  git -C "$dir" config user.email test@example.invalid
  git -C "$dir" config commit.gpgsign false
  git -C "$dir" config core.hooksPath /dev/null
  for file in "$@"; do
    mkdir -p "$(dirname "$dir/$file")"
    : >"$dir/$file"
  done
  git -C "$dir" add -A
  git -C "$dir" commit -q --allow-empty -m test
}

# report <name> <path:status:test statuses>...: a report for the repository
# <name>, one file per argument, the test statuses separated by commas.
report() {
  local name=$1 entry path status tests
  shift
  {
    echo '{"numTotalTests":0,"testResults":['
    local first=1
    for entry in "$@"; do
      IFS=: read -r path status tests <<<"$entry"
      [ "$first" -eq 1 ] || echo ','
      first=0
      printf '{"name":"%s","status":"%s","assertionResults":[' "$work/$name/$path" "$status"
      local sep='' t
      for t in ${tests//,/ }; do
        printf '%s{"title":"a test","status":"%s"}' "$sep" "$t"
        sep=','
      done
      echo ']}'
    done
    echo ']}'
  } >"$work/$name.json"
}

# expect <case name> <wanted exit code> <repository> <report> [text the output must contain]
expect() {
  local name=$1 want=$2 dir=$3 json=$4 needle=${5:-} got=0 out
  out=$("$script" "$json" "$dir" 2>&1) || got=$?
  if [ "$got" -eq "$want" ] && { [ -z "$needle" ] || grep -q -F -e "$needle" <<<"$out"; }; then
    echo "PASS  $name"
    passed=$((passed + 1))
  else
    echo "FAIL  $name: wanted exit $want${needle:+ and \"$needle\"}, got $got" >&2
    printf '%s\n' "$out" | sed 's/^/      /' >&2
    failures=$((failures + 1))
  fi
}

files=(src/db/a.test.ts src/db/repositories/b.test.ts src/keys/c.db.test.ts test/d.db.test.ts
  src/money/unit.test.ts test/unit.test.ts src/db/helper.ts)
all_passed=("src/db/a.test.ts:passed:passed,passed" src/db/repositories/b.test.ts:passed:passed
  src/keys/c.db.test.ts:passed:passed test/d.db.test.ts:passed:passed)

repo good "${files[@]}"
report good "${all_passed[@]}" src/money/unit.test.ts:failed:failed
expect "every database suite passed, a unit failure is left to the test step" 0 \
  "$work/good" "$work/good.json" "all 4 database suites ran and passed"

repo missing "${files[@]}"
report missing src/db/a.test.ts:passed:passed src/db/repositories/b.test.ts:passed:passed \
  src/keys/c.db.test.ts:passed:passed
expect "a suite outside src/db that did not run" 1 "$work/missing" "$work/missing.json" \
  "test/d.db.test.ts did not run"

repo nested "${files[@]}"
report nested src/db/a.test.ts:passed:passed src/keys/c.db.test.ts:passed:passed \
  test/d.db.test.ts:passed:passed
expect "a nested suite under src/db that did not run" 1 "$work/nested" "$work/nested.json" \
  "src/db/repositories/b.test.ts did not run"

repo failed "${files[@]}"
report failed src/db/a.test.ts:failed:passed,failed src/db/repositories/b.test.ts:passed:passed \
  src/keys/c.db.test.ts:passed:passed test/d.db.test.ts:passed:passed
expect "a failing suite" 1 "$work/failed" "$work/failed.json" "src/db/a.test.ts is failed"

repo skipped "${files[@]}"
report skipped src/db/a.test.ts:passed:passed,skipped src/db/repositories/b.test.ts:passed:passed \
  src/keys/c.db.test.ts:passed:passed test/d.db.test.ts:passed:pending
expect "a skipped test" 1 "$work/skipped" "$work/skipped.json" \
  "src/db/a.test.ts has tests that did not pass: skipped"
expect "a pending test is counted too" 1 "$work/skipped" "$work/skipped.json" \
  "2 of 4 database suites"

repo nothing src/money/unit.test.ts
report nothing src/money/unit.test.ts:passed:passed
expect "no database suite is tracked" 1 "$work/nothing" "$work/nothing.json" \
  "no database suite is tracked"

repo noreport "${files[@]}"
expect "the report is missing" 2 "$work/noreport" "$work/noreport.json" "not a readable vitest JSON report"
echo 'not json' >"$work/broken.json"
expect "the report is not JSON" 2 "$work/noreport" "$work/broken.json" "not a readable vitest JSON report"

mkdir -p "$work/notrepo"
expect "the repository is not a git repository" 2 "$work/notrepo" "$work/good.json" "git could not list"

echo "check-db-suites self test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
