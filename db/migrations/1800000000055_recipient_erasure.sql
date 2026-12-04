-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Erasing what we hold about a recipient as a person, while the money records
-- that name them stay whole and can still be checked against the chain.
--
-- Erasure is done in place, in one transaction. The label becomes a marker
-- made from the recipient's own id, the email row goes, destinations no payout
-- ever used go with their wallet challenges, open invite links are revoked,
-- identity checks keep their outcome and lose every link to the person,
-- and recipient_erasures gets one row saying who asked and when, holding
-- nothing the erasure removed. A destination a payout did use stays: it is in
-- the leg, the receipt is checked against it, and the public chain holds it
-- whatever we do, so dropping our copy would only make the receipt
-- uncheckable.
--
-- One row per recipient, so asking twice erases once. An erased recipient is
-- suspended and never changes again, and takes no new personal data, which
-- the triggers below enforce for any caller, not just the erasure code.
--
-- A backup taken before an erasure still holds the data. The ledger is what a
-- restore replays: its rows carry ids and times only, so they can be kept
-- outside the database and applied again to a restored copy. The worker reads
-- it across tenants through one definer function owned by the retention role,
-- which sees those columns and nothing else.
--
-- A signing request that was never signed holds the destinations it would
-- have allowed. Thirty days after it lapses nobody can use it, so the worker
-- prunes it through a second function of the same role.
--
-- No role is created, so this runs as the migrator.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

-- Null until erased. No default, so adding it rewrites nothing.
alter table ujira.recipients add column erased_at timestamptz;

create table ujira.recipient_erasures (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null,
  -- principal: someone acting for the tenant, with a session or an API key.
  -- operator: UJIRA staff, on a request that reached us directly.
  -- restore: applied again to a restored copy, from the ledger of the first.
  requested_by text not null
    constraint recipient_erasures_requested_by
      check (requested_by in ('principal', 'operator', 'restore')),
  -- A member's or a token's id, never who they are. Null for the system.
  actor_kind text not null
    constraint recipient_erasures_actor_kind check (actor_kind in ('member', 'token', 'system')),
  actor_id uuid,
  erased_at timestamptz not null default now(),
  constraint recipient_erasures_actor_whole check ((actor_kind = 'system') = (actor_id is null)),
  constraint recipient_erasures_once unique (principal_id, project_id, recipient_id),
  constraint recipient_erasures_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, recipient_id)
    references ujira.recipients (principal_id, project_id, id)
);

-- The order the ledger is read in across tenants.
create index recipient_erasures_ledger on ujira.recipient_erasures (erased_at, id);

create trigger recipient_erasures_append_only before update or delete on ujira.recipient_erasures
  for each row execute function ujira.forbid_mutation();
create trigger recipient_erasures_no_truncate before truncate on ujira.recipient_erasures
  for each statement execute function ujira.forbid_mutation();

-- Setting erased_at is the whole request: the label, the status and the time
-- are written here, so no caller can leave a name behind or pick the time.
-- Once set, nothing on the row moves again.
create function ujira.recipient_erasure_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.erased_at is not null then
    if new.label is distinct from old.label
       or new.label_ciphertext is distinct from old.label_ciphertext
       or new.label_hash is distinct from old.label_hash
       or new.status is distinct from old.status
       or new.erased_at is distinct from old.erased_at then
      raise exception using
        errcode = 'UJ017',
        message = 'an erased recipient is not changed again';
    end if;
    return new;
  end if;
  if new.erased_at is not null then
    new.erased_at := now();
    -- The marker is not personal, so it is kept plain, and the sealed label
    -- and its keyed hash go with what they named.
    new.label := 'erased:' || new.id::text;
    new.label_ciphertext := null;
    new.label_nonce := null;
    new.label_hash := null;
    new.label_key_version := null;
    new.status := 'suspended';
  end if;
  return new;
end
$fn$;

-- Named to sort before recipients_status, so the status machine sees the
-- suspension this writes.
create trigger recipients_erase before update on ujira.recipients
  for each row execute function ujira.recipient_erasure_guard();

