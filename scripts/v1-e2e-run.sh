#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Starts the built server (dist/server/main.js, both roles) on 127.0.0.1
# against Stellar testnet and the database scripts/v1-e2e-db.sh prepared,
# runs examples/v1-e2e.ts against it, and stops it again. The nightly testnet
# workflow runs exactly this, and so can a laptop.
#
# Reads from the environment: UJIRA_AGENT_SECRET, UJIRA_EXECUTOR_SECRET,
# UJIRA_FEE_SPONSOR_SECRET, UJIRA_KEY_ENCRYPTION_KEY and the UJIRA_DB_* URLs
# for the server; UJIRA_TREASURY_SECRET for the run. Each process gets only
# its own: the server never sees the treasury key, the run never sees the
# server's keys. Optional: UJIRA_E2E_PORT (default 8080), UJIRA_E2E_EVIDENCE.
#
# No value is ever printed. On failure the end of the server's log is shown;
# the server's log lines never carry a key, an address book or a body.
#
# Usage: npm run build && scripts/v1-e2e-run.sh
# Exit codes: 0 the run passed, 1 it failed or could not start.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"

server_keys=(UJIRA_AGENT_SECRET UJIRA_EXECUTOR_SECRET UJIRA_FEE_SPONSOR_SECRET UJIRA_KEY_ENCRYPTION_KEY)
run_keys=(UJIRA_TREASURY_SECRET)
db_keys=(UJIRA_DB_APP_URL UJIRA_DB_WORKER_URL UJIRA_DB_MIGRATOR_URL)
missing=()
for name in "${server_keys[@]}" "${run_keys[@]}" "${db_keys[@]}"; do
  [ -n "${!name:-}" ] || missing+=("$name")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "v1-e2e-run: not set: ${missing[*]}" >&2
  exit 1
fi
if [ ! -f dist/server/main.js ]; then
  echo "v1-e2e-run: dist/server/main.js is missing; run npm run build first" >&2
  exit 1
fi

port=${UJIRA_E2E_PORT:-8080}
work=$(mktemp -d)
log="$work/server.log"
server_pid=

stop_server() {
  if [ -n "$server_pid" ] && kill -0 "$server_pid" 2>/dev/null; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  server_pid=
}
show_log() {
  echo "--- the last 150 lines of the server log" >&2
  tail -n 150 "$log" >&2 || true
}
trap 'stop_server; rm -rf "$work"' EXIT

# Recipient labels are hashed under a key of their own. The run's database is
# made fresh for it, so a key made here for the one run is enough, unless one
# was given.
if [ -z "${UJIRA_LABEL_HASH_KEY:-}" ]; then
  UJIRA_LABEL_HASH_KEY="1:$(openssl rand -base64 32)"
  export UJIRA_LABEL_HASH_KEY
fi

# The web role still asks for the one mandate the earlier MCP served. Nothing
# in this run reaches it, and the keep alive pass that would read it is off,
# so it names a contract address that holds nothing.
env -u UJIRA_TREASURY_SECRET \
  UJIRA_NETWORK=testnet \
  UJIRA_MANDATE_ID=CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4 \
  UJIRA_KEEPALIVE=off \
  UJIRA_DEMO_FEATURES=off \
  UJIRA_SIGN_IN=on \
  UJIRA_PUBLIC_ORIGIN="http://127.0.0.1:$port" \
  UJIRA_HTTP_HOST=127.0.0.1 \
  PORT="$port" \
  UJIRA_TRUST_PROXY=0 \
  UJIRA_DATA_DIR="$work/data" \
  UJIRA_RECEIPTS_FILE="$work/data/receipts.json" \
  UJIRA_DB_TLS="${UJIRA_DB_TLS:-off}" \
  node dist/server/main.js >"$log" 2>&1 </dev/null &
server_pid=$!

# Up to two minutes for /healthz, giving up at once if the server exits.
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo "v1-e2e-run: the server exited before it was ready" >&2
    show_log
    exit 1
  fi
  if node -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) })
      .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
  ' "http://127.0.0.1:$port/healthz"; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "v1-e2e-run: the server did not answer /healthz in two minutes" >&2
  show_log
  exit 1
fi
echo "v1-e2e-run: server ready on 127.0.0.1:$port"

status=0
env -u UJIRA_AGENT_SECRET -u UJIRA_EXECUTOR_SECRET -u UJIRA_FEE_SPONSOR_SECRET \
  -u UJIRA_KEY_ENCRYPTION_KEY -u UJIRA_LABEL_HASH_KEY -u UJIRA_DB_APP_URL -u UJIRA_DB_WORKER_URL -u UJIRA_DB_READER_URL \
  -u UJIRA_DB_MIGRATOR_URL \
  UJIRA_E2E_URL="http://127.0.0.1:$port" \
  node_modules/.bin/tsx examples/v1-e2e.ts </dev/null || status=$?

if [ "$status" -ne 0 ]; then
  show_log
fi
stop_server
exit "$status"
