-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Receipt seals: what lets someone outside UJIRA check a receipt, a blocked
-- one included, without having to trust these rows.
--
-- - A seal pins the SHA-256 of the receipt's canonical document as it was
--   when the receipt was issued, and the receipt key's signature over it. It
--   is written in the transaction that issues the receipt, and it is keyed by
--   the receipt, so an issue that runs twice seals once.
-- - Seals are gathered per project into batches. A batch is a Merkle tree
--   over its seals' document hashes; its root is signed with the receipt key
--   and then published on chain, which gives every seal in it a public time.
--   Each seal keeps its place in its batch and its path to the root, so a
--   receipt's whole proof is one read.
-- - Nothing is changed once written, except that a seal joins one batch
--   once, and a batch is published once and counts the attempts that failed.
--   A failed publication never touches a receipt or a payout.
-- - The worker's seal sweep finds the projects with work through one definer
--   function. It is owned by the reconcile role, the role behind the worker's
--   other sweep, which may read only the tenant ids and the columns that say
--   whether a seal is batched or a batch is published, and only on rows that
--   still have work. No new role is made, so this runs as the migrator.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.receipt_seal_batches (
  principal_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  root ujira.hash32 not null,
  -- A tree of up to 4096 leaves has a path of at most 12 steps.
  leaf_count bigint not null
    constraint receipt_seal_batches_leaf_count check (leaf_count between 1 and 4096),
  -- The key that signed the root, as the adapter names it.
  signer text not null
    constraint receipt_seal_batches_signer_format check (signer ~ '^[A-Za-z0-9:._-]{1,128}$'),
  signature bytea not null
    constraint receipt_seal_batches_signature_length check (octet_length(signature) = 64),
  network text
    constraint receipt_seal_batches_network_format
      check (network ~ '^[a-z][a-z0-9_]{0,31}:[a-z0-9_]{1,32}$'),
  published_tx ujira.hash32,
  published_at timestamptz,
  publish_attempts bigint not null default 0
    constraint receipt_seal_batches_attempts check (publish_attempts between 0 and 1000),
  created_at timestamptz not null default now(),
  constraint receipt_seal_batches_published_together check (
    (network is null) = (published_tx is null) and (published_tx is null) = (published_at is null)
  ),
  constraint receipt_seal_batches_tenant_key unique (principal_id, project_id, id),
  foreign key (principal_id, project_id) references ujira.projects (principal_id, id)
);

create index receipt_seal_batches_unpublished
  on ujira.receipt_seal_batches (principal_id, project_id, created_at)
  where published_tx is null;

create table ujira.receipt_seals (
  principal_id uuid not null,
  project_id uuid not null,
  receipt_id uuid not null,
  document_sha256 ujira.hash32 not null,
  document_format text not null
    constraint receipt_seals_format check (document_format ~ '^[a-z][a-z0-9_.]{0,63}$'),
  -- Both null when no receipt key was set when it was issued; its batch root
  -- is signed all the same.
  signer text
    constraint receipt_seals_signer_format check (signer ~ '^[A-Za-z0-9:._-]{1,128}$'),
  signature bytea
    constraint receipt_seals_signature_length check (octet_length(signature) = 64),
  batch_id uuid,
  leaf_index bigint
    constraint receipt_seals_leaf_index check (leaf_index between 0 and 4095),
  -- The path to the batch root: each step is L or R, the side the sibling is
  -- on, then the sibling's 64 hex digits. Empty for a batch of one.
  proof text
    constraint receipt_seals_proof_format
      check (proof ~ '^([LR][0-9a-f]{64}(,[LR][0-9a-f]{64}){0,11})?$'),
  created_at timestamptz not null default now(),
  constraint receipt_seals_signed_together check ((signer is null) = (signature is null)),
  constraint receipt_seals_batched_together check (
    (batch_id is null) = (leaf_index is null) and (leaf_index is null) = (proof is null)
  ),
  -- One seal per receipt: the key that makes a second issue a no op. The
  -- tenant leads it, so a seal for another tenant's receipt never meets that
  -- tenant's seal and fails the foreign key below instead.
  constraint receipt_seals_pkey primary key (principal_id, project_id, receipt_id),
  foreign key (principal_id, project_id, receipt_id)
    references ujira.receipts (principal_id, project_id, id),
  foreign key (principal_id, project_id, batch_id)
    references ujira.receipt_seal_batches (principal_id, project_id, id)
);

create index receipt_seals_unbatched
  on ujira.receipt_seals (principal_id, project_id, created_at, receipt_id)
  where batch_id is null;
create index receipt_seals_by_batch on ujira.receipt_seals (principal_id, project_id, batch_id)
  where batch_id is not null;

-- A seal is evidence, so what it says never moves: it may only join a batch,
-- and only once.
create function ujira.receipt_seal_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.batch_id is not null
     or row(new.principal_id, new.project_id, new.receipt_id, new.document_sha256,
            new.document_format, new.signer, new.signature, new.created_at)
        is distinct from
        row(old.principal_id, old.project_id, old.receipt_id, old.document_sha256,
            old.document_format, old.signer, old.signature, old.created_at) then
    raise exception using
      errcode = 'UJ002',
      message = 'a receipt seal joins one batch once and is otherwise never changed';
  end if;
  return new;
