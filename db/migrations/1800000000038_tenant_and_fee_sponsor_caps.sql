-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Caps that look past one tenant. A free wallet can sign in and make
-- principals, so a fee sponsor cap per principal alone does not bound what one
-- person can cost the sponsor, and nothing bounded what everyone together
-- could. Two more daily totals sit on top of each principal's own: one per
-- member, across every principal that member signs for, and one for the whole
-- service.
--
-- Neither total belongs to a tenant, so both tables are sealed: no service
-- role can read or write them, and only functions owned by ujira_fn_caps
-- reach them. A trigger on ujira.fee_sponsorships keeps them equal to what the
-- sponsorship rows hold, whichever way a row moves, so the app can move a
-- total only by moving a sponsorship. A reservation reads both totals through
-- fee_sponsor_shared_lock, which locks them after the principal's day row and
-- before the trigger writes them. Every path takes the principal's day, then
-- the member's, then the service's, so racing reservations queue on the same
-- rows and cannot both pass a cap, and no two of them wait on each other in a
-- circle.
--
-- A sponsorship now names the member it is charged to, by a key that carries
-- its principal, so a row can only ever charge a member of its own principal.
-- Rows from before have none and count against no shared total, as they never
-- did. The key is added not valid; the next migration validates it.
--
-- Also here: how many projects the transaction's principal has. A project
-- context sees only its own project, so it cannot count its siblings, and the
-- API needs the count to hold a principal to a number of projects.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Shared by the server, so created only if missing and never dropped below.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_fn_caps') then
    create role ujira_fn_caps nologin noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_fn_caps' and rolbypassrls
  ) then
    alter role ujira_fn_caps nobypassrls;
  end if;
end
$roles$;

grant ujira_fn_caps to ujira_owner;

set local role ujira_owner;

create table ujira.fee_sponsor_member_days (
  member_id uuid not null references ujira.members (id),
  -- The UTC day the sponsored transactions were reserved on.
  day date not null,
  -- Settled charges plus the maximum of every reservation still open, across
  -- every principal the member sent them for.
  used_stroops bigint not null default 0
    constraint fee_sponsor_member_days_used_not_negative check (used_stroops >= 0),
  primary key (member_id, day)
);

create table ujira.fee_sponsor_global_days (
  day date primary key,
  used_stroops bigint not null default 0
    constraint fee_sponsor_global_days_used_not_negative check (used_stroops >= 0)
);

alter table ujira.fee_sponsor_member_days enable row level security;
alter table ujira.fee_sponsor_member_days force row level security;
create policy owner_all on ujira.fee_sponsor_member_days for all to ujira_owner
  using (true) with check (true);
create policy caps on ujira.fee_sponsor_member_days for all to ujira_fn_caps
  using (true) with check (true);

alter table ujira.fee_sponsor_global_days enable row level security;
alter table ujira.fee_sponsor_global_days force row level security;
create policy owner_all on ujira.fee_sponsor_global_days for all to ujira_owner
  using (true) with check (true);
create policy caps on ujira.fee_sponsor_global_days for all to ujira_fn_caps
  using (true) with check (true);

alter table ujira.fee_sponsorships add column member_id uuid;
alter table ujira.fee_sponsorships
  add constraint fee_sponsorships_member
    foreign key (principal_id, member_id)
    references ujira.principal_members (principal_id, member_id) not valid;

-- A released envelope sent again is charged to whoever sends it this time.
grant update (member_id) on ujira.fee_sponsorships to ujira_app;

-- What the functions below read, each held to the transaction's principal.
create policy caps on ujira.principal_members for select to ujira_fn_caps
  using (principal_id = ujira.current_principal_id());
create policy caps on ujira.projects for select to ujira_fn_caps
  using (principal_id = ujira.current_principal_id());

grant usage on schema ujira to ujira_fn_caps;
grant select, insert, update on ujira.fee_sponsor_member_days, ujira.fee_sponsor_global_days
  to ujira_fn_caps;
grant select on ujira.principal_members, ujira.projects to ujira_fn_caps;
grant execute on function
  ujira.current_principal_id(),
  ujira.project_scope_all(),
  ujira.current_project_id()
  to ujira_fn_caps;

-- Moves the member's and the service's totals for one day by delta. Only the
-- trigger below calls it.
create function ujira.fee_sponsor_shared_add(p_member uuid, p_day date, p_delta bigint)
  returns void
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if p_delta = 0 then
    return;
  end if;
  -- Giving back only ever follows a charge, so its rows exist; an insert
  -- would check its negative value against the table before it found them.
  if p_delta < 0 then
    update ujira.fee_sponsor_member_days as m
       set used_stroops = m.used_stroops + p_delta
     where m.member_id = p_member and m.day = p_day;
    update ujira.fee_sponsor_global_days as g
       set used_stroops = g.used_stroops + p_delta
     where g.day = p_day;
    return;
  end if;
  insert into ujira.fee_sponsor_member_days as m (member_id, day, used_stroops)
    values (p_member, p_day, p_delta)
    on conflict on constraint fee_sponsor_member_days_pkey
      do update set used_stroops = m.used_stroops + excluded.used_stroops;
  insert into ujira.fee_sponsor_global_days as g (day, used_stroops)
    values (p_day, p_delta)
    on conflict on constraint fee_sponsor_global_days_pkey
      do update set used_stroops = g.used_stroops + excluded.used_stroops;
