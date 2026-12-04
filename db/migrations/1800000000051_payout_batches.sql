-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Many payouts on one mandate asked for in one request, under one key.
--
-- A batch is a record of the request: its key, what it asked for and how
-- much in total. Each item is still a payout of its own, with its own task
-- and its own key, written by the same code and under the same constraints as
-- a payout asked for alone. The item table ties each payout to its place in
-- the batch.
--
-- Retries cannot pay twice. The batch is unique on its key, so a retry finds
-- the batch it made; each payout's key is derived from the batch and the item
-- index, and the payouts keep their own unique keys on the key, the task and
-- the on chain id. The batch and all of its payouts are one transaction, and
-- at commit the database checks the batch holds exactly the items it says, on
-- its own mandate, adding up to its total, so a batch is never seen half
-- written, whatever code wrote it.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.payout_batches (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  -- The key the request came with, in the same form the HTTP layer accepts.
  idempotency_key text not null
    constraint payout_batches_idempotency_key_format
      check (idempotency_key ~ '^[A-Za-z0-9_.:-]{1,255}$'),
  -- What the first request asked for, so a retry is told apart from the same
  -- key reused for another batch.
  request_hash ujira.hash32 not null,
  mandate_id uuid not null,
  network text not null,
  chain text not null,
  asset text not null,
  scale ujira.scale not null,
  item_count bigint not null
    constraint payout_batches_item_count check (item_count between 1 and 100),
  -- Every item's amount added up, blocked items included.
  total_amount ujira.amount not null
    constraint payout_batches_total_positive check (total_amount > 0),
  created_at timestamptz not null default now(),
  constraint payout_batches_idempotency unique (principal_id, project_id, idempotency_key),
  constraint payout_batches_tenant_key unique (principal_id, project_id, id),
  constraint payout_batches_mandate
    foreign key (principal_id, project_id, mandate_id, network, chain, asset, scale)
    references ujira.mandates (principal_id, project_id, id, network, chain, asset, scale)
);

create index payout_batches_by_created
  on ujira.payout_batches (principal_id, project_id, created_at desc, id desc);

create table ujira.payout_batch_items (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  item_index bigint not null
    constraint payout_batch_items_index_range check (item_index between 0 and 99),
  payout_id uuid not null,
  created_at timestamptz not null default now(),
  constraint payout_batch_items_index unique (principal_id, project_id, batch_id, item_index),
  -- A payout belongs to one batch at most.
  constraint payout_batch_items_payout unique (payout_id),
  constraint payout_batch_items_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, batch_id)
    references ujira.payout_batches (principal_id, project_id, id),
  foreign key (principal_id, project_id, payout_id)
    references ujira.payouts (principal_id, project_id, id)
);

-- The argument names the column that holds the batch id on the firing table.
-- Runs at commit, so it sees the batch and every item written with it.
create function ujira.payout_batch_complete() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  target uuid := (to_jsonb(new) ->> tg_argv[0])::uuid;
  expected bigint;
  total numeric;
  mandate uuid;
  items bigint;
  paid numeric;
  strays bigint;
  places bigint;
begin
  select b.item_count, b.total_amount, b.mandate_id into expected, total, mandate
    from ujira.payout_batches as b
   where b.principal_id = new.principal_id
     and b.project_id = new.project_id
     and b.id = target;
  select count(*),
         coalesce(sum(p.amount), 0),
         count(*) filter (where p.mandate_id is distinct from mandate),
         count(distinct i.item_index) filter (where i.item_index < expected)
    into items, paid, strays, places
    from ujira.payout_batch_items as i
    left join ujira.payouts as p
      on p.principal_id = i.principal_id
     and p.project_id = i.project_id
     and p.id = i.payout_id
   where i.principal_id = new.principal_id
     and i.project_id = new.project_id
     and i.batch_id = target;
  if items <> expected or places <> expected or strays <> 0 or paid is distinct from total then
    raise exception using
      errcode = 'UJ015',
      message = format(
        'a batch of %s payouts totalling %s holds %s items in %s places paying %s, %s on another mandate',
        expected, total, items, places, paid, strays
      );
  end if;
  return null;
end
$fn$;

create constraint trigger payout_batches_complete after insert on ujira.payout_batches
  deferrable initially deferred
  for each row execute function ujira.payout_batch_complete('id');
create trigger payout_batches_append_only before update or delete on ujira.payout_batches
  for each row execute function ujira.forbid_mutation();
create trigger payout_batches_no_truncate before truncate on ujira.payout_batches
  for each statement execute function ujira.forbid_mutation();

create constraint trigger payout_batch_items_complete after insert on ujira.payout_batch_items
  deferrable initially deferred
  for each row execute function ujira.payout_batch_complete('batch_id');
create trigger payout_batch_items_append_only before update or delete on ujira.payout_batch_items
  for each row execute function ujira.forbid_mutation();
create trigger payout_batch_items_no_truncate before truncate on ujira.payout_batch_items
  for each statement execute function ujira.forbid_mutation();

select ujira.apply_tenant_policies('ujira.payout_batches');
select ujira.apply_tenant_policies('ujira.payout_batch_items');

-- Insert grants name their columns, so the ids and times are the database's
-- own. Nothing updates a batch or an item once written.
grant select on ujira.payout_batches, ujira.payout_batch_items to ujira_app, ujira_reader;

grant insert (
  principal_id, project_id, idempotency_key, request_hash, mandate_id, network, chain, asset,
  scale, item_count, total_amount
) on ujira.payout_batches to ujira_app;

grant insert (principal_id, project_id, batch_id, item_index, payout_id)
  on ujira.payout_batch_items to ujira_app;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop table ujira.payout_batch_items;
drop table ujira.payout_batches;
drop function ujira.payout_batch_complete();

reset role;
