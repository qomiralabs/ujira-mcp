-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- When the newest off site backup was stored, so the service's deep health
-- check can say whether the nightly backup is keeping up.
--
-- The backup runs in GitHub Actions and writes only to the bucket, so the
-- service has no other way to know. The backup job records each backup it
-- stored, as ujira_backup, through one function, and the app reads the newest
-- time through another. Neither login gets a right on the table itself: the
-- backup login stays without any table write, and can only add a row timed by
-- the server, so it cannot date a backup into the future or the past. The
-- worst a leaked backup password does here is add a row that makes a missing
-- backup look fresh for a day, next to reading the whole database, which it
-- already can.
--
-- Nothing here names the bucket, a key or a credential: a row is a time and
-- a size. Rows older than 90 days are removed as each new one is added, so
-- the table stays at about 90 rows without a prune job.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ops.backup_completions (
  id bigint generated always as identity primary key,
  completed_at timestamptz not null default now(),
  bytes bigint not null constraint backup_completions_bytes_positive check (bytes > 0)
);

create index backup_completions_completed_at on ops.backup_completions (completed_at);

create trigger backup_completions_append_only before update on ops.backup_completions
  for each row execute function ujira.forbid_mutation();

grant select, insert, delete on ops.backup_completions to ujira_ops;

-- The time comes from the server, so the caller cannot date a backup.
create function ops.record_backup_completion(dump_bytes bigint) returns void
  language sql
  security definer
  set search_path = pg_catalog
as $fn$
  delete from ops.backup_completions where completed_at < now() - interval '90 days';
  insert into ops.backup_completions (bytes) values (dump_bytes);
$fn$;

-- Null before the first backup is recorded.
create function ops.newest_backup_completion() returns timestamptz
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select max(completed_at) from ops.backup_completions
$fn$;

revoke all on function ops.record_backup_completion(bigint) from public;
revoke all on function ops.newest_backup_completion() from public;
grant execute on function ops.record_backup_completion(bigint) to ujira_backup;
grant execute on function ops.newest_backup_completion() to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ops to ujira_ops;
alter function ops.record_backup_completion(bigint) owner to ujira_ops;
alter function ops.newest_backup_completion() owner to ujira_ops;
revoke create on schema ops from ujira_ops;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop function ops.newest_backup_completion();
drop function ops.record_backup_completion(bigint);
drop table ops.backup_completions;

reset role;
