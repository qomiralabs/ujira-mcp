-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Webhook deliveries: a sealed signing secret on each endpoint, the events the
-- database writes when a payout or a mandate changes, one dispatch row per
-- event and endpoint, and the one read across tenants the dispatch sweep makes.
--
-- Events are written by triggers in the transaction that made the change, so a
-- change that commits always has its event and a rolled back one never does,
-- whichever code path made it. Another trigger fans each event out to the
-- project's enabled endpoints that take its type, one dispatch row each, in
-- that same transaction. The unique key on endpoint and event is what keeps an
-- event from going to an endpoint twice: a retry or a replay moves the same
-- row, and the receiver sees the same event id each time.
--
-- The worker finds the projects with dispatches waiting through
-- webhook_dispatch_targets, which answers tenant ids and nothing else. It is
-- owned by the reconcile role, the narrow role that already tells the worker's
-- sweeps which tenant to open next, so no role is created here and the
-- migrator can run this. Whatever the worker then reads or writes is under the
-- tenant's own policies.
--
-- A signing secret is sealed by the app under the key encryption key, bound to
-- its endpoint, and only the worker, which signs deliveries, may read it back.
-- A rotation keeps the secret it replaced for a day, copied by a trigger so the
-- app never reads it, and deliveries are signed with both until it lapses.
--
-- webhook_endpoints holds no rows in any database this runs on, since nothing
-- wrote one before this release, so the checks and the index below scan
-- nothing. Every change here only adds: the release before this one keeps
-- working against it while a deploy overlaps the two.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

-- The sealed secret is nullable so the release before this one, which runs
-- against this schema for a while during a deploy, could still write a row.
-- None does, and a row without one is never sent to: the worker calls its
-- dispatches off.
alter table ujira.webhook_endpoints
  add column secret_ciphertext bytea
    constraint webhook_endpoints_secret_ciphertext_length
      check (octet_length(secret_ciphertext) between 17 and 512),
  add column secret_nonce bytea
    constraint webhook_endpoints_secret_nonce_length check (octet_length(secret_nonce) = 12),
  add column previous_secret_ref text
    constraint webhook_endpoints_previous_secret_ref_length
      check (char_length(previous_secret_ref) between 1 and 256),
  add column previous_secret_ciphertext bytea,
  add column previous_secret_nonce bytea,
  add column previous_secret_expires_at timestamptz,
  add column deleted_at timestamptz,
  -- squawk-ignore constraint-missing-not-valid
  add constraint webhook_endpoints_secret_whole
    check ((secret_ciphertext is null) = (secret_nonce is null)),
  -- squawk-ignore constraint-missing-not-valid
  add constraint webhook_endpoints_previous_secret_whole check (
    (previous_secret_ref is null) = (previous_secret_ciphertext is null)
    and (previous_secret_ref is null) = (previous_secret_nonce is null)
    and (previous_secret_ref is null) = (previous_secret_expires_at is null)
  );

-- A deleted endpoint keeps its rows for the delivery log, so one URL may be
-- registered again once the endpoint that had it is gone.
-- squawk-ignore ban-drop-constraint
alter table ujira.webhook_endpoints drop constraint webhook_endpoints_url_per_project;
-- squawk-ignore require-concurrent-index-creation
create unique index webhook_endpoints_live_url
  on ujira.webhook_endpoints (principal_id, project_id, url)
  where deleted_at is null;

