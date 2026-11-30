-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- What the worker's scheduled prunes still lacked: a way to remove expired
-- idempotency keys, refilled rate limit buckets and old security events.
--
-- - Idempotency keys and rate limit buckets each get one definer function,
--   owned by the retention role. Its policies already let it see and delete
--   only rows past their window, and only the columns that find them, so the
--   function cannot reach a live row even if its own condition were wrong.
-- - The security events prune already exists, but only the retention role,
--   which cannot log in, could call it. The worker runs the schedule, so the
--   worker may call it too.
--
-- Every prune removes one batch and says how many, so a job can call again
-- until none are left, without one long delete holding locks. Only the worker
-- may call them.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- The owner hands functions to the retention role, so it must be able to act
-- as it, as with every other definer role.
grant ujira_retention to ujira_owner;

set local role ujira_owner;

-- A bucket stores no capacity or refill rate, so how long one takes to refill
-- is not known here. A bucket left alone for two days is full under any limit
-- the server allows (at most 100000 tokens, refilling at 1 a second or more,
-- is under 28 hours), and a full bucket behaves exactly like a missing one,
-- which the next request recreates full. Removing it changes no answer.
create policy retention_read on ujira.rate_limit_buckets for select to ujira_retention
  using (refilled_at < now() - interval '2 days');
create policy retention_delete on ujira.rate_limit_buckets for delete to ujira_retention
  using (refilled_at < now() - interval '2 days');
grant select (bucket_key, refilled_at), delete on ujira.rate_limit_buckets to ujira_retention;

-- Removes one batch of keys whose answer has lapsed, which already count as
-- gone. The outer condition is checked again on each row as it is deleted, so
-- a key a retry took over in the meantime stays.
create function ujira.idempotency_keys_delete_expired(batch_size integer)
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
  delete from ujira.idempotency_keys as k
   where k.expires_at < now()
     and k.id in (
       select l.id
         from ujira.idempotency_keys as l
        where l.expires_at < now()
        order by l.expires_at
        limit batch_size
     );
  get diagnostics removed = row_count;
  return removed;
end
$fn$;

-- Removes one batch of buckets no request has touched for two days. Every
-- request moves refilled_at, so an index on it would cost every request a
-- write; the prune reads the table instead, taking the first rows it finds
-- in no order, since any of them may go. The outer condition is checked again
-- on each row, so a bucket a request refilled in the meantime stays.
create function ujira.rate_limit_buckets_delete_refilled(batch_size integer)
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
  delete from ujira.rate_limit_buckets as b
   where b.refilled_at < now() - interval '2 days'
     and b.bucket_key in (
       select l.bucket_key
         from ujira.rate_limit_buckets as l
        where l.refilled_at < now() - interval '2 days'
        limit batch_size
     );
  get diagnostics removed = row_count;
  return removed;
end
$fn$;

revoke all on function ujira.idempotency_keys_delete_expired(integer) from public;
revoke all on function ujira.rate_limit_buckets_delete_refilled(integer) from public;
-- Pruning is a scheduled job, so it is the worker's alone.
grant execute on function
  ujira.idempotency_keys_delete_expired(integer),
  ujira.rate_limit_buckets_delete_refilled(integer)
  to ujira_worker;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_retention;
alter function ujira.idempotency_keys_delete_expired(integer) owner to ujira_retention;
alter function ujira.rate_limit_buckets_delete_refilled(integer) owner to ujira_retention;
revoke create on schema ujira from ujira_retention;

grant usage on schema ops to ujira_worker;

reset role;

-- The function's owner grants on it. The session becomes it through
-- ujira_owner, which holds it with SET from the security events migration. On
-- Postgres 16 and later a bootstrap login that created the role holds it with
-- ADMIN alone, which could not become it directly.
set local role ujira_ops;

grant execute on function ops.delete_expired_security_events(integer) to ujira_worker;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_ops;

revoke execute on function ops.delete_expired_security_events(integer) from ujira_worker;

reset role;

set local role ujira_owner;

revoke usage on schema ops from ujira_worker;
drop function ujira.rate_limit_buckets_delete_refilled(integer);
drop function ujira.idempotency_keys_delete_expired(integer);
revoke select (bucket_key, refilled_at), delete on ujira.rate_limit_buckets from ujira_retention;
drop policy retention_delete on ujira.rate_limit_buckets;
drop policy retention_read on ujira.rate_limit_buckets;

-- The owner's membership of the retention role stays: roles are shared by
-- every database on the server, and another one may still hand functions to it.
reset role;
