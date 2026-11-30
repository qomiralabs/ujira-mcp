-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The reconcile sweep, and the two payout tasks it hands work to.
--
-- The sweep runs with no tenant, because it has to find stuck payouts in every
-- tenant. It reads them through one security definer function owned by a
-- narrow role of its own, which may read five columns of ujira.payouts and
-- nothing else, and which answers ids and the time each payout last moved.
-- Only the worker may call it. Whatever the sweep then reads or changes about a
-- payout happens under that payout's own tenant, in a job enqueue_payout adds,
-- like every other payout job.
--
-- enqueue_payout and enqueue_payout_later learn two tasks:
--
-- - payout.reconcile compares one payout with the chain. It runs on no queue,
--   since it signs nothing and moves a payout only from the status it read,
--   and at a lower priority than payout work, so a sweep that finds many never
--   holds a payout back. Three tries are enough: the next sweep queues it
--   again.
-- - payout.cancel cancels a lapsed payout with the executor key, so it runs on
--   the executor queue and never races an execute for that key's sequence
--   number.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Roles are shared by the server, so this is created only if missing and is
-- never dropped by the down section.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_fn_reconcile') then
    create role ujira_fn_reconcile nologin noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_fn_reconcile' and rolbypassrls
  ) then
    alter role ujira_fn_reconcile nobypassrls;
  end if;
  -- As in the job queue migration: the session must be able to act as the
  -- worker to change the functions the worker owns.
  if pg_catalog.current_setting('server_version_num')::int >= 160000 then
    if not pg_catalog.pg_has_role(current_user, 'ujira_worker', 'SET') then
      execute format('grant ujira_worker to %I with set true', current_user);
    end if;
  elsif not pg_catalog.pg_has_role(current_user, 'ujira_worker', 'member') then
    execute format('grant ujira_worker to %I', current_user);
  end if;
end
$roles$;

grant ujira_fn_reconcile to ujira_owner;

set local role ujira_owner;

-- Ids, the status and when it last moved: what choosing a payout needs, and
-- not one column of what it pays or to whom.
create policy reconcile_read on ujira.payouts for select to ujira_fn_reconcile using (true);
grant usage on schema ujira to ujira_fn_reconcile;
grant select (principal_id, project_id, id, status, updated_at)
  on ujira.payouts to ujira_fn_reconcile;

-- One page of payouts no job has moved for p_quiet_seconds, oldest move first,
-- after the cursor when one is given. needs_attention is a person's to settle,
-- and is looked at only while a lapsed payout may still hold funds a cancel
-- would release: a payout lives at most 30 days on chain.
create function ujira.reconcile_targets(
  p_quiet_seconds integer,
  p_after_at timestamptz,
  p_after_id uuid,
  p_limit integer
)
  returns table (principal_id uuid, project_id uuid, payout_id uuid, updated_at timestamptz)
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if p_quiet_seconds is null or p_quiet_seconds not between 60 and 86400 then
    raise exception using
      errcode = '22023',
      message = 'p_quiet_seconds must be from 60 to 86400';
  end if;
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception using errcode = '22023', message = 'p_limit must be from 1 to 500';
  end if;
  if (p_after_at is null) <> (p_after_id is null) then
    raise exception using
      errcode = '22023',
      message = 'a cursor names both p_after_at and p_after_id, or neither';
  end if;
  return query
    select p.principal_id, p.project_id, p.id, p.updated_at
      from ujira.payouts as p
     where p.status in (
             'queued', 'submitting', 'pending_approval', 'approved', 'settling', 'needs_attention'
           )
       and p.updated_at < now() - make_interval(secs => p_quiet_seconds)
       and (p.status <> 'needs_attention' or p.updated_at > now() - interval '31 days')
       and (p_after_at is null or (p.updated_at, p.id) > (p_after_at, p_after_id))
     order by p.updated_at, p.id
     limit p_limit;
end
$fn$;

revoke all on function ujira.reconcile_targets(integer, timestamptz, uuid, integer) from public;
-- The sweep is a scheduled job, so it is the worker's alone.
grant execute on function ujira.reconcile_targets(integer, timestamptz, uuid, integer)
  to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_reconcile;
