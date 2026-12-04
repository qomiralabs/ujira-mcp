#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# Keeps one issue labelled incident in step with the nightly database backup,
# as the uptime check does for the service: a backup that did not succeed
# opens the issue, or comments on the one already open; the next backup that
# succeeds comments and closes it. The issue is found by its exact title, so
# it never touches the uptime check's incidents.
#
# Usage: scripts/backup-incident.sh <result of the backup job> <run URL>
#   The result is what GitHub Actions reports for the job: success, failure,
#   cancelled or skipped. Anything but success counts as a failed backup.
# Needs gh, with GH_TOKEN and GH_REPO set. Exit codes: 0 the issue is in step,
# 1 gh failed, 2 a usage error.
set -euo pipefail

readonly TITLE='Nightly database backup failed'
readonly LABEL=incident

if [ "$#" -ne 2 ]; then
  echo 'usage: scripts/backup-incident.sh <success|failure|cancelled|skipped> <run URL>' >&2
  exit 2
fi
result=$1
run_url=$2
case "$result" in success | failure | cancelled | skipped) ;; *)
  echo "backup-incident: unknown job result: $result" >&2
  exit 2
  ;;
esac
case "$run_url" in https://*) ;; *)
  echo 'backup-incident: the run URL must be an https URL' >&2
  exit 2
  ;;
esac

today=$(date -u +%Y-%m-%d)
open=$(gh issue list --state open --label "$LABEL" --limit 100 --json number,title \
  --jq ".[] | select(.title == \"$TITLE\") | .number" | head -n 1)

if [ "$result" = success ]; then
  if [ -z "$open" ]; then
    echo 'backup-incident: the backup succeeded and no incident is open'
    exit 0
  fi
  gh issue comment "$open" --body "Recovered: the backup of $today (UTC) succeeded. Closing.

Run: $run_url" >/dev/null
  gh issue close "$open" >/dev/null
  echo "backup-incident: closed incident #$open"
  exit 0
fi

echo "event=backup_failed result=$result run=$run_url"
if [ -n "$open" ]; then
  gh issue comment "$open" --body "The backup of $today (UTC) did not succeed either (job result: $result).

Run: $run_url" >/dev/null
  echo "backup-incident: commented on incident #$open"
  exit 0
fi

body="The nightly database backup of $today (UTC) did not succeed (job result: $result). No new off site copy was stored. The job prunes nothing while backups fail, so the earlier copies stay until the bucket's own lifecycle rule removes them.

Run: $run_url

The job's log says which step failed, on the line starting with \`event=backup_failed\`. To check the bucket and try again, see \"Database backups\" in docs/runbooks/backups.md. This issue is commented on after every backup that fails, and closed by the next one that succeeds."

# The uptime check makes the label too; another run may have made it first.
gh label create "$LABEL" --color b60205 --description 'A service is down or degraded' \
  >/dev/null 2>&1 || true
number=$(gh issue create --title "$TITLE" --label "$LABEL" --body "$body")
echo "backup-incident: opened incident ${number##*/}"
