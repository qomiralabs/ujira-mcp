#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Hosts mount volumes owned by root, which the node user cannot write to. So
# when the container starts as root, the one thing done as root is handing
# the receipts directory to node; the server itself always runs as node.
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

as_root=false
if [ "$(id -u)" = "0" ]; then
  as_root=true
  dir=$(dirname "${UJIRA_RECEIPTS_FILE:-/data/receipts.json}")
  mkdir -p "$dir"
  chown node:node "$dir"
  # The console registry lives in the data directory, the receipts one unless set apart.
  if [ -n "${UJIRA_DATA_DIR:-}" ]; then
    mkdir -p "$UJIRA_DATA_DIR"
    chown node:node "$UJIRA_DATA_DIR"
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
