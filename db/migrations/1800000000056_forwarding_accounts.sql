-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Forwarding accounts, and the deposits that arrive in them.
--
-- An exchange can withdraw only to a plain account address, never to a
-- contract, so a project may have one forwarding account per network: an
-- account whose only signer is the owner of the mandate it forwards into.
-- UJIRA opens it and pays its reserves, and holds no key that can move what
-- is in it. That is a fact about the chain, checked there when the account
-- is opened; these rows only record what was found.
--
-- - An account is pending until the worker opens it. The worker writes the
--   new address and the hash of the opening transaction before it sends
--   anything, so a crash mid send is looked up, not repeated. An opening that
--   never landed goes back to pending, and the next one uses a new key.
-- - Every payment into the account is one deposit row, unique on the chain's
--   own payment id across every tenant, so reading the same payments twice
--   records each once. A deposit in any asset but the one mandates hold, or
--   below the forwarding minimum, is held: it stays in the account, which
--   the owner controls, and nothing here ever sends it anywhere.
-- - A deposit is forwarded at most once. It moves to submitted with the hash
--   of its forward before that forward is sent, a forward hash names one
--   deposit, and only a forward shown not to have landed takes it back to
--   ready. Forwarded, failed and held are final.
-- - The worker's sweep finds accounts with work through one definer
--   function owned by the reconcile role, which may read the tenant ids, the
--   status and when each account was last looked at, on accounts that still
--   have work. No new role is made, so this runs as the migrator.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

insert into ujira.status_transitions (machine, from_status, to_status) values
  ('forwarding_account', 'pending', 'opening'),
  ('forwarding_account', 'pending', 'failed'),
  ('forwarding_account', 'opening', 'pending'),
  ('forwarding_account', 'opening', 'active'),
  ('forwarding_account', 'opening', 'failed'),
  ('forwarding_deposit', 'ready', 'submitted'),
  ('forwarding_deposit', 'submitted', 'forwarded'),
  ('forwarding_deposit', 'submitted', 'failed'),
  ('forwarding_deposit', 'submitted', 'ready');

create table ujira.forwarding_accounts (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  network text not null
    constraint forwarding_accounts_network_format
      check (network ~ '^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$'),
  chain text not null,
  -- The mandate every deposit is forwarded into, and the wallet that owns it,
  -- which becomes the account's only signer.
  mandate_id uuid not null,
  owner_wallet text not null
    constraint forwarding_accounts_owner_format check (owner_wallet ~ '^[A-Z0-9]{1,69}$'),
  address text
    constraint forwarding_accounts_address_format check (address ~ '^[A-Z0-9]{1,69}$'),
  status text not null default 'pending'
    constraint forwarding_accounts_status
      check (status in ('pending', 'opening', 'active', 'failed')),
  open_tx_hash ujira.hash32,
  open_attempts bigint not null default 0
    constraint forwarding_accounts_open_attempts check (open_attempts between 0 and 1000),
  -- What the read back found wrong, comma separated, for a person to look at.
  faults text
    constraint forwarding_accounts_faults_format check (faults ~ '^[a-z_]{1,32}(,[a-z_]{1,32}){0,9}$'),
  -- Where the next read of the account's payments starts.
  payments_cursor text
    constraint forwarding_accounts_cursor_format check (payments_cursor ~ '^[0-9-]{1,64}$'),
  activated_at timestamptz,
  -- When the sweep last looked, so every account gets its turn.
  checked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint forwarding_accounts_network_on_chain check (split_part(network, ':', 1) = chain),
  -- An address comes with the transaction that opens it; pending has neither,
  -- opening and active have both, and a failed account keeps what it had.
  constraint forwarding_accounts_opened_together check (
    (address is null) = (open_tx_hash is null)
    and (status <> 'pending' or address is null)
    and (status not in ('opening', 'active') or address is not null)
  ),
  constraint forwarding_accounts_active_when check ((status = 'active') = (activated_at is not null)),
  constraint forwarding_accounts_one_per_project unique (principal_id, project_id, network),
  -- Global: an address is one account, so its payments are one tenant's.
  constraint forwarding_accounts_address_key unique (network, address),
  constraint forwarding_accounts_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id),
  foreign key (principal_id, project_id, mandate_id)
    references ujira.mandates (principal_id, project_id, id)
);