alter function ujira.reconcile_targets(integer, timestamptz, uuid, integer)
  owner to ujira_fn_reconcile;
revoke create on schema ujira from ujira_fn_reconcile;

reset role;

set local role ujira_worker;

-- Replaced in place, so the owner and the grants stay as they were.
create or replace function ujira_jobs.enqueue_payout(p_task text, p_payout_id uuid)
  returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  v_principal uuid := ujira.current_principal_id();
  v_project uuid := ujira.current_project_id();
  v_queue text;
  v_attempts integer := 10;
  v_priority integer := 0;
  v_job_id bigint;
begin
  if v_project is null then
    raise exception using
      errcode = 'UJ001',
      message = 'a job belongs to one project: scope all cannot enqueue';
  end if;
  if p_payout_id is null then
    raise exception using errcode = '22004', message = 'p_payout_id must not be null';
  end if;
  if p_task = 'payout.advance' then
    v_queue := 'agent:' || v_project::text;
  elsif p_task in ('payout.execute', 'payout.cancel') then
    v_queue := 'executor';
  elsif p_task = 'receipt.issue' then
    v_queue := null;
  elsif p_task = 'payout.reconcile' then
    v_queue := null;
    v_attempts := 3;
    v_priority := 10;
  else
    raise exception using
      errcode = '22023',
      message = 'unknown payout task: use payout.advance, payout.execute, payout.cancel, payout.reconcile or receipt.issue';
  end if;

  select j.id into v_job_id
    from graphile_worker.add_job(
      identifier   => p_task,
      payload      => json_build_object(
                        'principalId', v_principal::text,
                        'projectId', v_project::text,
                        'payoutId', p_payout_id::text
                      ),
      queue_name   => v_queue,
      run_at       => clock_timestamp(),
      max_attempts => v_attempts,
      job_key      => v_project::text || ':payout:' || p_payout_id::text || ':' || p_task,
      priority     => v_priority,
      job_key_mode => 'replace'
    ) as j;
  return v_job_id;
end
$fn$;

create or replace function ujira_jobs.enqueue_payout_later(
  p_task text,
  p_payout_id uuid,
  p_delay_seconds integer
)
  returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  v_principal uuid := ujira.current_principal_id();
  v_project uuid := ujira.current_project_id();
  v_queue text;
  v_attempts integer := 10;
  v_priority integer := 0;
  v_job_id bigint;
begin
  if v_project is null then
    raise exception using
      errcode = 'UJ001',
      message = 'a job belongs to one project: scope all cannot enqueue';
  end if;
  if p_payout_id is null then
    raise exception using errcode = '22004', message = 'p_payout_id must not be null';
  end if;
  if p_delay_seconds is null or p_delay_seconds < 1 or p_delay_seconds > 3600 then
    raise exception using
      errcode = '22023',
      message = 'p_delay_seconds must be from 1 to 3600';
  end if;
  if p_task = 'payout.advance' then
    v_queue := 'agent:' || v_project::text;
  elsif p_task in ('payout.execute', 'payout.cancel') then
    v_queue := 'executor';
  elsif p_task = 'receipt.issue' then
    v_queue := null;
  elsif p_task = 'payout.reconcile' then
    v_queue := null;
    v_attempts := 3;
    v_priority := 10;
  else
    raise exception using
      errcode = '22023',
      message = 'unknown payout task: use payout.advance, payout.execute, payout.cancel, payout.reconcile or receipt.issue';
  end if;

  select j.id into v_job_id
    from graphile_worker.add_job(
      identifier   => p_task,
      payload      => json_build_object(
                        'principalId', v_principal::text,
                        'projectId', v_project::text,
                        'payoutId', p_payout_id::text
                      ),
      queue_name   => v_queue,
      run_at       => clock_timestamp() + make_interval(secs => p_delay_seconds),
      max_attempts => v_attempts,
      job_key      => v_project::text || ':payout:' || p_payout_id::text || ':' || p_task,
      priority     => v_priority,
      job_key_mode => 'replace'
    ) as j;
  return v_job_id;
