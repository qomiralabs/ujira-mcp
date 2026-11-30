-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The wallet challenge prune gets a role of its own. It ran as ujira_fn_tokens,
-- which also reads every tenant's API token hashes and embed sessions, so a
-- flaw in the prune would have reached far more than the rows it removes.
--
-- The new role holds only what the prune touches: delete on the challenges,
-- and select on the three columns that find a lapsed one. Its policies, like
-- the retention role's, let it see and delete only challenges that never
-- proved a destination and lapsed more than two days ago, so the function
-- cannot reach a live challenge or a proof even if its own condition were
-- wrong. ujira_fn_tokens keeps nothing on the table.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Shared by the server, so created only if missing and never dropped below.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_fn_wallet_prune') then
    create role ujira_fn_wallet_prune nologin noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_fn_wallet_prune' and rolbypassrls
  ) then
    alter role ujira_fn_wallet_prune nobypassrls;
  end if;
end
$roles$;

grant ujira_fn_wallet_prune to ujira_owner;

set local role ujira_owner;

create policy wallet_challenge_prune_lapsed on ujira.wallet_challenges
  for select to ujira_fn_wallet_prune
  using (accepted_at is null and expires_at < now() - interval '2 days');
create policy wallet_challenge_prune_delete on ujira.wallet_challenges
  for delete to ujira_fn_wallet_prune
  using (accepted_at is null and expires_at < now() - interval '2 days');
grant usage on schema ujira to ujira_fn_wallet_prune;
grant select (id, accepted_at, expires_at), delete on ujira.wallet_challenges
  to ujira_fn_wallet_prune;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_wallet_prune;
alter function ujira.wallet_challenges_delete_expired(integer) owner to ujira_fn_wallet_prune;
revoke create on schema ujira from ujira_fn_wallet_prune;

drop policy wallet_challenge_prune on ujira.wallet_challenges;
drop policy wallet_challenge_prune_read on ujira.wallet_challenges;
revoke select, delete on ujira.wallet_challenges from ujira_fn_tokens;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create policy wallet_challenge_prune on ujira.wallet_challenges
  for delete to ujira_fn_tokens using (true);
create policy wallet_challenge_prune_read on ujira.wallet_challenges
  for select to ujira_fn_tokens using (true);
grant select, delete on ujira.wallet_challenges to ujira_fn_tokens;

grant create on schema ujira to ujira_fn_tokens;
alter function ujira.wallet_challenges_delete_expired(integer) owner to ujira_fn_tokens;
revoke create on schema ujira from ujira_fn_tokens;

revoke select (id, accepted_at, expires_at), delete on ujira.wallet_challenges
  from ujira_fn_wallet_prune;
revoke usage on schema ujira from ujira_fn_wallet_prune;
drop policy wallet_challenge_prune_delete on ujira.wallet_challenges;
drop policy wallet_challenge_prune_lapsed on ujira.wallet_challenges;

-- The role and the owner's membership of it stay: roles are shared by every
-- database on the server, and another one may still hand functions to it.
reset role;
