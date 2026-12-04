-- expand
-- bootstrap
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- A login for the nightly off site backup, ujira_backup, which reads every
-- row of every table and can change nothing.
--
-- Why not an existing login. Every tenant table forces row level security,
-- so even the owner role reads only what a policy lets it, and a dump that
-- ran under a policy it did not know about would leave rows out without an
-- error. The logins that can read everything are the migrator, through the
-- owner role, and Render's default user: both own the schema and can alter
-- or drop any of it, so their password in the backup job's secrets would be
-- the keys to the database, not to a copy of it. None of the logins has
-- BYPASSRLS, and Render's default user cannot grant it. So the backup gets
-- its own login with SELECT and nothing else, a read policy of its own on
-- every table with row level security, and a read only default, and the
-- backup refuses to start when any table would hide a row from it.
--
-- The job queue's tables are made by the worker and allow their owner
-- alone, so ujira_backup can see their definitions but not their rows. The
-- backup copies their definitions and not their jobs; after a restore the
-- reconcile sweep finds every payout no job is moving and queues it again.
--
-- The tenant policy template now adds the backup's read policy too, so a new
-- tenant table is covered the moment it is made. A table made another way
-- needs its own, and the grants test fails until it has one.
--
-- The password is set outside migrations, by the bootstrap login, as for the
-- other logins.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Shared by the server, so created only if missing and never dropped below.
do $roles$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'ujira_backup') then
    create role ujira_backup login noinherit nobypassrls;
  end if;
  -- Only when it needs it: Postgres 16 and later refuse any change to the
  -- attribute, even taking it away, from a login that does not hold it.
  if exists (
    select from pg_catalog.pg_roles where rolname = 'ujira_backup' and rolbypassrls
  ) then
    alter role ujira_backup nobypassrls;
  end if;
end
$roles$;

-- Read only by default, so a grant widened by mistake still writes nothing,
-- and a few connections at most: the dump uses one. Each only when the role
-- does not hold it yet: roles belong to the server, and a second change to a
-- role row another open transaction has changed, such as another database's
-- migration, fails with "tuple concurrently updated" rather than waiting.
do $limits$
begin
  if not exists (
    select from pg_catalog.pg_db_role_setting as s
     where s.setrole = 'ujira_backup'::regrole
       and s.setdatabase = 0
       and 'default_transaction_read_only=on' = any (s.setconfig)
  ) then
    alter role ujira_backup set default_transaction_read_only = on;
  end if;
  if (select rolconnlimit from pg_catalog.pg_roles where rolname = 'ujira_backup') <> 3 then
    alter role ujira_backup connection limit 3;
  end if;
end
$limits$;

set local role ujira_owner;

grant usage on schema ujira, ops, demo to ujira_backup;
grant select on all tables in schema ujira, ops, demo to ujira_backup;
grant select on all sequences in schema ujira, ops, demo to ujira_backup;
alter default privileges in schema ujira, ops, demo grant select on tables to ujira_backup;
alter default privileges in schema ujira, ops, demo grant select on sequences to ujira_backup;

do $policies$
declare
  target regclass;
begin
  for target in
    select c.oid::regclass
      from pg_catalog.pg_class as c
      join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
     where n.nspname in ('ujira', 'ops', 'demo')
       and c.relkind in ('r', 'p')
       and c.relrowsecurity
     order by 1
  loop
    execute format(
      'create policy backup_read on %s for select to ujira_backup using (true)',
      target
    );
  end loop;
end
$policies$;

create or replace function ujira.apply_tenant_policies(target regclass) returns void
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  own_tenant constant text :=
    'principal_id = ujira.current_principal_id() and project_id = ujira.current_project_id()';
