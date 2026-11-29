-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- A home in Postgres for what the old console keeps in JSON files: the
-- mandates it created, the names their owners gave recipients, the receipt
-- log the engine writes, and the faucet's last top up per wallet. UJIRA_STORE
-- picks the files or these tables, so the live demo can move over without
-- changing what it does.
--
-- The console runs without sign in, so a console mandate needs a tenant made
-- for it: each wallet that created one gets a principal with a "Main" project
-- and that wallet as owner, and finds its mandates there once it signs in.
-- The public demo mandate's receipts go to a principal of their own.
-- console_tenants records which principal a wallet got, so asking twice, from
-- two processes or two imports, never makes a second one.
--
-- The mandate rows themselves are ujira.mandates rows, named by
-- console_mandates. The recipient names live on that row as one small list,
-- as the console reads and writes them, rather than as ujira.recipients rows:
-- the console forgets a name when it moves to another wallet, and a recipient
-- row is never deleted.
--
-- Finding a console tenant crosses tenants, so it is three security definer
-- functions owned by ujira_fn_console, which can read only what they name.
-- Everything else runs inside the tenant's own transaction, under the usual
-- policies.
--
-- Faucet claims belong to no tenant: anyone's wallet can ask for test USDC.
-- They live in the demo schema, outside ujira, which goes when the demo does.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Shared by the server, so created only if missing and never dropped below.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_fn_console') then
    create role ujira_fn_console nologin noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_fn_console' and rolbypassrls
  ) then
    alter role ujira_fn_console nobypassrls;
  end if;
end
$roles$;

grant ujira_fn_console to ujira_owner;

-- Creating a schema needs CREATE on the database, which the owner role does
-- not hold, so it is created for the owner rather than by it.
create schema demo authorization ujira_owner;

set local role ujira_owner;

-- Keyed by what the tenant stands for, so one wallet maps to one principal.
create table ujira.console_tenants (
  principal_id uuid not null,
  project_id uuid not null,
  tenant_key text primary key
    constraint console_tenants_key_format check (
      tenant_key ~ '^(wallet:[A-Za-z0-9]{1,128}|public_demo)$'
    ),
  created_at timestamptz not null default now(),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id)
);

