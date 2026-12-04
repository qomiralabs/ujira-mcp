#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Runs scripts/backup-incident.sh against a stand in for gh that records what
# it is asked and answers the open incidents it is told to. Checks a failed
# backup opens an incident or comments on the open one, a successful one
# closes it, and nothing else is touched.
#
# Usage: scripts/backup-incident.test.sh
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
script="$here/scripts/backup-incident.sh"
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT

mkdir "$sandbox/bin"
# The stand in: every call is appended to calls.log, one per line; `issue
# list` prints what OPEN_INCIDENT says, as the --jq filter would.
cat >"$sandbox/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_CALLS"
case "$1 $2" in
  'issue list') [ -z "${OPEN_INCIDENT:-}" ] || echo "$OPEN_INCIDENT" ;;
  'issue create') echo 'https://github.com/example/repo/issues/77' ;;
esac
EOF
chmod +x "$sandbox/bin/gh"

failures=0
run=https://github.com/example/repo/actions/runs/1

# check NAME OPEN_INCIDENT RESULT EXPECTED_STATUS EXPECTED_CALL_PATTERN...
check() {
  local name=$1 open=$2 result=$3 expected=$4
  shift 4
  local calls="$sandbox/calls.log" status=0 output
  : >"$calls"
  output=$(PATH="$sandbox/bin:$PATH" GH_CALLS="$calls" OPEN_INCIDENT="$open" \
    "$script" "$result" "$run" 2>&1) || status=$?
  if [ "$status" -ne "$expected" ]; then
    echo "FAIL $name: exit $status, expected $expected; output: $output" >&2
    failures=$((failures + 1))
    return
  fi
  local pattern
  for pattern in "$@"; do
    if ! grep -Eq -- "$pattern" "$calls"; then
      echo "FAIL $name: no gh call matching '$pattern'; calls:" >&2
      sed 's/^/  /' "$calls" >&2
      failures=$((failures + 1))
      return
    fi
  done
  echo "ok   $name"
}

calls_of() {
  grep -c -- "$1" "$sandbox/calls.log" || true
}

check 'a failure with no incident open opens one' '' failure 0 \
  '^issue list --state open --label incident' \
  '^issue create --title Nightly database backup failed --label incident --body .*job result: failure'
[ "$(calls_of 'issue comment')" = 0 ] || {
  echo 'FAIL a failure with no incident open also commented' >&2
  failures=$((failures + 1))
}

check 'a failure with an incident open comments on it' 12 cancelled 0 \
  '^issue comment 12 --body .*job result: cancelled'
[ "$(calls_of 'issue create')" = 0 ] || {
  echo 'FAIL a failure with an incident open opened another' >&2
  failures=$((failures + 1))
}

check 'a success with an incident open comments and closes it' 12 success 0 \
  '^issue comment 12 --body Recovered' '^issue close 12$'

check 'a success with no incident open does nothing' '' success 0 '^issue list'
[ "$(wc -l <"$sandbox/calls.log")" = 1 ] || {
  echo 'FAIL a success with no incident open made more than the one list call' >&2
  failures=$((failures + 1))
}

check 'an unknown result is a usage error' '' maybe 2
if PATH="$sandbox/bin:$PATH" GH_CALLS="$sandbox/calls.log" "$script" failure 'http://x' >/dev/null 2>&1; then
  echo 'FAIL an http run URL was accepted' >&2
  failures=$((failures + 1))
fi
if PATH="$sandbox/bin:$PATH" GH_CALLS="$sandbox/calls.log" "$script" failure >/dev/null 2>&1; then
  echo 'FAIL a missing argument was accepted' >&2
  failures=$((failures + 1))
fi

if [ "$failures" -gt 0 ]; then
  echo "backup-incident.test: $failures failure(s)" >&2
  exit 1
fi
echo 'backup-incident.test: every case passed'
