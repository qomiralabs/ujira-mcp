-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Broken on purpose, to show CI fails on a migration that cannot run. Reverted
-- in the next commit.

-- Up Migration
set local role ujira_owner;
alter table ujira.receipts add constraint receipts_broken_on_purpose
  check (no_such_column > 0) not valid;

-- Down Migration
set local role ujira_owner;
alter table ujira.receipts drop constraint if exists receipts_broken_on_purpose;
