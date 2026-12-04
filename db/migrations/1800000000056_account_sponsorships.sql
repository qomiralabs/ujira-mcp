-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Accounts the sponsor opened for principals whose wallet had none. The
-- sponsor pays the reserves the network locks for the new account and its
-- USDC trustline, so a principal never needs XLM to start. The wallet owns
-- the account; the sponsor is never a signer on it.
--
-- A row holds the opening a project prepared for its signed in wallet, the
-- envelope the wallet is asked to sign, until it is reserved, sent and
-- created, or released because the network never took it. Each project
-- keeps one row and reuses it, so a prepare that is never signed leaves
-- nothing behind.
--
-- The sponsor opens one account per principal and one per wallet, ever:
-- two unique indexes over the rows that hold a reserve, reserved or created,
-- refuse a second whichever project or principal asks. A prepared or
-- released row holds nothing and is in neither.
--
-- Everyone together is held to a daily total of reserves, the way the fee
-- sponsor is. The total is read by one definer function that sees only the
-- day, the reserve and the status of every row, under a transaction lock,
-- so two reservations of different principals queue and cannot both pass.
-- No new role is made: the function belongs to the caps role, so this runs
-- as the migrator.
--
-- Reserves are XLM in stroops, the network's own unit, not principal money,
-- so they are bigint here rather than an amount column.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.account_sponsorships (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  -- The wallet the account is opened for, a Stellar account address.
  account text not null
    constraint account_sponsorships_account_format check (account ~ '^G[A-Z2-7]{55}$'),
  -- The unsigned opening, as prepared, and the hash the network knows it by.
  envelope text not null
    constraint account_sponsorships_envelope_length check (length(envelope) between 1 and 20000),
  tx_hash ujira.hash32 not null,
  -- After this the network refuses the envelope.
  expires_at timestamptz not null,
  -- The UTC day it counts against once reserved.
  day date not null,
  reserve_stroops bigint not null
    constraint account_sponsorships_reserve_positive check (reserve_stroops > 0),
  max_fee_stroops bigint not null
    constraint account_sponsorships_max_fee_positive check (max_fee_stroops > 0),
  status text not null default 'prepared'
    constraint account_sponsorships_status
      check (status in ('prepared', 'reserved', 'created', 'released')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint account_sponsorships_one_per_project unique (principal_id, project_id),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id)
);

create unique index account_sponsorships_one_per_principal
  on ujira.account_sponsorships (principal_id)
  where status in ('reserved', 'created');
create unique index account_sponsorships_one_per_account
  on ujira.account_sponsorships (account)
  where status in ('reserved', 'created');
create index account_sponsorships_by_day
  on ujira.account_sponsorships (day)
  where status in ('reserved', 'created');

-- Created is for good. A released opening can be prepared again, and a
-- prepared one is replaced in place, which is no move at all.
insert into ujira.status_transitions (machine, from_status, to_status) values
  ('account_sponsorship', 'prepared', 'reserved'),
  ('account_sponsorship', 'reserved', 'created'),
  ('account_sponsorship', 'reserved', 'released'),
  ('account_sponsorship', 'released', 'prepared');

create trigger account_sponsorships_status before update on ujira.account_sponsorships
  for each row execute function ujira.check_transition('account_sponsorship');
create trigger account_sponsorships_touch before update on ujira.account_sponsorships
  for each row execute function ujira.touch();

select ujira.apply_tenant_policies('ujira.account_sponsorships');

-- The app prepares, reserves and closes an opening. It never rewrites whose
-- it is. Submitting a signed opening is a web request, so the worker gets
-- nothing.
grant select on ujira.account_sponsorships to ujira_app, ujira_reader;
grant insert (
  principal_id, project_id, account, envelope, tx_hash, expires_at, day,
  reserve_stroops, max_fee_stroops
) on ujira.account_sponsorships to ujira_app;
grant update (
  account, envelope, tx_hash, expires_at, day, reserve_stroops, max_fee_stroops, status
) on ujira.account_sponsorships to ujira_app;

-- What the daily total needs and nothing else, on the rows that count.
create policy account_sponsor_caps on ujira.account_sponsorships
  for select to ujira_fn_caps using (status in ('reserved', 'created'));
grant select (day, reserve_stroops, status) on ujira.account_sponsorships to ujira_fn_caps;

-- The reserves every principal together has reserved or been given on a
-- day. Holds a lock until the transaction ends, so the caller's reservation
-- is written before the next caller counts.
create function ujira.account_sponsor_global_used(p_day date) returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  used bigint;
begin
  if ujira.current_project_id() is null then
    raise exception using
      errcode = '42501',
      message = 'an account sponsorship cannot be reserved under scope all';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ujira.account_sponsor_global_used', 0)
  );
  select coalesce(sum(s.reserve_stroops), 0)::bigint into used
    from ujira.account_sponsorships as s
   where s.day = p_day and s.status in ('reserved', 'created');
  return used;
end
$fn$;

revoke all on function ujira.account_sponsor_global_used(date) from public;
grant execute on function ujira.account_sponsor_global_used(date) to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_caps;
alter function ujira.account_sponsor_global_used(date) owner to ujira_fn_caps;
revoke create on schema ujira from ujira_fn_caps;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.account_sponsor_global_used(date);
drop table ujira.account_sponsorships;
delete from ujira.status_transitions where machine = 'account_sponsorship';

reset role;
