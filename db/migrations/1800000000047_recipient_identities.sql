-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- What an identity provider told us about a recipient, and the provider
-- deliveries already applied. Self is the only provider. UJIRA starts a
-- session, the recipient proves who they are in Self, and Self posts a signed
-- result. Only references, statuses and digests land here: never a document,
-- a proof or a personal value. The nullifier, which names one person to Self,
-- is kept only as an HMAC under a key outside the database, so two recipients
-- of one principal can be told apart from one person without the row saying
-- who that person is.
--
-- Self sends no tenant. Its result names the identity row by id, so one
-- security definer function, owned by the role that already finds the tenant
-- behind a token, turns that id into its tenant and nothing more. Everything
-- after runs as the app under the tenant policies.
--
-- A delivery is recorded in the same transaction as the change it makes, and
-- its key is unique, so a retried delivery finds its key taken and changes
-- nothing. Deliveries are history and are never changed or removed.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.recipient_identities (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null,
  provider text not null
    constraint recipient_identities_provider check (provider in ('self')),
  status text not null default 'pending'
    constraint recipient_identities_status check (status in ('pending', 'verified', 'rejected')),
  assurance text not null default 'none'
    constraint recipient_identities_assurance check (assurance in ('none', 'document_zk')),
  -- When a verified result stops counting.
  expires_at timestamptz,
  -- The provider's id for the verification that produced the last result.
  provider_ref text
    constraint recipient_identities_provider_ref_format check (provider_ref ~ '^[A-Za-z0-9_-]{1,128}$'),
  -- The provider's own word for that result, kept for support and never branched on.
  provider_status text
    constraint recipient_identities_provider_status
      check (provider_status in ('valid', 'invalid', 'error', 'expired')),
  -- The provider flow and version that produced it.
  flow_ref text
    constraint recipient_identities_flow_ref_format check (flow_ref ~ '^[A-Za-z0-9_.@-]{1,200}$'),
  nullifier_hmac ujira.hash32,
  -- The open session the recipient was sent to, handed back until it lapses.
  -- Its page carries no personal data.
  pending_session_id text
    constraint recipient_identities_session_id_format
      check (pending_session_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  pending_session_url text
    constraint recipient_identities_session_url_format
      check (char_length(pending_session_url) <= 2048 and pending_session_url ~ '^https://[^[:space:]]+$'),
  pending_session_expires_at timestamptz,
  -- A code from this list, never a provider's message.
  failure_reason text
    constraint recipient_identities_failure_reason check (
      failure_reason in (
        'invalid',
        'session_expired',
        'provider_error',
        'provider_unavailable',
        'duplicate_person'
      )
    ),
  raw_sha256 ujira.hash32,
  -- When the provider completed the result applied last, so an older one that
  -- arrives late changes nothing.
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint recipient_identities_session_whole check (
    (pending_session_id is null) = (pending_session_url is null)
    and (pending_session_id is null) = (pending_session_expires_at is null)
  ),
  -- Verified means a document proof, for a person, until a set time.
  constraint recipient_identities_verified_whole check (
    status <> 'verified'
    or (assurance = 'document_zk' and nullifier_hmac is not null and expires_at is not null)
  ),
  constraint recipient_identities_per_provider
    unique (principal_id, project_id, recipient_id, provider),
  constraint recipient_identities_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, recipient_id)
    references ujira.recipients (principal_id, project_id, id)
);

-- One verified person per principal, across all of the principal's projects.
-- The table is new and empty, so the index is built inside this transaction.
create unique index recipient_identities_verified_nullifier
  on ujira.recipient_identities (principal_id, nullifier_hmac)
  where status = 'verified';

create trigger recipient_identities_touch before update on ujira.recipient_identities
  for each row execute function ujira.touch();

create table ujira.identity_provider_events (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  identity_id uuid not null,
  provider text not null
    constraint identity_provider_events_provider check (provider in ('self')),
  -- The provider environment and flow the delivery came from.
  provider_account text not null
    constraint identity_provider_events_account_format
      check (provider_account ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  event_key text not null
    constraint identity_provider_events_key_format check (event_key ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  raw_sha256 ujira.hash32 not null,
  received_at timestamptz not null default now(),
  -- Across every tenant: the key is the provider's own and names one result,
  -- and only a delivery with a valid signature ever reaches this table.
  constraint identity_provider_events_key unique (provider, provider_account, event_key),
  constraint identity_provider_events_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id, identity_id)
    references ujira.recipient_identities (principal_id, project_id, id)
);

create index identity_provider_events_by_identity
  on ujira.identity_provider_events (principal_id, project_id, identity_id);

create trigger identity_provider_events_append_only
  before update or delete on ujira.identity_provider_events
  for each row execute function ujira.forbid_mutation();

select ujira.apply_tenant_policies('ujira.recipient_identities');
select ujira.apply_tenant_policies('ujira.identity_provider_events');

-- What identifies a row, its tenant, its recipient and its provider, never
-- changes; only the result does.
grant select, insert on ujira.recipient_identities to ujira_app;
grant update (
  status,
  assurance,
  expires_at,
  provider_ref,
  provider_status,
  flow_ref,
  nullifier_hmac,
  pending_session_id,
  pending_session_url,
  pending_session_expires_at,
  failure_reason,
  raw_sha256,
  last_checked_at
) on ujira.recipient_identities to ujira_app;
grant select, insert on ujira.identity_provider_events to ujira_app;

-- What the lookup needs, and nothing else.
create policy identity_resolve on ujira.recipient_identities
  for select to ujira_fn_tokens using (true);
grant select (id, principal_id, project_id, provider) on ujira.recipient_identities
  to ujira_fn_tokens;

-- The tenant of a Self identity row, whatever it is, or no row. The argument
-- is not named after the column, which would win over it inside the query.
create function ujira.recipient_identity_resolve(identity uuid)
  returns table (principal_id uuid, project_id uuid)
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select i.principal_id, i.project_id
    from ujira.recipient_identities as i
   where i.id = identity
     and i.provider = 'self'
$fn$;

revoke all on function ujira.recipient_identity_resolve(uuid) from public;
grant execute on function ujira.recipient_identity_resolve(uuid) to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_tokens;
alter function ujira.recipient_identity_resolve(uuid) owner to ujira_fn_tokens;
revoke create on schema ujira from ujira_fn_tokens;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.recipient_identity_resolve(uuid);
drop table ujira.identity_provider_events;
drop table ujira.recipient_identities;

reset role;