end
$fn$;

-- A batch is published once; until then only its count of failed attempts
-- moves, and only up.
create function ujira.receipt_seal_batch_guard() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.published_tx is not null
     or new.publish_attempts < old.publish_attempts
     or row(new.principal_id, new.project_id, new.id, new.root, new.leaf_count, new.signer,
            new.signature, new.created_at)
        is distinct from
        row(old.principal_id, old.project_id, old.id, old.root, old.leaf_count, old.signer,
            old.signature, old.created_at) then
    raise exception using
      errcode = 'UJ002',
      message = 'a receipt seal batch is published once and is otherwise never changed';
  end if;
  return new;
end
$fn$;

create trigger receipt_seals_guard before update on ujira.receipt_seals
  for each row execute function ujira.receipt_seal_guard();
create trigger receipt_seals_no_delete before delete on ujira.receipt_seals
  for each row execute function ujira.forbid_mutation();
create trigger receipt_seals_no_truncate before truncate on ujira.receipt_seals
  for each statement execute function ujira.forbid_mutation();
create trigger receipt_seal_batches_guard before update on ujira.receipt_seal_batches
  for each row execute function ujira.receipt_seal_batch_guard();
create trigger receipt_seal_batches_no_delete before delete on ujira.receipt_seal_batches
  for each row execute function ujira.forbid_mutation();
create trigger receipt_seal_batches_no_truncate before truncate on ujira.receipt_seal_batches
  for each statement execute function ujira.forbid_mutation();

select ujira.apply_tenant_policies('ujira.receipt_seal_batches');
select ujira.apply_tenant_policies('ujira.receipt_seals');

-- Everyone who reads receipts reads their seals. Only the worker writes them,
-- naming the columns a seal and a batch are written with, and moving only
-- what the triggers above let move.
grant select on ujira.receipt_seals, ujira.receipt_seal_batches
  to ujira_app, ujira_worker, ujira_reader;
grant insert (principal_id, project_id, receipt_id, document_sha256, document_format, signer, signature)
  on ujira.receipt_seals to ujira_worker;
grant update (batch_id, leaf_index, proof) on ujira.receipt_seals to ujira_worker;
grant insert (principal_id, project_id, root, leaf_count, signer, signature)
  on ujira.receipt_seal_batches to ujira_worker;
grant update (network, published_tx, published_at, publish_attempts)
  on ujira.receipt_seal_batches to ujira_worker;

-- What the sweep needs to find a project with work, and nothing else: the
-- tenant, and whether a row still waits, on the rows that do.
create policy receipt_seal_sweep_read on ujira.receipt_seals
  for select to ujira_fn_reconcile using (batch_id is null);
create policy receipt_seal_sweep_read on ujira.receipt_seal_batches
  for select to ujira_fn_reconcile using (published_tx is null);
grant select (principal_id, project_id, batch_id, created_at)
  on ujira.receipt_seals to ujira_fn_reconcile;
grant select (principal_id, project_id, published_tx, publish_attempts, created_at)
  on ujira.receipt_seal_batches to ujira_fn_reconcile;

-- The projects with seals not yet in a batch, or batches not yet published
-- and not yet given up on, longest waiting first. Tenant ids only.
create function ujira.receipt_seal_targets(p_max_attempts integer, p_limit integer)
  returns table (principal_id uuid, project_id uuid)
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if p_max_attempts is null or p_max_attempts not between 1 and 1000 then
    raise exception using errcode = '22023', message = 'p_max_attempts must be from 1 to 1000';
  end if;
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception using errcode = '22023', message = 'p_limit must be from 1 to 500';
  end if;
  return query
    select w.principal_id, w.project_id
      from (
        select s.principal_id, s.project_id, s.created_at
          from ujira.receipt_seals as s
         where s.batch_id is null
        union all
        select b.principal_id, b.project_id, b.created_at
          from ujira.receipt_seal_batches as b
         where b.published_tx is null and b.publish_attempts < p_max_attempts
      ) as w
     group by w.principal_id, w.project_id
     order by min(w.created_at), w.principal_id, w.project_id
     limit p_limit;
end
$fn$;

revoke all on function ujira.receipt_seal_targets(integer, integer) from public;
-- The sweep is a scheduled job, so it is the worker's alone.
grant execute on function ujira.receipt_seal_targets(integer, integer) to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_reconcile;
alter function ujira.receipt_seal_targets(integer, integer) owner to ujira_fn_reconcile;
revoke create on schema ujira from ujira_fn_reconcile;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ujira.receipt_seal_targets(integer, integer);
drop table ujira.receipt_seals;
drop table ujira.receipt_seal_batches;
drop function ujira.receipt_seal_batch_guard();
drop function ujira.receipt_seal_guard();

reset role;