begin
  execute format('alter table %s enable row level security', target);
  execute format('alter table %s force row level security', target);
  execute format(
    'create policy tenant_read on %s for select to ujira_app, ujira_worker, ujira_reader using ('
      || 'principal_id = ujira.current_principal_id() and '
      || '(ujira.project_scope_all() or project_id = ujira.current_project_id()))',
    target
  );
  execute format(
    'create policy tenant_insert on %s for insert to ujira_app, ujira_worker with check (%s)',
    target, own_tenant
  );
  execute format(
    'create policy tenant_update on %s for update to ujira_app, ujira_worker using (%s) with check (%s)',
    target, own_tenant, own_tenant
  );
  execute format(
    'create policy owner_all on %s for all to ujira_owner using (true) with check (true)',
    target
  );
  execute format(
    'create policy backup_read on %s for select to ujira_backup using (true)',
    target
  );
end
$fn$;

reset role;

-- The queue's schemas belong to the worker, so only the worker can grant on
-- them. As in the queue migration, the session must be able to act as it.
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

grant usage on schema graphile_worker, ujira_jobs to ujira_backup;
grant select on all tables in schema graphile_worker, ujira_jobs to ujira_backup;
grant select on all sequences in schema graphile_worker, ujira_jobs to ujira_backup;
alter default privileges in schema graphile_worker, ujira_jobs
  grant select on tables to ujira_backup;
alter default privileges in schema graphile_worker, ujira_jobs
  grant select on sequences to ujira_backup;

reset role;

-- The migration ledger, which the bootstrap login made and owns.
grant select on public.ujira_migrations to ujira_backup;
grant select on sequence public.ujira_migrations_id_seq to ujira_backup;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

revoke select on sequence public.ujira_migrations_id_seq from ujira_backup;
revoke select on public.ujira_migrations from ujira_backup;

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

alter default privileges in schema graphile_worker, ujira_jobs
  revoke select on sequences from ujira_backup;
alter default privileges in schema graphile_worker, ujira_jobs
  revoke select on tables from ujira_backup;
revoke select on all sequences in schema graphile_worker, ujira_jobs from ujira_backup;
revoke select on all tables in schema graphile_worker, ujira_jobs from ujira_backup;
revoke usage on schema graphile_worker, ujira_jobs from ujira_backup;

reset role;

set local role ujira_owner;

create or replace function ujira.apply_tenant_policies(target regclass) returns void
  language plpgsql
  set search_path = pg_catalog
as $fn$
declare
  own_tenant constant text :=
    'principal_id = ujira.current_principal_id() and project_id = ujira.current_project_id()';
begin
  execute format('alter table %s enable row level security', target);
  execute format('alter table %s force row level security', target);
  execute format(
    'create policy tenant_read on %s for select to ujira_app, ujira_worker, ujira_reader using ('
      || 'principal_id = ujira.current_principal_id() and '
      || '(ujira.project_scope_all() or project_id = ujira.current_project_id()))',
    target
  );
  execute format(
    'create policy tenant_insert on %s for insert to ujira_app, ujira_worker with check (%s)',
    target, own_tenant
  );
  execute format(
    'create policy tenant_update on %s for update to ujira_app, ujira_worker using (%s) with check (%s)',
    target, own_tenant, own_tenant
  );
  execute format(
    'create policy owner_all on %s for all to ujira_owner using (true) with check (true)',
    target
  );
end
$fn$;

do $policies$
declare
  target regclass;
begin
  for target in
    select p.polrelid::regclass
      from pg_catalog.pg_policy as p
     where p.polname = 'backup_read'
     order by 1
  loop
    execute format('drop policy backup_read on %s', target);
  end loop;
end
$policies$;

alter default privileges in schema ujira, ops, demo revoke select on sequences from ujira_backup;
alter default privileges in schema ujira, ops, demo revoke select on tables from ujira_backup;
revoke select on all sequences in schema ujira, ops, demo from ujira_backup;
revoke select on all tables in schema ujira, ops, demo from ujira_backup;
revoke usage on schema ujira, ops, demo from ujira_backup;

reset role;

-- The role and its settings stay: roles are shared by every database on the
-- server, and another one may still use it.
