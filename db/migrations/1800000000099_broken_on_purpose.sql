-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Broken on purpose, to show CI fails on a migration that passes the lint
-- but cannot run. Reverted before merge.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local role ujira_owner;
alter table ujira.receipts add constraint receipts_broken_on_purpose
  check (no_such_column > 0) not valid;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local role ujira_owner;
alter table ujira.receipts drop constraint if exists receipts_broken_on_purpose;