create table ujira.forwarding_deposits (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  network text not null
    constraint forwarding_deposits_network_format
      check (network ~ '^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$'),
  chain text not null,
  -- The chain's id for the payment; a contract transfer adds its index.
  payment_id text not null
    constraint forwarding_deposits_payment_id_format
      check (payment_id ~ '^[0-9]{1,20}(-[0-9]{1,4})?$'),
  tx_hash ujira.hash32 not null,
  sender text not null
    constraint forwarding_deposits_sender_format check (sender ~ '^[A-Z0-9]{1,69}$'),
  -- native, or CODE:ISSUER.
  asset text not null
    constraint forwarding_deposits_asset_format
      check (asset ~ '^(native|[A-Za-z0-9]{1,12}:[A-Z0-9]{1,69})$'),
  amount ujira.amount not null
    constraint forwarding_deposits_amount_positive check (amount > 0),
  scale ujira.scale not null,
  -- What the sender wrote on it, shown to the owner to match their exchange.
  memo_type text
    constraint forwarding_deposits_memo_type check (memo_type in ('text', 'id', 'hash', 'return')),
  memo text
    constraint forwarding_deposits_memo_format
      check (char_length(memo) <= 64 and memo !~ '[[:cntrl:]]'),
  status text not null
    constraint forwarding_deposits_status
      check (status in ('held', 'ready', 'submitted', 'forwarded', 'failed')),
  hold_reason text
    constraint forwarding_deposits_hold_reason check (hold_reason in ('wrong_asset', 'below_minimum')),
  -- The forward prepared for the owner to sign, base64, until it is sent.
  forward_envelope text
    constraint forwarding_deposits_envelope_format check (
      char_length(forward_envelope) between 4 and 32768
      and forward_envelope ~ '^[A-Za-z0-9+/]+={0,2}$'
    ),
  forward_expires_at timestamptz,
  forward_tx_hash ujira.hash32,
  submitted_at timestamptz,
  forwarded_at timestamptz,
  received_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint forwarding_deposits_network_on_chain check (split_part(network, ':', 1) = chain),
  constraint forwarding_deposits_memo_together check ((memo_type is null) = (memo is null)),
  constraint forwarding_deposits_held_has_reason check ((status = 'held') = (hold_reason is not null)),
  constraint forwarding_deposits_envelope_together
    check ((forward_envelope is null) = (forward_expires_at is null)),
  constraint forwarding_deposits_sent_has_hash check (
    (status in ('submitted', 'forwarded', 'failed')) = (forward_tx_hash is not null)
    and (forward_tx_hash is null) = (submitted_at is null)
  ),
  constraint forwarding_deposits_forwarded_when check ((status = 'forwarded') = (forwarded_at is not null)),
  -- Each payment is recorded once, whoever reads it and however often.
  constraint forwarding_deposits_payment_once unique (network, payment_id),
  -- A forward moves one deposit.
  constraint forwarding_deposits_forward_once unique (network, forward_tx_hash),
  constraint forwarding_deposits_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id),
  foreign key (principal_id, project_id, account_id)
    references ujira.forwarding_accounts (principal_id, project_id, id)
);

create index forwarding_deposits_by_created
  on ujira.forwarding_deposits (principal_id, project_id, created_at desc, id desc);
create index forwarding_deposits_submitted
  on ujira.forwarding_deposits (principal_id, project_id, account_id)
  where status = 'submitted';
create index forwarding_accounts_with_work
  on ujira.forwarding_accounts (checked_at, id)
  where status in ('pending', 'opening', 'active');

-- Once an account is active, what it is never changes: its address, owner,
-- mandate and network. A failed account is a record and is not changed.
create function ujira.forwarding_account_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.status = 'failed'
     or old.status = 'active'
        and row(new.address, new.owner_wallet, new.mandate_id, new.network, new.open_tx_hash)
            is distinct from row(old.address, old.owner_wallet, old.mandate_id, old.network, old.open_tx_hash)
     or row(new.principal_id, new.project_id, new.id, new.owner_wallet, new.mandate_id, new.network,
            new.chain, new.created_at)
        is distinct from
        row(old.principal_id, old.project_id, old.id, old.owner_wallet, old.mandate_id, old.network,
            old.chain, old.created_at) then
    raise exception using
      errcode = 'UJ002',
      message = 'a forwarding account keeps its owner, mandate and network, and its address once active';
  end if;
  if new.status = 'active' and old.status <> 'active' then
    new.activated_at := now();
  end if;
  return new;
end
$fn$;

-- A deposit is written ready or held. What the chain recorded never changes,
-- and held, forwarded and failed are final. Reaching submitted and forwarded
-- stamps their times; going back to ready forgets the forward that did not
-- land, so a new one can be prepared.
create function ujira.forwarding_deposit_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if tg_op = 'INSERT' then
    if new.status not in ('held', 'ready') then
      raise exception using
        errcode = 'UJ002',
        message = 'a deposit is recorded ready or held';
    end if;
    return new;
  end if;
  if old.status in ('held', 'forwarded', 'failed')
     or row(new.principal_id, new.project_id, new.id, new.account_id, new.network, new.chain,
            new.payment_id, new.tx_hash, new.sender, new.asset, new.amount, new.scale,
            new.memo_type, new.memo, new.hold_reason, new.received_at, new.created_at)
        is distinct from
        row(old.principal_id, old.project_id, old.id, old.account_id, old.network, old.chain,
            old.payment_id, old.tx_hash, old.sender, old.asset, old.amount, old.scale,
            old.memo_type, old.memo, old.hold_reason, old.received_at, old.created_at)
     or old.status = 'submitted' and new.status = 'submitted'
        and new.forward_tx_hash is distinct from old.forward_tx_hash then
    raise exception using
      errcode = 'UJ002',
      message = 'a deposit keeps what the chain recorded, and is forwarded at most once';
  end if;
  if new.status = 'submitted' and old.status <> 'submitted' then
    new.submitted_at := now();
    new.forward_envelope := null;
    new.forward_expires_at := null;
  elsif new.status = 'ready' and old.status = 'submitted' then
    new.forward_tx_hash := null;
    new.submitted_at := null;
  elsif new.status = 'forwarded' and old.status <> 'forwarded' then
    new.forwarded_at := now();
  end if;
  return new;