end
$fn$;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $member$
begin
  if pg_catalog.current_setting('server_version_num')::int >= 160000 then
    if not pg_catalog.pg_has_role(current_user, 'ujira_worker', 'SET') then
      execute format('grant ujira_worker to %I with set true', current_user);
    end if;
  elsif not pg_catalog.pg_has_role(current_user, 'ujira_worker', 'member') then
    execute format('grant ujira_worker to %I', current_user);
  end if;
end
$member$;

set local role ujira_worker;

create or replace function ujira_jobs.enqueue_payout(p_task text, p_payout_id uuid)
  returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  v_principal uuid := ujira.current_principal_id();
  v_project uuid := ujira.current_project_id();
  v_queue text;
  v_job_id bigint;
begin
  if v_project is null then
    raise exception using
      errcode = 'UJ001',
      message = 'a job belongs to one project: scope all cannot enqueue';
  end if;
  if p_payout_id is null then
    raise exception using errcode = '22004', message = 'p_payout_id must not be null';
  end if;
  if p_task = 'payout.advance' then
    v_queue := 'agent:' || v_project::text;
  elsif p_task = 'payout.execute' then
    v_queue := 'executor';
  elsif p_task = 'receipt.issue' then
    v_queue := null;
  else
    raise exception using
      errcode = '22023',
      message = 'unknown payout task: use payout.advance, payout.execute or receipt.issue';
  end if;

  select j.id into v_job_id
    from graphile_worker.add_job(
      identifier   => p_task,
      payload      => json_build_object(
                        'principalId', v_principal::text,
                        'projectId', v_project::text,
                        'payoutId', p_payout_id::text
                      ),
      queue_name   => v_queue,
      run_at       => clock_timestamp(),
      max_attempts => 10,
      job_key      => v_project::text || ':payout:' || p_payout_id::text || ':' || p_task,
      job_key_mode => 'replace'
    ) as j;
  return v_job_id;
end
$fn$;

create or replace function ujira_jobs.enqueue_payout_later(
  p_task text,
  p_payout_id uuid,
  p_delay_seconds integer
)
  returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  v_principal uuid := ujira.current_principal_id();
  v_project uuid := ujira.current_project_id();
  v_queue text;
  v_job_id bigint;
begin
  if v_project is null then
    raise exception using
      errcode = 'UJ001',
      message = 'a job belongs to one project: scope all cannot enqueue';
  end if;
  if p_payout_id is null then
    raise exception using errcode = '22004', message = 'p_payout_id must not be null';
  end if;
  if p_delay_seconds is null or p_delay_seconds < 1 or p_delay_seconds > 3600 then
    raise exception using
      errcode = '22023',
      message = 'p_delay_seconds must be from 1 to 3600';
  end if;
  if p_task = 'payout.advance' then
    v_queue := 'agent:' || v_project::text;
  elsif p_task = 'payout.execute' then
    v_queue := 'executor';
  elsif p_task = 'receipt.issue' then
    v_queue := null;
  else
    raise exception using
      errcode = '22023',
      message = 'unknown payout task: use payout.advance, payout.execute or receipt.issue';
  end if;

  select j.id into v_job_id
    from graphile_worker.add_job(
      identifier   => p_task,
      payload      => json_build_object(
                        'principalId', v_principal::text,
                        'projectId', v_project::text,
                        'payoutId', p_payout_id::text
                      ),
      queue_name   => v_queue,
      run_at       => clock_timestamp() + make_interval(secs => p_delay_seconds),
      max_attempts => 10,
      job_key      => v_project::text || ':payout:' || p_payout_id::text || ':' || p_task,
      job_key_mode => 'replace'
    ) as j;
  return v_job_id;
end
$fn$;

reset role;

set local role ujira_owner;

drop function ujira.reconcile_targets(integer, timestamptz, uuid, integer);
revoke select (principal_id, project_id, id, status, updated_at)
  on ujira.payouts from ujira_fn_reconcile;
revoke usage on schema ujira from ujira_fn_reconcile;
drop policy reconcile_read on ujira.payouts;

-- The role and the owner's membership of it stay: roles are shared by every
-- database on the server, and another one may still hand functions to it.
reset role;
