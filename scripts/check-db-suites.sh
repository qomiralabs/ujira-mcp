#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Fails unless every database suite ran and passed in a vitest run, read from
# the run's JSON report. A database suite is a tracked test file under src/db,
# or one named *.db.test.ts under src or test, the convention vitest.config.ts
# documents. The list comes from git, not from the vitest config, so a config
# change that stops picking a suite up, a missing docker daemon or a skipped
# test shows up here instead of as a shorter, still green run.
#
# For each suite, the file must be in the report, its status must be passed,
# and every test in it must have passed: a skipped or todo test fails it too.
# Unit test files are left to the test step itself.
#
# Usage: scripts/check-db-suites.sh <vitest JSON report> [repository]
# Exit codes: 0 every database suite ran and passed, 1 one did not or none was
# found, 2 the report or the repository could not be read.
set -euo pipefail

# Any GIT_ variable could point git at another repository or index, so none
# is inherited.
while IFS= read -r variable; do unset "$variable"; done < <(git rev-parse --local-env-vars)

report=${1:-}
repo=${2:-$(cd "$(dirname "$0")/.." && pwd)}

if [ -z "$report" ]; then
  echo "usage: scripts/check-db-suites.sh <vitest JSON report> [repository]" >&2
  exit 2
fi
if [ ! -r "$report" ] || ! jq -e '.testResults | type == "array"' "$report" >/dev/null 2>&1; then
  echo "check-db-suites: $report is not a readable vitest JSON report" >&2
  exit 2
fi
repo=$(cd "$repo" && pwd -P) || exit 2
if ! suites=$(git -C "$repo" ls-files -- \
  ':(glob)src/db/**/*.test.ts' ':(glob)src/**/*.db.test.ts' ':(glob)test/**/*.db.test.ts'); then
  echo "check-db-suites: git could not list the files in $repo" >&2
  exit 2
fi
if [ -z "$suites" ]; then
  echo "check-db-suites: no database suite is tracked; the naming convention moved?" >&2
  exit 1
fi

# One line per file in the report: the path relative to the repository, the
# file's status, then each test's status that is not passed.
results=$(jq -r --arg root "$repo/" '
  .testResults[]
  | [ (.name | ltrimstr($root)), .status,
      ([.assertionResults[]? | select(.status != "passed") | .status] | unique | join(",")) ]
  | @tsv' "$report")

problems=0
count=0
while IFS= read -r suite; do
  count=$((count + 1))
  line=$(awk -F '\t' -v want="$suite" '$1 == want { print; exit }' <<<"$results")
  if [ -z "$line" ]; then
    echo "check-db-suites: $suite did not run" >&2
    problems=$((problems + 1))
    continue
  fi
  IFS=$'\t' read -r _ status others <<<"$line"
  if [ "$status" != "passed" ]; then
    echo "check-db-suites: $suite is $status" >&2
    problems=$((problems + 1))
  elif [ -n "$others" ]; then
    echo "check-db-suites: $suite has tests that did not pass: $others" >&2
    problems=$((problems + 1))
  fi
done <<<"$suites"

if [ "$problems" -gt 0 ]; then
  echo "check-db-suites: $problems of $count database suites did not run and pass" >&2
  exit 1
fi
echo "check-db-suites: all $count database suites ran and passed"
