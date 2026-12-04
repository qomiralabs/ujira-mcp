-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Channel accounts: accounts of UJIRA's own that the executor's payout sends
-- go out from, so payouts executing together do not queue on one sequence
-- number. The executor still authorizes every payout; a channel only pays the
-- network fee and supplies the sequence number. It holds a little XLM for
-- fees and nothing else: it has no trustline, so it can never hold a
-- principal's funds.
--
-- A channel belongs to the service and to no tenant, so the table sits in ops
-- beside the other operational records, with no tenant columns. Only the
-- worker reads and writes it, through the policy below. The secret key is
-- never stored in the clear: only its AES-256-GCM ciphertext under the key
-- encryption key, sealed to the network and account it belongs to, so a
-- ciphertext copied to another row does not open there.
--
-- pending: the key exists and its account is being created on chain.
-- active: the account exists and sends use it.
-- retired: no send uses it again. Final.
--
-- The balance is what the upkeep last read, in stroops, for the health check
-- and the top up; the chain is the authority.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

grant usage on schema ops to ujira_worker;

create table ops.channel_accounts (
  id uuid primary key default gen_random_uuid(),
  network text not null
    constraint channel_accounts_network_format check (network ~ '^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$'),
  public_key text not null
    constraint channel_accounts_public_key_format check (public_key ~ '^[A-Za-z0-9]{1,128}$'),
  -- At least the 16 byte tag and one byte of secret.
  secret_ciphertext bytea not null
    constraint channel_accounts_secret_length check (octet_length(secret_ciphertext) between 17 and 1024),
  secret_nonce bytea not null
    constraint channel_accounts_nonce_length check (octet_length(secret_nonce) = 12),
  status text not null default 'pending'
    constraint channel_accounts_status check (status in ('pending', 'active', 'retired')),
  balance_stroops bigint
    constraint channel_accounts_balance_not_negative check (balance_stroops >= 0),
  balance_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_accounts_public_key_key unique (network, public_key),
  constraint channel_accounts_balance_checked
    check ((balance_stroops is null) = (balance_checked_at is null))
);

create index channel_accounts_by_status on ops.channel_accounts (network, status, created_at);

create function ops.channel_account_status_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.status = 'retired' and new.status is distinct from old.status then
    raise exception using
      errcode = 'UJ004',
      message = 'a retired channel account stays retired';
  end if;
  if new.status = 'pending' and old.status <> 'pending' then
    raise exception using
      errcode = 'UJ004',
      message = 'a channel account never goes back to pending';
  end if;
  return new;
end
$fn$;

revoke all on function ops.channel_account_status_guard() from public;

create trigger channel_accounts_status before update on ops.channel_accounts
  for each row execute function ops.channel_account_status_guard();
create trigger channel_accounts_touch before update on ops.channel_accounts
  for each row execute function ujira.touch();

alter table ops.channel_accounts enable row level security;
alter table ops.channel_accounts force row level security;
create policy owner_all on ops.channel_accounts for all to ujira_owner
  using (true) with check (true);
create policy worker_all on ops.channel_accounts for all to ujira_worker
  using (true) with check (true);
create policy backup_read on ops.channel_accounts for select to ujira_backup
  using (true);

-- The key, its account and its network never change once written; only
-- where it stands and what it was last seen to hold do.
grant select, insert on ops.channel_accounts to ujira_worker;
grant update (status, balance_stroops, balance_checked_at) on ops.channel_accounts to ujira_worker;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop table ops.channel_accounts;
drop function ops.channel_account_status_guard();
revoke usage on schema ops from ujira_worker;

reset role;