-- A rotation names a new secret_ref with its new secret, and the secret it
-- replaces is kept for a day so a receiver can move over without a dropped
-- delivery. A deleted endpoint is not changed again.
create function ujira.webhook_endpoint_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.deleted_at is not null then
    raise exception using errcode = 'UJ004', message = 'a deleted webhook endpoint is not changed';
  end if;
  if new.secret_ref is distinct from old.secret_ref and old.secret_ciphertext is null then
    new.previous_secret_ref := null;
    new.previous_secret_ciphertext := null;
    new.previous_secret_nonce := null;
    new.previous_secret_expires_at := null;
  elsif new.secret_ref is distinct from old.secret_ref then
    new.previous_secret_ref := old.secret_ref;
    new.previous_secret_ciphertext := old.secret_ciphertext;
    new.previous_secret_nonce := old.secret_nonce;
    new.previous_secret_expires_at := now() + interval '1 day';
  elsif new.secret_ciphertext is distinct from old.secret_ciphertext
     or new.secret_nonce is distinct from old.secret_nonce then
    raise exception using errcode = 'UJ004', message = 'a new webhook secret takes a new secret_ref';
  end if;
  return new;
end
$fn$;

create trigger webhook_endpoints_guard before update on ujira.webhook_endpoints
  for each row execute function ujira.webhook_endpoint_guard();

-- How long one attempt took, for the delivery log.
alter table ujira.webhook_deliveries
  add column duration_ms bigint
    constraint webhook_deliveries_duration_range check (duration_ms between 0 and 600000);

-- One row per event and endpoint: where its delivery stands. The attempts
-- themselves are rows of webhook_deliveries.
create table ujira.webhook_dispatches (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  endpoint_id uuid not null,
  event_id uuid not null,
  event_created_at timestamptz not null,
  -- pending waits for the sweep, queued has a job, and the last three are where
  -- it ended until someone replays it.
  status text not null default 'pending'
    constraint webhook_dispatches_status check (
      status in ('pending', 'queued', 'succeeded', 'dead_letter', 'cancelled')
    ),
  attempts bigint not null default 0
    constraint webhook_dispatches_attempts_range check (attempts between 0 and 1000),
  last_response_status bigint
    constraint webhook_dispatches_response_range check (last_response_status between 100 and 599),
  last_error_code text
    constraint webhook_dispatches_error_length check (char_length(last_error_code) between 1 and 64),
  last_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint webhook_dispatches_once unique (principal_id, project_id, endpoint_id, event_id),
  constraint webhook_dispatches_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, endpoint_id)
    references ujira.webhook_endpoints (principal_id, project_id, id),
  -- A dispatch ages with its event, so retention removes the two together.
  foreign key (principal_id, project_id, event_id, event_created_at)
    references ujira.outbox_events (principal_id, project_id, id, created_at) on delete cascade
);

create index webhook_dispatches_due
  on ujira.webhook_dispatches (principal_id, project_id, created_at)
  where status = 'pending';
create index webhook_dispatches_by_endpoint
  on ujira.webhook_dispatches (principal_id, project_id, endpoint_id, created_at desc, id desc);
create index webhook_dispatches_by_event
  on ujira.webhook_dispatches (principal_id, project_id, event_id);

create trigger webhook_dispatches_touch before update on ujira.webhook_dispatches
  for each row execute function ujira.touch();

select ujira.apply_tenant_policies('ujira.webhook_dispatches');

-- Each new event, to every enabled endpoint of its project that takes its type.
-- It runs as whoever wrote the event, under their tenant's policies.
create function ujira.webhook_fan_out() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  insert into ujira.webhook_dispatches (
    principal_id, project_id, endpoint_id, event_id, event_created_at
  )
  select new.principal_id, new.project_id, e.id, new.id, new.created_at
    from ujira.webhook_endpoints as e
   where e.principal_id = new.principal_id
     and e.project_id = new.project_id
     and e.status = 'enabled'
     and e.deleted_at is null
     and new.event_type = any (e.event_types);
  return null;
end
$fn$;

create trigger outbox_events_fan_out after insert on ujira.outbox_events
  for each row execute function ujira.webhook_fan_out();

