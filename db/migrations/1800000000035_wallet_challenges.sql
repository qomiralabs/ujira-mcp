-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The one time messages a recipient signs with their wallet to prove a payout
-- destination is theirs.
--
-- A challenge is spent before its signature is checked, so no challenge can be
-- tried twice: a wrong signature uses it up and the widget asks for a new one.
-- A signature that does check out is remembered by its SHA-256 alone, so the
-- recipient can send the very same proof again once the wallet can receive,
-- for instance after adding a trustline, without signing a second time. The
-- signature itself is never stored.
--
-- A challenge that proved a destination is the record of that proof and is
-- kept with the method it verified. The rest are pruned two days after they
-- lapse, by the worker, through one function that removes nothing else.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.wallet_challenges (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  payout_method_id uuid not null,
  -- The exact text the wallet signs, so a proof is checked against what was
  -- issued and never against what a client says was issued.
  message text not null
    constraint wallet_challenges_message_length check (char_length(message) between 1 and 1024),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  proof_sha256 ujira.hash32,
  proven_at timestamptz,
  accepted_at timestamptz,
  created_at timestamptz not null default now(),
  -- Ten minutes at most, whatever a caller asks for.
  constraint wallet_challenges_lifetime check (
    expires_at > created_at and expires_at <= created_at + interval '10 minutes'
  ),
  constraint wallet_challenges_proven_together check ((proof_sha256 is null) = (proven_at is null)),
  constraint wallet_challenges_proven_after_consumed check (proven_at is null or consumed_at is not null),
  constraint wallet_challenges_accepted_after_proven check (accepted_at is null or proven_at is not null),
  constraint wallet_challenges_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, payout_method_id)
    references ujira.payout_methods (principal_id, project_id, id)
);

create index wallet_challenges_by_method
  on ujira.wallet_challenges (principal_id, project_id, payout_method_id);
create index wallet_challenges_retention on ujira.wallet_challenges (expires_at)
  where accepted_at is null;

-- What happened to a challenge is history: spending it, proving it and
-- accepting it each happen once, and none of them can be undone or moved, or
-- a spent challenge could be tried again.
create function ujira.keep_wallet_challenge_history() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if (old.consumed_at is not null and new.consumed_at is distinct from old.consumed_at)
     or (old.proven_at is not null
         and (new.proven_at is distinct from old.proven_at
              or new.proof_sha256 is distinct from old.proof_sha256))
     or (old.accepted_at is not null and new.accepted_at is distinct from old.accepted_at) then
    raise exception using
      errcode = 'UJ006',
      message = 'a wallet challenge keeps when it was spent, proven and accepted';
  end if;
  return new;
end
$fn$;

create trigger wallet_challenges_keep_history before update on ujira.wallet_challenges
  for each row execute function ujira.keep_wallet_challenge_history();

select ujira.apply_tenant_policies('ujira.wallet_challenges');

grant select, insert on ujira.wallet_challenges to ujira_app;
grant update (consumed_at, proof_sha256, proven_at, accepted_at)
  on ujira.wallet_challenges to ujira_app;

-- What the prune needs, and nothing else.
create policy wallet_challenge_prune on ujira.wallet_challenges
  for delete to ujira_fn_tokens using (true);
create policy wallet_challenge_prune_read on ujira.wallet_challenges
  for select to ujira_fn_tokens using (true);
grant select, delete on ujira.wallet_challenges to ujira_fn_tokens;

-- Removes one batch of challenges that never proved a destination and lapsed
-- more than two days ago, and says how many, so the job can call again until
-- none are left without one long delete holding locks. The two days outlast
-- the day a proven signature may be sent again.
create function ujira.wallet_challenges_delete_expired(batch_size integer)
  returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  removed bigint;
begin
  if batch_size is null or batch_size < 1 or batch_size > 10000 then
    raise exception using errcode = '22023', message = 'a batch is from 1 to 10000 rows';
  end if;
  delete from ujira.wallet_challenges as c
   where c.id in (
     select l.id
       from ujira.wallet_challenges as l
      where l.accepted_at is null
        and l.expires_at < now() - interval '2 days'
      order by l.expires_at
      limit batch_size
   );
  get diagnostics removed = row_count;
  return removed;
end
$fn$;

revoke all on function ujira.wallet_challenges_delete_expired(integer) from public;
grant execute on function ujira.wallet_challenges_delete_expired(integer) to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_tokens;
alter function ujira.wallet_challenges_delete_expired(integer) owner to ujira_fn_tokens;
revoke create on schema ujira from ujira_fn_tokens;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.wallet_challenges_delete_expired(integer);
drop table ujira.wallet_challenges;
drop function ujira.keep_wallet_challenge_history();

reset role;
