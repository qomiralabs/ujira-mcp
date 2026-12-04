#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Hosts mount volumes owned by root, which the node user cannot write to. So
# when the container starts as root with the file store, the one thing done
# as root is handing its directories to node; the server itself always runs
# as node. If that fails, the server refuses to start and names the setting.
# With UJIRA_STORE=postgres nothing is kept on disk and no directory is made
# or touched, so the container runs with no volume, or a read only one.
#
# The migrator and bootstrap logins own the schema and are not bound by row
# level security, and the web role faces the internet. So when the server is
# what starts, its migration step runs first in a process of its own, and the
# server is then started without those two URLs in its environment at all.
# Deleting them inside the server would still leave them in /proc/self/environ.
# A failed or refused run exits non zero here, before anything listens, as it
# did when the server ran the step itself. Any other command is left alone, so
# `node dist/db/migrate-cli.js up` still gets the logins it needs.
set -eu

hand_to_node() {
  { mkdir -p "$1" && chown node:node "$1"; } 2>/dev/null || true
}

as_root=false
if [ "$(id -u)" = "0" ]; then
  as_root=true
  if [ "${UJIRA_STORE:-}" != postgres ]; then
    hand_to_node "$(dirname "${UJIRA_RECEIPTS_FILE:-/data/receipts.json}")"
    # The console registry lives in the data directory, the receipts one unless set apart.
    if [ -n "${UJIRA_DATA_DIR:-}" ]; then
      hand_to_node "$UJIRA_DATA_DIR"
    fi
  fi
fi

as_node() {
  if [ "$as_root" = true ]; then
    setpriv --reuid=node --regid=node --init-groups -- "$@"
  else
    "$@"
  fi
}

if [ "$#" -ge 2 ] && [ "$1" = node ] && [ "$2" = dist/server/main.js ] &&
  [ -n "${UJIRA_DB_MIGRATOR_URL:-}${UJIRA_DB_BOOTSTRAP_URL:-}" ]; then
  as_node node dist/server/migrate-main.js
  set -- env -u UJIRA_DB_MIGRATOR_URL -u UJIRA_DB_BOOTSTRAP_URL \
    UJIRA_MIGRATIONS_RAN_BEFORE_START=1 "$@"
fi

if [ "$as_root" = true ]; then
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi
exec "$@"
