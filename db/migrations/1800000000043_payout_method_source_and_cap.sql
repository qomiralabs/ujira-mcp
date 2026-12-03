-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Who put a payout method on file, a cap on how many one recipient may have,
-- and a rule that a payout leg only ever goes to a destination someone with
-- the right to name it vouched for.
--
-- An embed token is handed to whoever onboards the recipient, so anyone who
-- holds one can save a wallet. Such a wallet is the recipient's word only
-- until it is proven with a signature from that wallet. A wallet the owner
-- entered through the API is the owner's own word, as good as the allowlist
-- they sign for it. So a leg may name a method only when it was proven or the
-- owner added it, and the database refuses any other with UJ014, whatever the
-- code above it chose.
--
-- Rows from before carry no record of who added them. The owner's API adds a
-- wallet in the same transaction that creates its recipient, and now() is the
-- transaction's start, so a method whose created_at equals its recipient's
-- was the owner's. Every other one was saved later through the widget and is
-- marked as the recipient's: it stays payable if it was proven, and otherwise
-- waits for its proof, as the widget already asked. Nothing on the mandate
-- changes, since the widget only prepares an allowlist after a proof.
--
-- A token could also save wallets without end. Five per recipient leaves room
-- to correct a mistake or two and bounds what a leaked token can write. The
-- count is taken under a transaction lock on the recipient, so two saves at
-- once are counted one after the other. Recipients already past five keep
-- every method they have and can add no more.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

-- New rows default to the recipient's word, so code that does not say is
-- never taken for the owner.
alter table ujira.payout_methods
  add column added_by text not null default 'recipient'
    constraint payout_methods_added_by check (added_by in ('owner', 'recipient'));

update ujira.payout_methods as pm
   set added_by = 'owner'
  from ujira.recipients as r
 where r.principal_id = pm.principal_id
   and r.project_id = pm.project_id
   and r.id = pm.recipient_id
   and pm.created_at = r.created_at;

create function ujira.cap_payout_methods() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ujira.payout_methods|' || new.recipient_id::text, 0)
  );
  if (
    select count(*)
      from ujira.payout_methods as pm
     where pm.principal_id = new.principal_id
       and pm.project_id = new.project_id
       and pm.recipient_id = new.recipient_id
  ) >= 5 then
    raise exception using
      errcode = 'UJ013',
      message = 'a recipient has at most 5 payout methods';
  end if;
  return new;
end
$fn$;

create trigger payout_methods_cap before insert on ujira.payout_methods
  for each row execute function ujira.cap_payout_methods();

-- A method of another tenant, or none at all, is left to the foreign key, so
-- those keep their own error.
create function ujira.payout_leg_trusted_destination() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if exists (
    select 1
      from ujira.payout_methods as pm
     where pm.principal_id = new.principal_id
       and pm.project_id = new.project_id
       and pm.id = new.payout_method_id
       and pm.verified_at is null
       and pm.added_by <> 'owner'
  ) then
    raise exception using
      errcode = 'UJ014',
      message = 'a payout leg goes only to a method that was proven or that the owner added';
  end if;
  return new;
end
$fn$;

create trigger payout_legs_trusted_destination before insert on ujira.payout_legs
  for each row execute function ujira.payout_leg_trusted_destination();

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop trigger payout_legs_trusted_destination on ujira.payout_legs;
drop function ujira.payout_leg_trusted_destination();
drop trigger payout_methods_cap on ujira.payout_methods;
drop function ujira.cap_payout_methods();
alter table ujira.payout_methods drop column added_by;

reset role;