-- registry: a mandate the old console created, listed for its owner.
-- public_demo: the public demo's mandate, which only holds receipts.
create table ujira.console_mandates (
  principal_id uuid not null,
  project_id uuid not null,
  mandate_id uuid primary key,
  kind text not null
    constraint console_mandates_kind check (kind in ('registry', 'public_demo')),
  -- The order the registry lists its mandates in, oldest first, which the
  -- keep alive pass walks round robin.
  seq bigint generated always as identity,
  -- The console's names for the mandate's recipients, in its own order: label,
  -- address and recipient ref per entry, checked by the code that reads them.
  recipients jsonb not null default '[]'
    constraint console_mandates_recipients_list check (
      jsonb_typeof(recipients) = 'array' and jsonb_array_length(recipients) <= 50
    ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint console_mandates_tenant_key unique (principal_id, project_id, mandate_id),
  foreign key (principal_id, project_id, mandate_id)
    references ujira.mandates (principal_id, project_id, id)
);

-- One receipt per task on a mandate, replaced as the payout moves on, exactly
-- as the file log keeps them. Times are the engine's, not the database's: the
-- log is read newest first by them.
create table ujira.receipt_log (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  mandate_id uuid not null,
  task_id text not null
    constraint receipt_log_task_id_length check (char_length(task_id) between 1 and 256),
  -- Breaks ties between receipts updated in the same instant: the one first
  -- written later comes first, as in the file.
  seq bigint generated always as identity,
  principal_wallet text not null
    constraint receipt_log_principal_length check (char_length(principal_wallet) <= 256),
  agent text not null
    constraint receipt_log_agent_length check (char_length(agent) <= 256),
  network text not null
    constraint receipt_log_network_length check (char_length(network) <= 64),
  recipient text not null
    constraint receipt_log_recipient_length check (char_length(recipient) <= 256),
  destination text not null
    constraint receipt_log_destination_length check (char_length(destination) <= 256),
  amount ujira.amount not null
    constraint receipt_log_amount_not_negative check (amount >= 0),
  asset text not null
    constraint receipt_log_asset_length check (char_length(asset) between 1 and 64),
  rail text not null
    constraint receipt_log_rail_length check (char_length(rail) between 1 and 64),
  outcome text not null
    constraint receipt_log_outcome check (
      outcome in ('paid', 'blocked', 'approval_required', 'approved_then_paid', 'settling')
    ),
  reason text
    constraint receipt_log_reason_length check (char_length(reason) <= 4096),
  blocked_by text
    constraint receipt_log_blocked_by check (blocked_by in ('quote', 'contract')),
  contract_error bigint,
  payout_id ujira.hash32,
  tx_hash ujira.hash32,
  request_tx_hash ujira.hash32,
  sdp_disbursement_id text
    constraint receipt_log_sdp_disbursement_length check (char_length(sdp_disbursement_id) <= 256),
  sdp_payment_id text
    constraint receipt_log_sdp_payment_length check (char_length(sdp_payment_id) <= 256),
  sdp_tx_hash ujira.hash32,
  settles_as text
    constraint receipt_log_settles_as check (settles_as in ('paid', 'approved_then_paid')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint receipt_log_task unique (principal_id, project_id, mandate_id, task_id),
  constraint receipt_log_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, mandate_id)
    references ujira.console_mandates (principal_id, project_id, mandate_id)
);

create index receipt_log_newest_first
  on ujira.receipt_log (principal_id, project_id, mandate_id, updated_at desc, seq desc);

create trigger console_mandates_touch before update on ujira.console_mandates
  for each row execute function ujira.touch();

select ujira.apply_tenant_policies('ujira.console_tenants');
select ujira.apply_tenant_policies('ujira.console_mandates');
select ujira.apply_tenant_policies('ujira.receipt_log');

-- The app reads and writes console rows only inside the tenant's transaction.
-- It never reads console_tenants: that is the definer functions' alone.
grant select on ujira.console_mandates to ujira_app;
grant insert (principal_id, project_id, mandate_id, kind, recipients)
  on ujira.console_mandates to ujira_app;
grant update (recipients) on ujira.console_mandates to ujira_app;

grant select on ujira.receipt_log to ujira_app;
grant insert (
  principal_id, project_id, mandate_id, task_id, principal_wallet, agent, network, recipient,
  destination, amount, asset, rail, outcome, reason, blocked_by, contract_error, payout_id,
  tx_hash, request_tx_hash, sdp_disbursement_id, sdp_payment_id, sdp_tx_hash, settles_as,
  created_at, updated_at
) on ujira.receipt_log to ujira_app;
grant update (
  principal_wallet, agent, network, recipient, destination, amount, asset, rail, outcome, reason,
  blocked_by, contract_error, payout_id, tx_hash, request_tx_hash, sdp_disbursement_id,
  sdp_payment_id, sdp_tx_hash, settles_as, created_at, updated_at
) on ujira.receipt_log to ujira_app;

-- What the three functions read and write, and nothing more.
grant usage on schema ujira to ujira_fn_console;
grant select, insert on ujira.console_tenants to ujira_fn_console;
grant select on ujira.console_mandates, ujira.mandates to ujira_fn_console;
grant execute on function ujira.create_principal(text, text, text, text) to ujira_fn_console;
create policy console_tenants on ujira.console_tenants for select to ujira_fn_console using (true);
create policy console_tenants_create on ujira.console_tenants for insert to ujira_fn_console
  with check (true);
create policy console_registry on ujira.console_mandates for select to ujira_fn_console
  using (true);
create policy console_registry on ujira.mandates for select to ujira_fn_console using (true);

-- The tenant a wallet's console mandates live under, or the public demo's,
-- made on first use. A wallet's tenant is always owned by that wallet.
create function ujira.console_tenant(p_key text, p_owner_wallet text, p_principal_name text)
  returns table (principal_id uuid, project_id uuid)
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  found_principal uuid;
  found_project uuid;
begin
  if p_key is null or p_owner_wallet is null
     or (p_key <> 'public_demo' and p_key is distinct from 'wallet:' || p_owner_wallet) then
    raise exception using
      errcode = '22023',
      message = 'a console tenant is the public demo, or a wallet owned by that wallet';
  end if;
  -- Two first uses of one key wait for each other, so neither makes a second
  -- principal for it.
  perform pg_advisory_xact_lock(hashtextextended('ujira.console_tenant|' || p_key, 0));
  select t.principal_id, t.project_id into found_principal, found_project
    from ujira.console_tenants as t
   where t.tenant_key = p_key;
  if not found then
    select c.principal_id, c.project_id into strict found_principal, found_project
      from ujira.create_principal(p_principal_name, 'Main', p_owner_wallet) as c;
    insert into ujira.console_tenants (principal_id, project_id, tenant_key)
      values (found_principal, found_project, p_key);
  end if;
  return query select found_principal, found_project;
end
$fn$;

-- The tenant of a console or public demo mandate, by its contract, or no row.
create function ujira.console_mandate_tenant(p_network text, p_contract text)
  returns table (principal_id uuid, project_id uuid, mandate_id uuid)
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select c.principal_id, c.project_id, c.mandate_id
    from ujira.console_mandates as c
    join ujira.mandates as m
      on m.principal_id = c.principal_id and m.project_id = c.project_id and m.id = c.mandate_id
   where m.network = p_network
     and m.contract_address = p_contract
$fn$;

-- Every console mandate on the network, oldest first, for the console to hold
-- in memory as it holds the file. The old console answers anyone who names a
-- mandate or a wallet, so nothing here is more than it already shows.
create function ujira.console_registry(p_network text)
  returns table (
    principal_id uuid,
    project_id uuid,
    mandate_id uuid,
    contract_address text,
    principal_wallet text,
    created_at timestamptz,
    created_tx_hash bytea,
    recipients jsonb
  )
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select c.principal_id, c.project_id, c.mandate_id, m.contract_address, m.principal_wallet,
         m.created_at, m.created_tx_hash::bytea, c.recipients
    from ujira.console_mandates as c
    join ujira.mandates as m
      on m.principal_id = c.principal_id and m.project_id = c.project_id and m.id = c.mandate_id
   where c.kind = 'registry'
     and m.network = p_network
   order by c.seq
$fn$;

revoke all on function ujira.console_tenant(text, text, text) from public;
revoke all on function ujira.console_mandate_tenant(text, text) from public;
revoke all on function ujira.console_registry(text) from public;
grant execute on function ujira.console_tenant(text, text, text) to ujira_app;
grant execute on function ujira.console_mandate_tenant(text, text) to ujira_app;
grant execute on function ujira.console_registry(text) to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_console;
alter function ujira.console_tenant(text, text, text) owner to ujira_fn_console;
alter function ujira.console_mandate_tenant(text, text) owner to ujira_fn_console;
alter function ujira.console_registry(text) owner to ujira_fn_console;
revoke create on schema ujira from ujira_fn_console;

revoke all on schema demo from public;
grant usage on schema demo to ujira_app;

-- The latest top up per wallet, which is all the faucet's cooldown needs.
create table demo.faucet_claims (
  address text primary key
    constraint faucet_claims_address_format check (address ~ '^[A-Za-z0-9]{1,128}$'),
  tx_hash ujira.hash32 not null,
  claimed_at timestamptz not null
);

create index faucet_claims_oldest_first on demo.faucet_claims (claimed_at, address);

-- Delete, because past its cap the faucet forgets the oldest claims, whose
-- cooldown is long over.
grant select, insert, update, delete on demo.faucet_claims to ujira_app;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop table demo.faucet_claims;
revoke usage on schema demo from ujira_app;

drop function ujira.console_registry(text);
drop function ujira.console_mandate_tenant(text, text);
drop function ujira.console_tenant(text, text, text);
drop policy console_registry on ujira.mandates;
revoke execute on function ujira.create_principal(text, text, text, text) from ujira_fn_console;
revoke select on ujira.mandates from ujira_fn_console;
revoke usage on schema ujira from ujira_fn_console;
drop table ujira.receipt_log;
drop table ujira.console_mandates;
drop table ujira.console_tenants;

reset role;

drop schema demo;
-- The role stays: roles are shared by every database on the server.
revoke ujira_fn_console from ujira_owner;
