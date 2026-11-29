-- contract
-- no-transaction
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Checks the sponsorships already stored against the member key, in a
-- transaction of its own, so the scan takes only a lock that lets traffic
-- through. Every row written before it names no member, which the key allows,
-- so this cannot fail on data the previous release wrote.

-- Up Migration
do $validate$
begin
  set local lock_timeout = '5s';
  set local statement_timeout = '60s';
  set local role ujira_owner;
  alter table ujira.fee_sponsorships validate constraint fee_sponsorships_member;
end
$validate$;

-- Down Migration
do $unvalidate$
declare
  definition text;
begin
  set local lock_timeout = '5s';
  set local statement_timeout = '60s';
  set local role ujira_owner;
  -- The same key, not valid again, so the previous migration's down still fits.
  select pg_get_constraintdef(c.oid) into definition
    from pg_catalog.pg_constraint as c
   where c.conrelid = 'ujira.fee_sponsorships'::regclass
     and c.conname = 'fee_sponsorships_member';
  alter table ujira.fee_sponsorships drop constraint fee_sponsorships_member;
  execute format(
    'alter table ujira.fee_sponsorships add constraint fee_sponsorships_member %s not valid',
    definition
  );
end
$unvalidate$;