-- A payout's event each time its status moves, and when it is written. Ids,
-- the amount and its unit only: never the metadata or the task id, which are
-- the caller's own text and could hold anything.
create function ujira.payout_webhook_event() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return null;
  end if;
  insert into ujira.outbox_events (principal_id, project_id, event_type, payload)
  values (
    new.principal_id,
    new.project_id,
    'payout.' || new.status,
    jsonb_build_object(
      'payoutId', new.id,
      'mandateId', new.mandate_id,
      'recipientId', new.recipient_id,
      'status', new.status,
      'previousStatus', case when tg_op = 'UPDATE' then old.status end,
      'amount', jsonb_build_object(
        'amount', new.amount::text,
        'asset', new.asset,
        'scale', new.scale,
        'network', new.network
      ),
      'blockedBy', new.blocked_by,
      'requestTxHash', encode(new.request_tx_hash, 'hex')
    )
  );
  return null;
end
$fn$;

create trigger payouts_webhook_event after insert or update of status on ujira.payouts
  for each row execute function ujira.payout_webhook_event();

-- A mandate made or attached. Its name is the owner's own label and stays out.
create function ujira.mandate_webhook_event() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  insert into ujira.outbox_events (principal_id, project_id, event_type, payload)
  values (
    new.principal_id,
    new.project_id,
    'mandate.created',
    jsonb_build_object(
      'mandateId', new.id,
      'contractId', new.contract_address,
      'network', new.network,
      'asset', new.asset,
      'txHash', encode(new.created_tx_hash, 'hex')
    )
  );
  return null;
end
$fn$;

create trigger mandates_webhook_event after insert on ujira.mandates
  for each row execute function ujira.mandate_webhook_event();

-- An owner's action on a mandate, once the chain took its transaction.
-- Approvals and rejections move a payout, which has events of its own.
create function ujira.signing_request_webhook_event() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  v_type text;
begin
  if old.submitted_tx_hash is not null
     or new.submitted_tx_hash is null
     or new.mandate_id is null then
    return null;
  end if;
  v_type := case new.action
    when 'fund' then 'mandate.funded'
    when 'withdraw' then 'mandate.withdrawn'
    when 'allow_recipients' then 'mandate.recipients_allowed'
    when 'pause' then 'mandate.paused'
    when 'resume' then 'mandate.resumed'
    when 'revoke' then 'mandate.revoked'
  end;
  if v_type is null then
    return null;
  end if;
  insert into ujira.outbox_events (principal_id, project_id, event_type, payload)
  values (
    new.principal_id,
    new.project_id,
    v_type,
    jsonb_build_object(
      'mandateId', new.mandate_id,
      'action', new.action,
      'txHash', encode(new.submitted_tx_hash, 'hex')
    )
  );
  return null;
end
$fn$;

create trigger signing_requests_webhook_event after update of submitted_tx_hash
  on ujira.signing_requests
  for each row execute function ujira.signing_request_webhook_event();

-- The app makes, rotates, disables and deletes endpoints, and never reads a
-- sealed secret back: it holds the plain secret only for the answer that shows
-- it once. The worker reads the sealed secrets to sign.
revoke select, insert on ujira.webhook_endpoints from ujira_app;
grant select (
  principal_id, project_id, id, url, secret_ref, event_types, status,
  previous_secret_expires_at, deleted_at, created_at, updated_at
) on ujira.webhook_endpoints to ujira_app;
grant insert (
  principal_id, project_id, id, url, secret_ref, secret_ciphertext, secret_nonce, event_types
) on ujira.webhook_endpoints to ujira_app;
grant update (secret_ciphertext, secret_nonce, deleted_at) on ujira.webhook_endpoints to ujira_app;
grant select on ujira.webhook_endpoints to ujira_worker;

-- The app writes a test event's dispatch and replays one; the fan out trigger
-- writes dispatches as whoever wrote the event, the app or the worker; and the
-- worker records how each attempt went.
grant select on ujira.webhook_dispatches to ujira_app, ujira_worker, ujira_reader;
grant insert (principal_id, project_id, endpoint_id, event_id, event_created_at)
  on ujira.webhook_dispatches to ujira_app, ujira_worker;
grant update (status) on ujira.webhook_dispatches to ujira_app;
grant update (status, attempts, last_response_status, last_error_code, last_attempt_at)
  on ujira.webhook_dispatches to ujira_worker;
