#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Fails if a test run's output carries a database credential. Two things are
# searched for, after colour codes are taken out:
#
# - the marker every test container password starts with
#   (src/db/testing/credentials.ts). Those passwords are fixed and harmless,
#   but one in the output means an error or a log carried a connection
#   setting, which anywhere else would have been a real password.
# - a postgres URL with a password in it, unless the password is a
#   placeholder such as [withheld] or ***.
#
# A hit is reported by line number only. The line itself is never printed, so
# the check cannot repeat what it found into the log it is guarding.
#
# Usage: scripts/check-test-output.sh <test output file>
# The marker is read from UJIRA_CREDENTIALS_FILE when set, for the self test.
# Exit codes: 0 nothing found, 1 a credential found, 2 the output or the marker
# could not be read.
set -euo pipefail

output=${1:-}
here=$(cd "$(dirname "$0")/.." && pwd)
credentials=${UJIRA_CREDENTIALS_FILE:-$here/src/db/testing/credentials.ts}

if [ -z "$output" ] || [ ! -r "$output" ]; then
  echo "usage: scripts/check-test-output.sh <test output file>" >&2
  exit 2
fi
marker=$(sed -n "s/^export const HARNESS_PASSWORD_MARKER = '\([^']*\)';\$/\1/p" "$credentials" 2>/dev/null || true)
if [ -z "$marker" ]; then
  echo "check-test-output: no HARNESS_PASSWORD_MARKER in $credentials" >&2
  exit 2
fi

plain=$(mktemp)
trap 'rm -f "$plain"' EXIT
sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$output" >"$plain"

problems=0
while IFS=: read -r number _; do
  echo "check-test-output: line $number carries a test container password" >&2
  problems=$((problems + 1))
done < <(grep -n -F -e "$marker" "$plain" || true)

# user:password@ in a postgres URL, where the password is not a placeholder.
url='postgres(ql)?://[^/@[:space:]:]+:[^/@[:space:]]+@'
placeholder='postgres(ql)?://[^/@[:space:]:]+:(\[[A-Za-z ]+\]|\*+)@'
while IFS=: read -r number _; do
  echo "check-test-output: line $number carries a postgres URL with a password" >&2
  problems=$((problems + 1))
done < <(sed -E "s#${placeholder}##g" "$plain" | grep -n -E -e "$url" || true)

if [ "$problems" -gt 0 ]; then
  echo "check-test-output: $problems lines carry a database credential" >&2
  exit 1
fi
echo "check-test-output: no database credential in $(wc -l <"$plain") lines"