end
$fn$;

-- What a sponsorship holds against the shared totals: its maximum while it is
-- open, what the network charged once settled, nothing once released, and
-- nothing at all when it names no member.
create function ujira.fee_sponsor_shared_count() returns trigger
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  was bigint := 0;
  holds bigint := 0;
begin
  if tg_op = 'UPDATE' and old.member_id is not null then
    was := case old.status
      when 'reserved' then old.max_fee_stroops
      when 'settled' then old.charged_stroops
      else 0
    end;
  end if;
  if new.member_id is not null then
    holds := case new.status
      when 'reserved' then new.max_fee_stroops
      when 'settled' then new.charged_stroops
      else 0
    end;
  end if;
  if tg_op = 'UPDATE' and old.member_id is not distinct from new.member_id
     and old.day = new.day then
    if new.member_id is not null then
      perform ujira.fee_sponsor_shared_add(new.member_id, new.day, holds - was);
    end if;
  else
    if was <> 0 then
      perform ujira.fee_sponsor_shared_add(old.member_id, old.day, -was);
    end if;
    if holds <> 0 then
      perform ujira.fee_sponsor_shared_add(new.member_id, new.day, holds);
    end if;
  end if;
  return null;
end
$fn$;

create trigger fee_sponsorships_shared_totals
  after insert or update on ujira.fee_sponsorships
  for each row execute function ujira.fee_sponsor_shared_count();

-- The member a signed in wallet is in the transaction's principal, with that
-- member's total and the service's total for the day, both locked until the
-- transaction ends. No row when the wallet is not an active member of the
-- principal: a project can charge only its own principal's members.
create function ujira.fee_sponsor_shared_lock(p_member_wallet text, p_day date)
  returns table (member uuid, member_used_stroops bigint, global_used_stroops bigint)
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  found_member uuid;
  member_total bigint;
  global_total bigint;
begin
  -- Scope all reads and never writes, under every policy, so here too.
  if ujira.current_project_id() is null then
    raise exception using
      errcode = '42501',
      message = 'a fee sponsorship cannot be reserved under scope all';
  end if;
  select pm.member_id into found_member
    from ujira.principal_members as pm
   where pm.principal_id = ujira.current_principal_id()
     and pm.wallet_address = p_member_wallet
     and pm.status = 'active';
  if not found then
    return;
  end if;
  insert into ujira.fee_sponsor_member_days as m (member_id, day)
    values (found_member, p_day)
    on conflict on constraint fee_sponsor_member_days_pkey do nothing;
  select m.used_stroops into strict member_total
    from ujira.fee_sponsor_member_days as m
   where m.member_id = found_member and m.day = p_day
     for update;
  insert into ujira.fee_sponsor_global_days as g (day)
    values (p_day)
    on conflict on constraint fee_sponsor_global_days_pkey do nothing;
  select g.used_stroops into strict global_total
    from ujira.fee_sponsor_global_days as g
   where g.day = p_day
     for update;
  return query select found_member, member_total, global_total;
end
$fn$;

-- The transaction's principal's projects, counted whatever project the
-- context names.
create function ujira.principal_project_count() returns bigint
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select count(*) from ujira.projects as p where p.principal_id = ujira.current_principal_id()
$fn$;

revoke all on function ujira.fee_sponsor_shared_add(uuid, date, bigint) from public;
revoke all on function ujira.fee_sponsor_shared_count() from public;
revoke all on function ujira.fee_sponsor_shared_lock(text, date) from public;
revoke all on function ujira.principal_project_count() from public;
grant execute on function ujira.fee_sponsor_shared_lock(text, date) to ujira_app;
grant execute on function ujira.principal_project_count() to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_caps;
alter function ujira.fee_sponsor_shared_add(uuid, date, bigint) owner to ujira_fn_caps;
alter function ujira.fee_sponsor_shared_count() owner to ujira_fn_caps;
alter function ujira.fee_sponsor_shared_lock(text, date) owner to ujira_fn_caps;
alter function ujira.principal_project_count() owner to ujira_fn_caps;
revoke create on schema ujira from ujira_fn_caps;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop trigger fee_sponsorships_shared_totals on ujira.fee_sponsorships;
drop function ujira.principal_project_count();
drop function ujira.fee_sponsor_shared_lock(text, date);
drop function ujira.fee_sponsor_shared_count();
drop function ujira.fee_sponsor_shared_add(uuid, date, bigint);
drop policy caps on ujira.projects;
drop policy caps on ujira.principal_members;
revoke execute on function
  ujira.current_principal_id(),
  ujira.project_scope_all(),
  ujira.current_project_id()
  from ujira_fn_caps;
revoke select on ujira.principal_members, ujira.projects from ujira_fn_caps;
alter table ujira.fee_sponsorships drop constraint fee_sponsorships_member;
alter table ujira.fee_sponsorships drop column member_id;
drop table ujira.fee_sponsor_global_days;
drop table ujira.fee_sponsor_member_days;
revoke usage on schema ujira from ujira_fn_caps;

-- The role and the owner's membership of it stay: roles are shared by every
-- database on the server, and another one may still hand functions to it.
reset role;
