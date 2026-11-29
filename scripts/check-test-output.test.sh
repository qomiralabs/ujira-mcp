#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Self test for check-test-output.sh. Run: scripts/check-test-output.test.sh
# Each case writes a throwaway test output and checks the exit code, the
# output, and that a hit is never printed back.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/check-test-output.sh"
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

passed=0
failures=0
# Built from parts, so this file holds no value the check would find.
marker="probe-$$-marker"
secret="s3cret-$$-value"
pg="postgresql"
cat >"$work/credentials.ts" <<EOF
export const HARNESS_PASSWORD_MARKER = '$marker';
EOF
export UJIRA_CREDENTIALS_FILE="$work/credentials.ts"

# expect <case name> <wanted exit code> <output file> [text the output must contain]
expect() {
  local name=$1 want=$2 file=$3 needle=${4:-} got=0 out
  out=$("$script" "$file" 2>&1) || got=$?
  if [ "$got" -eq "$want" ] && { [ -z "$needle" ] || grep -q -F -e "$needle" <<<"$out"; } &&
    ! grep -q -F -e "$marker" <<<"$out" && ! grep -q -F -e "$secret" <<<"$out"; then
    echo "PASS  $name"
    passed=$((passed + 1))
  else
    echo "FAIL  $name: wanted exit $want${needle:+ and \"$needle\"} with no hit printed, got $got" >&2
    printf '%s\n' "$out" | sed 's/^/      /' >&2
    failures=$((failures + 1))
  fi
}

# case <name> <content>: writes the content to a file named after the case.
case_file() { printf '%b\n' "$2" >"$work/$1.log"; echo "$work/$1.log"; }

expect "a clean run" 0 "$(case_file clean ' ✓  db  src/db/grants.test.ts (17 tests)\n Test Files  2 passed')" \
  "no database credential in 2 lines"
expect "the container password marker" 1 \
  "$(case_file marker "first\nerror: password ${marker}-admin rejected")" \
  "line 2 carries a test container password"
expect "the marker split by colour codes" 1 \
  "$(case_file colour "\x1b[31m${marker%%-*}\x1b[39m-${marker#*-}")" \
  "line 1 carries a test container password"
expect "a postgres URL with a password" 1 \
  "$(case_file url "connecting to ${pg}://app:${secret}@127.0.0.1:5432/app")" \
  "line 1 carries a postgres URL with a password"
expect "the short scheme" 1 "$(case_file short "postgres://app:${secret}@db/app")" \
  "carries a postgres URL with a password"
expect "a withheld password" 0 "$(case_file withheld "${pg}://app:[withheld]@127.0.0.1:5432/app")"
expect "a masked password" 0 "$(case_file masked "${pg}://app:****@127.0.0.1:5432/app")"
expect "a URL with no password" 0 "$(case_file nopass "${pg}://app@127.0.0.1:5432/app")"
expect "a masked URL next to a real one" 1 \
  "$(case_file both "${pg}://a:[withheld]@h/d and ${pg}://b:${secret}@h/d")" \
  "line 1 carries a postgres URL with a password"
expect "the output is missing" 2 "$work/none.log" "usage"

echo 'export const SOMETHING_ELSE = 1;' >"$work/empty-credentials.ts"
UJIRA_CREDENTIALS_FILE="$work/empty-credentials.ts" expect "the marker cannot be read" 2 \
  "$work/clean.log" "no HARNESS_PASSWORD_MARKER"

echo "check-test-output self test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