-- An erasure and its ledger row are one fact. Checked at commit, so either
-- may be written first.
create function ujira.recipient_erasure_recorded() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if tg_table_name = 'recipients' then
    if new.erased_at is not null and not exists (
      select 1
        from ujira.recipient_erasures as e
       where e.principal_id = new.principal_id
         and e.project_id = new.project_id
         and e.recipient_id = new.id
    ) then
      raise exception using
        errcode = 'UJ017',
        message = 'a recipient is erased only with its row in recipient_erasures';
    end if;
  elsif not exists (
    select 1
      from ujira.recipients as r
     where r.principal_id = new.principal_id
       and r.project_id = new.project_id
       and r.id = new.recipient_id
       and r.erased_at is not null
  ) then
    raise exception using
      errcode = 'UJ017',
      message = 'an erasure is recorded only for a recipient it erased';
  end if;
  return null;
end
$fn$;

create constraint trigger recipients_erasure_recorded after update of erased_at
  on ujira.recipients
  deferrable initially deferred
  for each row execute function ujira.recipient_erasure_recorded();
create constraint trigger recipient_erasures_erased after insert on ujira.recipient_erasures
  deferrable initially deferred
  for each row execute function ujira.recipient_erasure_recorded();

-- Nothing personal is stored again for a recipient that was erased.
create function ujira.refuse_erased_recipient() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if exists (
    select 1
      from ujira.recipients as r
     where r.principal_id = new.principal_id
       and r.project_id = new.project_id
       and r.id = new.recipient_id
       and r.erased_at is not null
  ) then
    raise exception using
      errcode = 'UJ017',
      message = 'an erased recipient takes no new personal data';
  end if;
  return new;
end
$fn$;

create trigger recipient_pii_refuse_erased before insert or update on ujira.recipient_pii
  for each row execute function ujira.refuse_erased_recipient();
create trigger payout_methods_refuse_erased before insert on ujira.payout_methods
  for each row execute function ujira.refuse_erased_recipient();
create trigger embed_sessions_refuse_erased before insert on ujira.embed_sessions
  for each row execute function ujira.refuse_erased_recipient();

-- An identity row of an erased recipient keeps no link to the person: not the
-- provider's references, not the keyed hash of who they are, not the session
-- they were sent to. A verification result that arrives after the erasure is
-- written the same way, so a late delivery from the provider is taken and
-- leaves nothing behind, rather than failing and being sent again and again.
-- The provider's delivery log keeps its key and the digest of the delivery,
-- which is how a repeated delivery is told apart, and nothing personal.
create function ujira.blank_erased_identity() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if exists (
    select 1
      from ujira.recipients as r
     where r.principal_id = new.principal_id
       and r.project_id = new.project_id
       and r.id = new.recipient_id
       and r.erased_at is not null
  ) then
    new.status := 'rejected';
    new.assurance := 'none';
    new.expires_at := null;
    new.provider_ref := null;
    new.provider_status := null;
    new.flow_ref := null;
    new.nullifier_hmac := null;
    new.pending_session_id := null;
    new.pending_session_url := null;
    new.pending_session_expires_at := null;
    new.failure_reason := null;
    new.raw_sha256 := null;
  end if;
  return new;
end
$fn$;

create trigger recipient_identities_blank_erased
  before insert or update on ujira.recipient_identities
  for each row execute function ujira.blank_erased_identity();

select ujira.apply_tenant_policies('ujira.recipient_erasures');

-- The insert names no time and no id: the database stamps both.
grant select on ujira.recipient_erasures to ujira_app, ujira_reader;
grant insert (principal_id, project_id, recipient_id, requested_by, actor_kind, actor_id)
  on ujira.recipient_erasures to ujira_app;

grant update (erased_at) on ujira.recipients to ujira_app;

-- Deletes reach only rows of a recipient already erased in this tenant, so a
-- bug elsewhere in the app cannot use them to remove a live recipient's data.
grant delete on ujira.recipient_pii to ujira_app;
create policy erasure_delete on ujira.recipient_pii for delete to ujira_app
  using (
    principal_id = ujira.current_principal_id()
    and project_id = ujira.current_project_id()
    and exists (
      select 1
        from ujira.recipients as r
       where r.principal_id = recipient_pii.principal_id
         and r.project_id = recipient_pii.project_id
         and r.id = recipient_pii.recipient_id
         and r.erased_at is not null
    )
  );

