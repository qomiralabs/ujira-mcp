-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The take rate: each project's fee terms, and the fee leg each payout is
-- charged under them.
--
-- - Fee terms are per project and settlement token: a rate in basis points, a
--   minimum and an optional maximum per payout in the token's minor units, and
--   when they start. They are append only and numbered: changing them writes
--   the next version, stamped here, so a payout always names the exact terms
--   it was charged under and no change ever reaches a payout already written.
--   Terms cannot start before they were written.
-- - A payout's fee leg is the fee as the mandate pays it: one per payout, on
--   top of the total, to the factory's fee address, last in the same execute
--   as the payout's legs. It is not one of payout_legs, which pay the
--   recipient and add up to the total. It records the terms, the rate, which
--   rule decided the amount and the mandate's cap it was held to, and this
--   database works the fee out again from those and the payout's total and
--   refuses a leg that disagrees, so the code and the database cannot drift
--   apart on a unit.
-- - The payout's own fee_amount equals its fee leg, checked at commit, and a
--   payout with a fee always has one. Payouts written before this have a fee
--   of zero and no leg, which the check allows.
-- - Testnet takes no fee, as payouts already say, so terms there are zero.
--
-- Rounding is down throughout, using the mandate contract's own overflow free
-- form of floor(total * bps / 10000).
--
-- No new role is made, so this runs as the migrator.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.fee_terms (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  -- Stamped by fee_terms_stamp: one above the last for this project and token.
  version integer not null
    constraint fee_terms_version_positive check (version >= 1),
  network text not null
    constraint fee_terms_network_format check (network ~ '^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$'),
  chain text not null,
  asset text not null,
  scale ujira.scale not null,
  -- The contract never takes more than 100 basis points from any mandate.
  rate_bps smallint not null
    constraint fee_terms_rate_range check (rate_bps between 0 and 100),
  minimum_amount ujira.amount not null default 0
    constraint fee_terms_minimum_not_negative check (minimum_amount >= 0),
  maximum_amount ujira.amount
    constraint fee_terms_maximum_not_below_minimum
      check (maximum_amount is null or maximum_amount >= minimum_amount),
  valid_from timestamptz not null default now(),
  -- The agreement these terms come from, as a reference; never personal data.
  reference text
    constraint fee_terms_reference_format check (reference ~ '^[A-Za-z0-9._:/#-]{1,128}$'),
  created_at timestamptz not null default now(),
  constraint fee_terms_network_on_chain check (split_part(network, ':', 1) = chain),
  constraint fee_terms_not_backdated check (valid_from >= created_at),
  constraint fee_terms_testnet_fee_free
    check (network <> 'stellar:testnet' or (rate_bps = 0 and minimum_amount = 0)),
  constraint fee_terms_version unique (principal_id, project_id, network, asset, version),
  constraint fee_terms_tenant_key unique (principal_id, project_id, id),
  -- What a fee leg's foreign key needs, so a leg is in its terms' token.
  constraint fee_terms_leg_key unique (principal_id, project_id, id, network, chain, asset, scale),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id),
  foreign key (asset, chain, scale) references ujira.settlement_tokens (asset, chain, token_scale)
);

-- The terms in force are the newest version that has started.
create index fee_terms_current
  on ujira.fee_terms (principal_id, project_id, network, asset, version desc);

create table ujira.payout_fee_legs (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  payout_id uuid not null,
  recipient_id uuid not null,
  network text not null,
  chain text not null,
  asset text not null,
  scale ujira.scale not null,
  fee_terms_id uuid not null,
  amount ujira.amount not null
    constraint payout_fee_legs_amount_not_negative check (amount >= 0),
  -- Copied from the terms by payout_fee_leg_check, so it is what they said.
  rate_bps smallint not null
    constraint payout_fee_legs_rate_range check (rate_bps between 0 and 100),
  bound text not null
    constraint payout_fee_legs_bound check (bound in ('rate', 'minimum', 'maximum', 'mandate_cap')),
  -- The mandate's max_fee_bps the fee was held to; null when the chain did
  -- not answer when the payout was written, and the contract checks it then.
  mandate_max_fee_bps smallint
    constraint payout_fee_legs_cap_range check (mandate_max_fee_bps between 0 and 100),
  created_at timestamptz not null default now(),
  constraint payout_fee_legs_cap_when_bound
    check (bound <> 'mandate_cap' or mandate_max_fee_bps is not null),
  constraint payout_fee_legs_testnet_fee_free check (network <> 'stellar:testnet' or amount = 0),
  constraint payout_fee_legs_payout_key unique (payout_id),
  constraint payout_fee_legs_tenant_key unique (principal_id, project_id, id),
  constraint payout_fee_legs_payout
    foreign key (principal_id, project_id, payout_id, recipient_id, network, chain, asset, scale)
    references ujira.payouts (principal_id, project_id, id, recipient_id, network, chain, asset, scale),
  constraint payout_fee_legs_terms
    foreign key (principal_id, project_id, fee_terms_id, network, chain, asset, scale)
    references ujira.fee_terms (principal_id, project_id, id, network, chain, asset, scale)
);

create index payout_fee_legs_by_terms on ujira.payout_fee_legs (principal_id, project_id, fee_terms_id);

-- Numbers each new version of a project's terms for one token. Two writers
-- racing get the same number, and the unique key refuses the second.
create function ujira.fee_terms_stamp() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  new.version := coalesce((
    select max(t.version)
      from ujira.fee_terms as t
     where t.principal_id = new.principal_id
       and t.project_id = new.project_id
       and t.network = new.network
       and t.asset = new.asset
  ), 0) + 1;
  return new;
