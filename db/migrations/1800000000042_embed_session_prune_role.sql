-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The embed session prune gets a role of its own. It ran as ujira_fn_tokens,
-- which also reads every tenant's API token hashes, so a flaw in the prune
-- would have reached far more than the rows it removes.
--
-- The new role holds only what the prune touches: delete on the sessions, and
-- select on the three columns that find one a week past its end. Its
-- policies, like the wallet challenge prune's, let it see and delete only
-- sessions that lapsed or were revoked more than a week ago, so the function
-- cannot reach a live session even if its own condition were wrong.
-- ujira_fn_tokens keeps the read its token lookup needs, and nothing the prune
-- used.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Shared by the server, so created only if missing and never dropped below.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_fn_embed_prune') then
    create role ujira_fn_embed_prune nologin noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_fn_embed_prune' and rolbypassrls
  ) then
    alter role ujira_fn_embed_prune nobypassrls;
  end if;
  -- The owner hands the function over, which needs it able to become the
  -- role. From Postgres 16 a membership can lack that, so there the test is
  -- SET and the grant names it. The grant is run as text because older
  -- servers cannot parse the option.
  if pg_catalog.current_setting('server_version_num')::int >= 160000 then
    if not pg_catalog.pg_has_role('ujira_owner', 'ujira_fn_embed_prune', 'SET') then
      execute 'grant ujira_fn_embed_prune to ujira_owner with set true';
    end if;
  elsif not pg_catalog.pg_has_role('ujira_owner', 'ujira_fn_embed_prune', 'member') then
    execute 'grant ujira_fn_embed_prune to ujira_owner';
  end if;
end
$roles$;

set local role ujira_owner;

-- least() skips a null, so a session never revoked counts from its expiry.
create policy embed_prune_lapsed on ujira.embed_sessions
  for select to ujira_fn_embed_prune
  using (least(revoked_at, expires_at) < now() - interval '7 days');
create policy embed_prune_delete on ujira.embed_sessions
  for delete to ujira_fn_embed_prune
  using (least(revoked_at, expires_at) < now() - interval '7 days');
grant usage on schema ujira to ujira_fn_embed_prune;
grant select (id, revoked_at, expires_at), delete on ujira.embed_sessions
  to ujira_fn_embed_prune;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_embed_prune;
alter function ujira.embed_sessions_delete_expired(integer) owner to ujira_fn_embed_prune;
revoke create on schema ujira from ujira_fn_embed_prune;

drop policy embed_prune on ujira.embed_sessions;
revoke delete on ujira.embed_sessions from ujira_fn_tokens;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create policy embed_prune on ujira.embed_sessions for delete to ujira_fn_tokens using (true);
grant delete on ujira.embed_sessions to ujira_fn_tokens;

grant create on schema ujira to ujira_fn_tokens;
alter function ujira.embed_sessions_delete_expired(integer) owner to ujira_fn_tokens;
revoke create on schema ujira from ujira_fn_tokens;

revoke select (id, revoked_at, expires_at), delete on ujira.embed_sessions
  from ujira_fn_embed_prune;
revoke usage on schema ujira from ujira_fn_embed_prune;
drop policy embed_prune_delete on ujira.embed_sessions;
drop policy embed_prune_lapsed on ujira.embed_sessions;

-- The role and the owner's membership of it stay: roles are shared by every
-- database on the server, and another one may still hand functions to it.
reset role;