-- A method a leg names cannot go: the leg's foreign key refuses it.
grant delete on ujira.payout_methods to ujira_app;
create policy erasure_delete on ujira.payout_methods for delete to ujira_app
  using (
    principal_id = ujira.current_principal_id()
    and project_id = ujira.current_project_id()
    and exists (
      select 1
        from ujira.recipients as r
       where r.principal_id = payout_methods.principal_id
         and r.project_id = payout_methods.project_id
         and r.id = payout_methods.recipient_id
         and r.erased_at is not null
    )
  );

grant delete on ujira.wallet_challenges to ujira_app;
create policy erasure_delete on ujira.wallet_challenges for delete to ujira_app
  using (
    principal_id = ujira.current_principal_id()
    and project_id = ujira.current_project_id()
    and exists (
      select 1
        from ujira.payout_methods as m
        join ujira.recipients as r
          on r.principal_id = m.principal_id
         and r.project_id = m.project_id
         and r.id = m.recipient_id
       where m.principal_id = wallet_challenges.principal_id
         and m.project_id = wallet_challenges.project_id
         and m.id = wallet_challenges.payout_method_id
         and r.erased_at is not null
    )
  );

-- A request nobody signed can always be prepared again, so dropping one costs
-- nothing. The erasure drops those that name a destination it removed; one
-- that was signed is a record of what the principal allowed and stays.
grant delete on ujira.signing_requests to ujira_app;
create policy erasure_delete on ujira.signing_requests for delete to ujira_app
  using (
    principal_id = ujira.current_principal_id()
    and project_id = ujira.current_project_id()
    and submitted_at is null
  );

-- Erasing is an administrative action like any other, so it is in the
-- hash chained log too. Validated here rather than in a migration of its own:
-- the log holds a few thousand rows, which the check reads in milliseconds
-- under the lock the drop already holds, and every row the earlier list
-- allowed is still allowed.
-- squawk-ignore ban-drop-constraint
alter table ujira.audit_log drop constraint audit_log_action_known;
alter table ujira.audit_log
  -- squawk-ignore constraint-missing-not-valid
  add constraint audit_log_action_known check (
    action in (
      'session.signed_in',
      'session.signed_out',
      'session.stepped_up',
      'member.invited',
      'member.added',
      'member.removed',
      'member.role_changed',
      'api_key.created',
      'api_key.rotated',
      'api_key.revoked',
      'webhook.endpoint_created',
      'webhook.endpoint_updated',
      'webhook.endpoint_deleted',
      'webhook.secret_rotated',
      'export.requested',
      'export.downloaded',
      'identity.verification_started',
      'identity.verification_completed',
      'identity.verification_revoked',
      'identity.pii_viewed',
      'principal.created',
      'principal.reporting_time_zone_changed',
      'project.created',
      'project.routing_settings_changed',
      'project.payout_minimums_changed',
      'project.cashout_bearer_changed',
      'fee_terms.recorded',
      'recipient.erased'
    )
  );

-- The ledger across tenants, oldest first, a page at a time: ids and times,
-- which is all a restore needs to apply it again.
create policy erasure_ledger_read on ujira.recipient_erasures for select to ujira_retention
  using (true);
grant select (principal_id, project_id, id, recipient_id, erased_at)
  on ujira.recipient_erasures to ujira_retention;

create function ujira.recipient_erasure_ledger(
  after_erased_at timestamptz,
  after_id uuid,
  batch_size integer
) returns table (
  principal_id uuid,
  project_id uuid,
  erasure_id uuid,
  recipient_id uuid,
  erased_at timestamptz
)
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if batch_size is null or batch_size < 1 or batch_size > 1000 then
    raise exception using errcode = '22023', message = 'a page is from 1 to 1000 rows';
  end if;
  if (after_erased_at is null) <> (after_id is null) then
    raise exception using errcode = '22023', message = 'a page starts after both a time and an id, or neither';
  end if;
  -- Ordered by the millisecond, the finest time a caller's clock keeps, so a
  -- page that starts after the time a caller was handed back never repeats
  -- the row it ended on.
  return query
    select e.principal_id, e.project_id, e.id, e.recipient_id, e.erased_at
      from ujira.recipient_erasures as e
     where after_erased_at is null
        or (date_trunc('milliseconds', e.erased_at), e.id) > (after_erased_at, after_id)
     order by date_trunc('milliseconds', e.erased_at), e.id
     limit batch_size;