end
$fn$;

-- Works the fee out again from the terms, the payout's total and the cap the
-- leg names, in the order the code applies them, and refuses a leg that
-- disagrees on the amount or on the rule that decided it. Each rate is
-- applied as the contract's fee cap, floor(total * bps / 10000), in the
-- contract's own form, which never forms the product.
create function ujira.payout_fee_leg_check() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  terms record;
  total numeric;
  fee numeric;
  cap numeric;
  decided text := 'rate';
begin
  select t.rate_bps, t.minimum_amount, t.maximum_amount
    into terms
    from ujira.fee_terms as t
   where t.principal_id = new.principal_id
     and t.project_id = new.project_id
     and t.id = new.fee_terms_id;
  select p.amount into total
    from ujira.payouts as p
   where p.principal_id = new.principal_id
     and p.project_id = new.project_id
     and p.id = new.payout_id;
  -- Terms or a payout this project cannot see are refused as the foreign
  -- keys would refuse them, before anything is worked out from them.
  if terms is null or total is null then
    raise exception using
      errcode = '23503',
      message = 'a fee leg names terms or a payout this project does not have';
  end if;
  new.rate_bps := terms.rate_bps;
  fee := div(total, 10000) * terms.rate_bps + div(mod(total, 10000) * terms.rate_bps, 10000);
  if fee < terms.minimum_amount then
    fee := terms.minimum_amount;
    decided := 'minimum';
  end if;
  if terms.maximum_amount is not null and fee > terms.maximum_amount then
    fee := terms.maximum_amount;
    decided := 'maximum';
  end if;
  if new.mandate_max_fee_bps is not null then
    cap := div(total, 10000) * new.mandate_max_fee_bps
      + div(mod(total, 10000) * new.mandate_max_fee_bps, 10000);
    if fee > cap then
      fee := cap;
      decided := 'mandate_cap';
    end if;
  end if;
  if new.amount is distinct from fee or new.bound is distinct from decided then
    raise exception using
      errcode = 'UJ005',
      message = format(
        'the fee leg says %s by %s; its terms and the payout total give %s by %s',
        new.amount, new.bound, fee, decided
      );
  end if;
  return new;
end
$fn$;

-- The argument names the column that holds the payout id on the firing table.
-- Runs at commit, so it sees the payout and its fee leg together.
create function ujira.payout_fee_leg_matches() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  target uuid := (to_jsonb(new) ->> tg_argv[0])::uuid;
  fee numeric;
  leg_amount numeric;
begin
  select p.fee_amount into fee
    from ujira.payouts as p
   where p.principal_id = new.principal_id
     and p.project_id = new.project_id
     and p.id = target;
  select l.amount into leg_amount
    from ujira.payout_fee_legs as l
   where l.principal_id = new.principal_id
     and l.project_id = new.project_id
     and l.payout_id = target;
  if fee is distinct from coalesce(leg_amount, 0) then
    raise exception using
      errcode = 'UJ005',
      message = format('a payout charges a fee of %s; its fee leg says %s', fee, leg_amount);
  end if;
  return null;
end
$fn$;

create trigger fee_terms_stamp before insert on ujira.fee_terms
  for each row execute function ujira.fee_terms_stamp();
create trigger fee_terms_append_only before update or delete on ujira.fee_terms
  for each row execute function ujira.forbid_mutation();
create trigger fee_terms_no_truncate before truncate on ujira.fee_terms
  for each statement execute function ujira.forbid_mutation();

create trigger payout_fee_legs_check before insert on ujira.payout_fee_legs
  for each row execute function ujira.payout_fee_leg_check();
create trigger payout_fee_legs_append_only before update or delete on ujira.payout_fee_legs
  for each row execute function ujira.forbid_mutation();
create trigger payout_fee_legs_no_truncate before truncate on ujira.payout_fee_legs
  for each statement execute function ujira.forbid_mutation();
create constraint trigger payout_fee_legs_match after insert on ujira.payout_fee_legs
  deferrable initially deferred
  for each row execute function ujira.payout_fee_leg_matches('payout_id');
create constraint trigger payouts_fee_leg_match after insert or update of fee_amount
  on ujira.payouts
  deferrable initially deferred
  for each row execute function ujira.payout_fee_leg_matches('id');

select ujira.apply_tenant_policies('ujira.fee_terms');
select ujira.apply_tenant_policies('ujira.payout_fee_legs');

-- Everyone who reads payouts reads the terms and fee legs. Terms are written
-- by the operator's command alone, under the project's tenant; no API route
-- writes them. A fee leg is written with its payout. Insert grants name their
-- columns, so the version, the rate on a leg and the times are always the
-- database's own.
grant select on ujira.fee_terms, ujira.payout_fee_legs to ujira_app, ujira_worker, ujira_reader;
grant insert (
  principal_id, project_id, network, chain, asset, scale, rate_bps, minimum_amount, maximum_amount,
  valid_from, reference
) on ujira.fee_terms to ujira_app;
grant insert (
  principal_id, project_id, payout_id, recipient_id, network, chain, asset, scale, fee_terms_id,
  amount, bound, mandate_max_fee_bps
) on ujira.payout_fee_legs to ujira_app;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop trigger payouts_fee_leg_match on ujira.payouts;
drop table ujira.payout_fee_legs;
drop table ujira.fee_terms;
drop function ujira.payout_fee_leg_matches();
drop function ujira.payout_fee_leg_check();
drop function ujira.fee_terms_stamp();

reset role;
