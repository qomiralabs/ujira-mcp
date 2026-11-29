-- expand
-- no-transaction
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The reconcile sweep's order across every tenant: open payouts by when they
-- last moved. Only open payouts are in it, so it stays the size of the work in
-- flight however many payouts have finished.

-- Up Migration
-- One statement, so no timeout can be set before it, and a concurrent build holds
-- no lock that stops traffic.
create index concurrently if not exists payouts_open_by_moved
  on ujira.payouts (updated_at, id)
  where status in (
    'queued', 'submitting', 'pending_approval', 'approved', 'settling', 'needs_attention'
  );

-- Down Migration
drop index concurrently if exists ujira.payouts_open_by_moved;