end
$fn$;

revoke all on function ujira.recipient_erasure_ledger(timestamptz, uuid, integer) from public;
grant execute on function ujira.recipient_erasure_ledger(timestamptz, uuid, integer) to ujira_worker;

-- Signing requests that were never signed and lapsed thirty days ago. There
-- is no index on age: the table holds a handful of rows per mandate change,
-- and an index cannot be built without a lock on a live table from here.
create policy retention_read on ujira.signing_requests for select to ujira_retention
  using (submitted_at is null and expires_at < now() - interval '30 days');
create policy retention_delete on ujira.signing_requests for delete to ujira_retention
  using (submitted_at is null and expires_at < now() - interval '30 days');
grant select (id, submitted_at, expires_at), delete on ujira.signing_requests to ujira_retention;

create function ujira.signing_requests_delete_lapsed(batch_size integer)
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
  delete from ujira.signing_requests as s
   where s.id in (
     select l.id
       from ujira.signing_requests as l
      where l.submitted_at is null
        and l.expires_at < now() - interval '30 days'
      order by l.expires_at
      limit batch_size
   );
  get diagnostics removed = row_count;
  return removed;
end
$fn$;

revoke all on function ujira.signing_requests_delete_lapsed(integer) from public;
grant execute on function ujira.signing_requests_delete_lapsed(integer) to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_retention;
alter function ujira.recipient_erasure_ledger(timestamptz, uuid, integer) owner to ujira_retention;
alter function ujira.signing_requests_delete_lapsed(integer) owner to ujira_retention;
revoke create on schema ujira from ujira_retention;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.signing_requests_delete_lapsed(integer);
revoke select (id, submitted_at, expires_at), delete on ujira.signing_requests from ujira_retention;
drop policy retention_delete on ujira.signing_requests;
drop policy retention_read on ujira.signing_requests;

drop function ujira.recipient_erasure_ledger(timestamptz, uuid, integer);

-- Back to the earlier catalog. A recipient.erased row stops the rollback,
-- which is the right answer: the log is append only, and those rows cannot be
-- explained away.
alter table ujira.audit_log drop constraint audit_log_action_known;
alter table ujira.audit_log
  add constraint audit_log_action_known check (
    action in (
      'session.signed_in',
      'session.signed_out',
      'session.stepped_up',
      'member.invited',
      'member.added',
      'member.removed',
      'member.role_changed',
      'api_key.created',
      'api_key.rotated',
      'api_key.revoked',
      'webhook.endpoint_created',
      'webhook.endpoint_updated',
      'webhook.endpoint_deleted',
      'webhook.secret_rotated',
      'export.requested',
      'export.downloaded',
      'identity.verification_started',
      'identity.verification_completed',
      'identity.verification_revoked',
      'identity.pii_viewed',
      'principal.created',
      'principal.reporting_time_zone_changed',
      'project.created',
      'project.routing_settings_changed',
      'project.payout_minimums_changed',
      'project.cashout_bearer_changed',
      'fee_terms.recorded'
    )
  );

drop policy erasure_delete on ujira.signing_requests;
revoke delete on ujira.signing_requests from ujira_app;
drop policy erasure_delete on ujira.wallet_challenges;
revoke delete on ujira.wallet_challenges from ujira_app;
drop policy erasure_delete on ujira.payout_methods;
revoke delete on ujira.payout_methods from ujira_app;
drop policy erasure_delete on ujira.recipient_pii;
revoke delete on ujira.recipient_pii from ujira_app;

drop trigger recipient_identities_blank_erased on ujira.recipient_identities;
drop function ujira.blank_erased_identity();
drop trigger embed_sessions_refuse_erased on ujira.embed_sessions;
drop trigger payout_methods_refuse_erased on ujira.payout_methods;
drop trigger recipient_pii_refuse_erased on ujira.recipient_pii;
drop function ujira.refuse_erased_recipient();

drop trigger recipients_erasure_recorded on ujira.recipients;
drop trigger recipients_erase on ujira.recipients;
drop table ujira.recipient_erasures;
drop function ujira.recipient_erasure_recorded();
drop function ujira.recipient_erasure_guard();

alter table ujira.recipients drop column erased_at;

reset role;