end
$fn$;

create trigger forwarding_accounts_guard before update on ujira.forwarding_accounts
  for each row execute function ujira.forwarding_account_guard();
create trigger forwarding_accounts_status before update on ujira.forwarding_accounts
  for each row execute function ujira.check_transition('forwarding_account');
create trigger forwarding_accounts_touch before update on ujira.forwarding_accounts
  for each row execute function ujira.touch();
create trigger forwarding_accounts_no_delete before delete on ujira.forwarding_accounts
  for each row execute function ujira.forbid_mutation();
create trigger forwarding_accounts_no_truncate before truncate on ujira.forwarding_accounts
  for each statement execute function ujira.forbid_mutation();

create trigger forwarding_deposits_guard before insert or update on ujira.forwarding_deposits
  for each row execute function ujira.forwarding_deposit_guard();
create trigger forwarding_deposits_status before update on ujira.forwarding_deposits
  for each row execute function ujira.check_transition('forwarding_deposit');
create trigger forwarding_deposits_touch before update on ujira.forwarding_deposits
  for each row execute function ujira.touch();
create trigger forwarding_deposits_no_delete before delete on ujira.forwarding_deposits
  for each row execute function ujira.forbid_mutation();
create trigger forwarding_deposits_no_truncate before truncate on ujira.forwarding_deposits
  for each statement execute function ujira.forbid_mutation();

select ujira.apply_tenant_policies('ujira.forwarding_accounts');
select ujira.apply_tenant_policies('ujira.forwarding_deposits');

-- The app asks for an account and prepares and submits forwards. The worker
-- opens accounts, records deposits and settles forwards. Insert grants name
-- their columns, so ids, times and the opening state are the database's own.
grant select on ujira.forwarding_accounts, ujira.forwarding_deposits
  to ujira_app, ujira_worker, ujira_reader;
grant insert (principal_id, project_id, network, chain, mandate_id, owner_wallet)
  on ujira.forwarding_accounts to ujira_app;
grant update (address, status, open_tx_hash, open_attempts, faults, payments_cursor, checked_at)
  on ujira.forwarding_accounts to ujira_worker;
grant insert (
  principal_id, project_id, account_id, network, chain, payment_id, tx_hash, sender, asset,
  amount, scale, memo_type, memo, status, hold_reason, received_at
) on ujira.forwarding_deposits to ujira_worker;
grant update (status, forward_envelope, forward_expires_at, forward_tx_hash)
  on ujira.forwarding_deposits to ujira_app, ujira_worker;

-- What the sweep needs to find an account with work, and nothing else.
create policy forwarding_sweep_read on ujira.forwarding_accounts
  for select to ujira_fn_reconcile using (status in ('pending', 'opening', 'active'));
grant select (principal_id, project_id, id, status, checked_at)
  on ujira.forwarding_accounts to ujira_fn_reconcile;

-- The accounts with work, the one looked at longest ago first. Tenant ids
-- and the account id only.
create function ujira.forwarding_targets(p_limit integer)
  returns table (principal_id uuid, project_id uuid, account_id uuid)
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception using errcode = '22023', message = 'p_limit must be from 1 to 500';
  end if;
  return query
    select a.principal_id, a.project_id, a.id
      from ujira.forwarding_accounts as a
     where a.status in ('pending', 'opening', 'active')
     order by a.checked_at, a.id
     limit p_limit;
end
$fn$;

revoke all on function ujira.forwarding_targets(integer) from public;
-- The sweep is a scheduled job, so it is the worker's alone.
grant execute on function ujira.forwarding_targets(integer) to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_reconcile;
alter function ujira.forwarding_targets(integer) owner to ujira_fn_reconcile;
revoke create on schema ujira from ujira_fn_reconcile;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.forwarding_targets(integer);
drop table ujira.forwarding_deposits;
drop table ujira.forwarding_accounts;
drop function ujira.forwarding_deposit_guard();
drop function ujira.forwarding_account_guard();
delete from ujira.status_transitions
 where machine in ('forwarding_account', 'forwarding_deposit');

reset role;