grant select, insert on ujira.webhook_deliveries to ujira_worker;

-- The sweep's read across tenants: which projects have a dispatch waiting.
create policy webhook_dispatch_targets_read on ujira.webhook_dispatches
  for select to ujira_fn_reconcile using (status = 'pending');
grant select (principal_id, project_id, status) on ujira.webhook_dispatches to ujira_fn_reconcile;

-- One page of projects with a dispatch waiting, in id order, after the cursor
-- when one is given.
create function ujira.webhook_dispatch_targets(
  p_after_principal uuid,
  p_after_project uuid,
  p_limit integer
)
  returns table (principal_id uuid, project_id uuid)
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception using errcode = '22023', message = 'p_limit must be from 1 to 500';
  end if;
  if (p_after_principal is null) <> (p_after_project is null) then
    raise exception using
      errcode = '22023',
      message = 'a cursor names both p_after_principal and p_after_project, or neither';
  end if;
  return query
    select distinct d.principal_id, d.project_id
      from ujira.webhook_dispatches as d
     where d.status = 'pending'
       and (
         p_after_principal is null
         or (d.principal_id, d.project_id) > (p_after_principal, p_after_project)
       )
     order by d.principal_id, d.project_id
     limit p_limit;
end
$fn$;

revoke all on function ujira.webhook_dispatch_targets(uuid, uuid, integer) from public;
grant execute on function ujira.webhook_dispatch_targets(uuid, uuid, integer) to ujira_worker;

-- As for reconcile_targets: the handover needs the new owner to hold CREATE on
-- the schema, so it holds it for the handover only.
grant create on schema ujira to ujira_fn_reconcile;
alter function ujira.webhook_dispatch_targets(uuid, uuid, integer) owner to ujira_fn_reconcile;
revoke create on schema ujira from ujira_fn_reconcile;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.webhook_dispatch_targets(uuid, uuid, integer);
drop policy webhook_dispatch_targets_read on ujira.webhook_dispatches;
revoke select (principal_id, project_id, status) on ujira.webhook_dispatches from ujira_fn_reconcile;

drop trigger signing_requests_webhook_event on ujira.signing_requests;
drop function ujira.signing_request_webhook_event();
drop trigger mandates_webhook_event on ujira.mandates;
drop function ujira.mandate_webhook_event();
drop trigger payouts_webhook_event on ujira.payouts;
drop function ujira.payout_webhook_event();
drop trigger outbox_events_fan_out on ujira.outbox_events;
drop function ujira.webhook_fan_out();

drop table ujira.webhook_dispatches;

revoke select, insert on ujira.webhook_deliveries from ujira_worker;
alter table ujira.webhook_deliveries drop column duration_ms;

revoke select on ujira.webhook_endpoints from ujira_worker;
revoke select (
  principal_id, project_id, id, url, secret_ref, event_types, status, created_at, updated_at
) on ujira.webhook_endpoints from ujira_app;
revoke insert (principal_id, project_id, id, url, secret_ref, event_types)
  on ujira.webhook_endpoints from ujira_app;
grant select, insert on ujira.webhook_endpoints to ujira_app;

drop trigger webhook_endpoints_guard on ujira.webhook_endpoints;
drop function ujira.webhook_endpoint_guard();
drop index ujira.webhook_endpoints_live_url;
alter table ujira.webhook_endpoints
  add constraint webhook_endpoints_url_per_project unique (principal_id, project_id, url);
alter table ujira.webhook_endpoints
  drop constraint webhook_endpoints_previous_secret_whole,
  drop constraint webhook_endpoints_secret_whole,
  drop column deleted_at,
  drop column previous_secret_expires_at,
  drop column previous_secret_nonce,
  drop column previous_secret_ciphertext,
  drop column previous_secret_ref,
  drop column secret_nonce,
  drop column secret_ciphertext;

reset role;
