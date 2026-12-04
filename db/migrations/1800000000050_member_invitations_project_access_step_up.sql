-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- Members beyond the owner: invitations, the projects a member below admin
-- may open, a principal that always keeps an owner, and a fresh wallet
-- signature before the changes that decide who may act.
--
-- Project access. An owner or an admin reaches every project of the
-- principal. Anyone below reaches only the projects listed for them in
-- member_projects, so an empty list means no project, and a project made
-- later is not theirs until someone grants it. The session functions read the
-- list on every request, so taking a project away ends the access on the next
-- request. The list is written only through definer functions, because a
-- member's projects span the principal while a tenant transaction writes one
-- project. Members below admin who exist already keep every project their
-- principal has today, so nobody loses access by this migration.
--
-- Invitations. One belongs to the principal and names a wallet, a role and,
-- below admin, the projects. Its secret is 32 random bytes the inviter hands
-- over once; only the secret's SHA-256 is kept. Accepting runs in one definer
-- function bound to the caller's live session: the invitation must be live,
-- unexpired and unused, the session's wallet must be the one invited, and the
-- inviter must still be able to grant that role, so an invitation outlives
-- neither its lapse nor the rights of whoever sent it. Accepting spends it.
--
-- The last owner. A trigger refuses any change that leaves a principal with
-- no active owner. It takes a lock per principal before it counts, so two
-- owners demoting each other at once are counted one after the other and the
-- second is refused.
--
-- Step up. A session records when its holder last signed a fresh challenge
-- with their wallet. The changes above ask for one in the last few minutes;
-- the window is the caller's, counted by the database clock.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table ujira.member_projects (
  principal_id uuid not null,
  project_id uuid not null,
  member_id uuid not null,
  -- Who granted it. Null for access that predates the list.
  granted_by uuid,
  created_at timestamptz not null default now(),
  primary key (principal_id, project_id, member_id),
  constraint member_projects_project
    foreign key (principal_id, project_id) references ujira.projects (principal_id, id),
  constraint member_projects_member
    foreign key (principal_id, member_id) references ujira.principal_members (principal_id, member_id),
  constraint member_projects_granted_by
    foreign key (principal_id, granted_by) references ujira.principal_members (principal_id, member_id)
);

create index member_projects_by_member on ujira.member_projects (principal_id, member_id);

select ujira.apply_tenant_policies('ujira.member_projects');

-- Everyone below admin keeps what they could open before the list existed.
insert into ujira.member_projects (principal_id, project_id, member_id)
select pm.principal_id, p.id, pm.member_id
  from ujira.principal_members as pm
  join ujira.projects as p on p.principal_id = pm.principal_id
 where pm.role not in ('owner', 'admin')
   and pm.status <> 'removed';

create table ujira.member_invitations (
  principal_id uuid not null references ujira.principals (id),
  id uuid primary key default gen_random_uuid(),
  -- The project the invitation was sent from, where its audit rows land. The
  -- insert policy ties it to the transaction's project.
  project_id uuid not null,
  wallet_address text not null
    constraint member_invitations_wallet_address_format
      check (wallet_address ~ '^[A-Za-z0-9]{1,128}$'),
  role text not null
    constraint member_invitations_role check (role in ('owner', 'admin', 'developer', 'viewer')),
  -- The projects a member below admin will open. Owners and admins open every
  -- project, so their invitations list none.
  project_ids uuid[] not null default '{}'
    constraint member_invitations_project_ids_bounded check (cardinality(project_ids) <= 1000),
  -- SHA-256 of the secret in the link. The secret itself is never stored.
  token_sha256 ujira.hash32 not null,
  invited_by uuid not null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_member_id uuid,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  constraint member_invitations_token_sha256_key unique (token_sha256),
  constraint member_invitations_tenant_key unique (principal_id, id),
  constraint member_invitations_projects_below_admin
    check (role not in ('owner', 'admin') or cardinality(project_ids) = 0),
  -- A week at most, whatever a caller asks for.
  constraint member_invitations_lifetime
    check (expires_at > created_at and expires_at <= created_at + interval '7 days'),
  constraint member_invitations_accepted_whole
    check ((accepted_at is null) = (accepted_member_id is null)),
  constraint member_invitations_settled_once check (accepted_at is null or revoked_at is null),
  constraint member_invitations_inviter
    foreign key (principal_id, invited_by) references ujira.principal_members (principal_id, member_id),
  constraint member_invitations_accepted_member
    foreign key (principal_id, accepted_member_id)
    references ujira.principal_members (principal_id, member_id)
);

create index member_invitations_pending
  on ujira.member_invitations (principal_id, wallet_address)
  where accepted_at is null and revoked_at is null;
create index member_invitations_by_principal on ujira.member_invitations (principal_id, created_at);

-- Accepting and revoking each happen once, and neither can be undone, or a
-- spent invitation could be used again.
create function ujira.keep_member_invitation_settled() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if (old.accepted_at is not null or old.revoked_at is not null)
     and (new.accepted_at is distinct from old.accepted_at
          or new.accepted_member_id is distinct from old.accepted_member_id
          or new.revoked_at is distinct from old.revoked_at) then
    raise exception using
      errcode = 'UJ006',
      message = 'a member invitation keeps when it was accepted or revoked';
  end if;
  return new;
end
$fn$;

create trigger member_invitations_keep_settled before update on ujira.member_invitations
  for each row execute function ujira.keep_member_invitation_settled();

alter table ujira.member_invitations enable row level security;
alter table ujira.member_invitations force row level security;
create policy tenant_read on ujira.member_invitations for select to ujira_app
  using (principal_id = ujira.current_principal_id());
create policy tenant_insert on ujira.member_invitations for insert to ujira_app
  with check (
    principal_id = ujira.current_principal_id()
    and not ujira.project_scope_all()
    and project_id = ujira.current_project_id()
  );
create policy tenant_update on ujira.member_invitations for update to ujira_app
  using (principal_id = ujira.current_principal_id() and not ujira.project_scope_all())
  with check (principal_id = ujira.current_principal_id() and not ujira.project_scope_all());
create policy owner_all on ujira.member_invitations for all to ujira_owner
  using (true) with check (true);
-- The nightly backup reads every row; the policy template gives every other
-- table this, and a table made by hand needs it said.
create policy backup_read on ujira.member_invitations for select to ujira_backup using (true);

-- The app reads everything but the hash, which nothing it does needs, and may
-- only revoke.
grant select (
  principal_id, id, project_id, wallet_address, role, project_ids, invited_by, expires_at,
  accepted_at, accepted_member_id, revoked_at, created_at
) on ujira.member_invitations to ujira_app;
grant insert on ujira.member_invitations to ujira_app;
grant update (revoked_at) on ujira.member_invitations to ujira_app;
grant select on ujira.member_projects to ujira_app, ujira_reader;

-- No principal is ever left without an active owner.
create function ujira.keep_an_owner() returns trigger
  language plpgsql
  set search_path = pg_catalog
as $fn$
begin
  if old.role = 'owner' and old.status = 'active'
     and (new.role <> 'owner' or new.status <> 'active') then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ujira.principal_owners|' || old.principal_id::text, 0)
    );
    if not exists (
      select 1
        from ujira.principal_members as pm
       where pm.principal_id = old.principal_id
         and pm.role = 'owner'
         and pm.status = 'active'
    ) then
      raise exception using
        errcode = 'UJ015',
        message = 'a principal keeps at least one active owner';
    end if;
  end if;
  return new;
end
$fn$;

create trigger principal_members_keep_an_owner after update of role, status
  on ujira.principal_members
  for each row execute function ujira.keep_an_owner();

-- When a session last signed a fresh step up challenge.
alter table ujira.sessions add column stepped_up_at timestamptz;

-- What the definer functions below read and write, each policy for that one
-- role. They name exactly the rows they touch.
create policy members_access on ujira.member_projects for all to ujira_fn_principals
  using (true) with check (true);
create policy sessions_read on ujira.member_projects for select to ujira_fn_sessions
  using (true);
create policy members_read on ujira.principal_members for select to ujira_fn_principals
  using (true);
create policy members_rejoin on ujira.principal_members for update to ujira_fn_principals
  using (status = 'removed') with check (status = 'active');
create policy members_read on ujira.projects for select to ujira_fn_principals using (true);
create policy invitation_accept on ujira.member_invitations for select to ujira_fn_principals
  using (true);
-- Locking the row applies this policy's USING too, so it has to see a spent
-- invitation to say why it is spent; the trigger keeps it spent.
create policy invitation_accept_update on ujira.member_invitations for update
  to ujira_fn_principals using (true)
  with check (accepted_at is not null and revoked_at is null);
create policy invitation_accept on ujira.sessions for select to ujira_fn_principals
  using (revoked_at is null);
create policy invitation_accept on ujira.audit_log for insert to ujira_fn_principals
  with check (action = 'member.added' and actor_kind = 'member');

grant select, insert, delete on ujira.member_projects to ujira_fn_principals;
grant select on ujira.member_projects to ujira_fn_sessions;
grant select, update (role, status) on ujira.principal_members to ujira_fn_principals;
grant select on ujira.projects to ujira_fn_principals;
grant select on ujira.member_invitations to ujira_fn_principals;
grant update (accepted_at, accepted_member_id) on ujira.member_invitations to ujira_fn_principals;
grant select on ujira.sessions to ujira_fn_principals;
grant execute on function ujira.current_project_id() to ujira_fn_principals;

-- As before, and a member below admin is given the project the transaction
-- names, the one they were added from. The owner stays ujira_fn_principals,
-- since replacing a function keeps its owner.
create or replace function ujira.add_member(member_wallet text, member_role text) returns uuid
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  acting_principal uuid := ujira.current_principal_id();
  added_member uuid;
begin
  -- Scope all reads and never writes, under every policy, so here too.
  if ujira.project_scope_all() then
    raise exception using
      errcode = '42501',
      message = 'a member cannot be added under scope all';
  end if;
  insert into ujira.members (wallet_address) values (member_wallet)
    on conflict (wallet_address) do nothing;
  select m.id into strict added_member from ujira.members as m where m.wallet_address = member_wallet;
  insert into ujira.principal_members (principal_id, member_id, wallet_address, role)
    values (acting_principal, added_member, member_wallet, member_role);
  if member_role not in ('owner', 'admin') then
    insert into ujira.member_projects (principal_id, project_id, member_id)
      values (acting_principal, ujira.current_project_id(), added_member);
  end if;
  return added_member;
end
$fn$;

-- Replaces the projects a member of the transaction's principal may open with
-- the list given, and says how many they hold now. The principal comes from
-- the context, never an argument. A project that is not the principal's is
-- refused with UJ016, and nothing changes.
create function ujira.member_access_replace(
  target_member uuid,
  project_list uuid[],
  granted_by_member uuid
) returns integer
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  acting_principal uuid := ujira.current_principal_id();
  wanted integer;
  granted integer;
begin
  if ujira.project_scope_all() then
    raise exception using
      errcode = '42501',
      message = 'project access cannot be changed under scope all';
  end if;
  if project_list is null or cardinality(project_list) > 1000 then
    raise exception using errcode = '22023', message = 'a project list holds at most 1000 projects';
  end if;
  if not exists (
    select 1
      from ujira.principal_members as pm
     where pm.principal_id = acting_principal and pm.member_id = target_member
  ) then
    raise exception using
      errcode = 'UJ016',
      message = 'the member does not belong to this principal';
  end if;
  delete from ujira.member_projects as mp
   where mp.principal_id = acting_principal and mp.member_id = target_member;
  select count(distinct listed) into wanted from unnest(project_list) as listed;
  insert into ujira.member_projects (principal_id, project_id, member_id, granted_by)
    select acting_principal, p.id, target_member, granted_by_member
      from ujira.projects as p
     where p.principal_id = acting_principal and p.id = any(project_list);
  get diagnostics granted = row_count;
  if granted <> wanted then
    raise exception using
      errcode = 'UJ016',
      message = 'a project in the list does not belong to this principal';
  end if;
  return granted;
end
$fn$;

-- Accepts the invitation behind a secret's hash for the person behind a live
-- session. The outcome says why when it does not: session_invalid, unknown,
-- revoked, used, expired, wallet_mismatch or already_member, and nothing is
-- written then. Only accepted spends the invitation.
create function ujira.member_invitation_accept(
  session_token_sha256 bytea,
  invitation_token_sha256 bytea
) returns table (outcome text, principal_id uuid, member_id uuid, role text)
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  person uuid;
  person_wallet text;
  invitation ujira.member_invitations%rowtype;
  current_status text;
  -- The chain trigger overwrites the sequence and both hashes; these only
  -- satisfy the columns until it does.
  placeholder bytea := decode(repeat('00', 32), 'hex');
begin
  select s.member_id, m.wallet_address into person, person_wallet
    from ujira.sessions as s
    join ujira.members as m on m.id = s.member_id
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now();
  if person is null then
    return query select 'session_invalid'::text, null::uuid, null::uuid, null::text;
    return;
  end if;

  select * into invitation
    from ujira.member_invitations as i
   where i.token_sha256 = invitation_token_sha256::ujira.hash32
   for update;
  if not found then
    return query select 'unknown'::text, null::uuid, null::uuid, null::text;
    return;
  end if;
  if invitation.revoked_at is not null then
    return query select 'revoked'::text, null::uuid, null::uuid, null::text;
    return;
  end if;
  if invitation.accepted_at is not null then
    return query select 'used'::text, null::uuid, null::uuid, null::text;
    return;
  end if;
  if invitation.expires_at <= now() then
    return query select 'expired'::text, null::uuid, null::uuid, null::text;
    return;
  end if;
  if invitation.wallet_address <> person_wallet then
    return query select 'wallet_mismatch'::text, null::uuid, null::uuid, null::text;
    return;
  end if;
  -- Whoever sent it must still be able to grant the role: an owner for an
  -- owner, an owner or an admin for the rest.
  if not exists (
    select 1
      from ujira.principal_members as pm
     where pm.principal_id = invitation.principal_id
       and pm.member_id = invitation.invited_by
       and pm.status = 'active'
       and (pm.role = 'owner' or (pm.role = 'admin' and invitation.role <> 'owner'))
  ) then
    return query select 'revoked'::text, null::uuid, null::uuid, null::text;
    return;
  end if;

  -- Two invitations for one person accepted at once are put in order, so the
  -- second finds the membership the first made. A row lock would not do:
  -- locking applies the rejoin policy, which hides an active membership.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ujira.member_join|' || invitation.principal_id::text || '|' || person::text, 0
    )
  );
  select pm.status into current_status
    from ujira.principal_members as pm
   where pm.principal_id = invitation.principal_id and pm.member_id = person;
  if current_status is null then
    insert into ujira.principal_members (principal_id, member_id, wallet_address, role)
      values (invitation.principal_id, person, person_wallet, invitation.role);
  elsif current_status = 'removed' then
    update ujira.principal_members as pm
       set role = invitation.role, status = 'active'
     where pm.principal_id = invitation.principal_id and pm.member_id = person;
  else
    return query select 'already_member'::text, null::uuid, null::uuid, null::text;
    return;
  end if;

  delete from ujira.member_projects as mp
   where mp.principal_id = invitation.principal_id and mp.member_id = person;
  if invitation.role not in ('owner', 'admin') then
    insert into ujira.member_projects (principal_id, project_id, member_id, granted_by)
      select invitation.principal_id, p.id, person, invitation.invited_by
        from ujira.projects as p
       where p.principal_id = invitation.principal_id and p.id = any(invitation.project_ids);
  end if;

  update ujira.member_invitations as i
     set accepted_at = now(), accepted_member_id = person
   where i.id = invitation.id;

  insert into ujira.audit_log
      (principal_id, project_id, action, actor_kind, actor_id, seq, prev_hash, row_hash, metadata)
    values
      (invitation.principal_id, invitation.project_id, 'member.added', 'member', person, 0,
       placeholder, placeholder,
       jsonb_build_object(
         'target_type', 'invitation',
         'target_id', invitation.id::text,
         'new_value', invitation.role
       ));

  return query select 'accepted'::text, invitation.principal_id, person, invitation.role;
end
$fn$;

-- Records a fresh step up on a live session. False when it is not live.
create function ujira.session_step_up(session_token_sha256 bytea) returns boolean
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  changed integer;
begin
  update ujira.sessions as s
     set stepped_up_at = now()
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now();
  get diagnostics changed = row_count;
  return changed = 1;
end
$fn$;

-- Whether a live session stepped up within the last so many seconds.
create function ujira.session_stepped_up(session_token_sha256 bytea, within_seconds integer)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
begin
  if within_seconds is null or within_seconds < 1 or within_seconds > 3600 then
    raise exception using errcode = '22023', message = 'a step up holds from 1 to 3600 seconds';
  end if;
  return exists (
    select 1
      from ujira.sessions as s
     where s.token_sha256 = session_token_sha256::ujira.hash32
       and s.revoked_at is null
       and s.idle_expires_at > now()
       and s.absolute_expires_at > now()
       and s.stepped_up_at > now() - make_interval(secs => within_seconds)
  );
end
$fn$;

-- As before, and a member below admin resolves only a project listed for
-- them. The owner stays ujira_fn_sessions.
create or replace function ujira.session_resolve(session_token_sha256 bytea, selected_project uuid)
  returns table (
    session_id uuid,
    member_id uuid,
    wallet_address text,
    idle_expires_at timestamptz,
    absolute_expires_at timestamptz,
    principal_id uuid,
    project_id uuid,
    member_role text
  )
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select s.id, s.member_id, m.wallet_address, s.idle_expires_at, s.absolute_expires_at,
         access.principal_id, access.project_id, access.role
    from ujira.sessions as s
    join ujira.members as m on m.id = s.member_id
    left join lateral (
      select p.principal_id, p.id as project_id, pm.role
        from ujira.projects as p
        join ujira.principal_members as pm
          on pm.principal_id = p.principal_id
         and pm.member_id = s.member_id
         and pm.status = 'active'
       where p.id = selected_project
         and (
           pm.role in ('owner', 'admin')
           or exists (
             select 1
               from ujira.member_projects as mp
              where mp.principal_id = p.principal_id
                and mp.project_id = p.id
                and mp.member_id = s.member_id
           )
         )
    ) as access on true
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now()
$fn$;

-- As before, and a member below admin lists only the projects listed for them.
create or replace function ujira.session_projects(session_token_sha256 bytea)
  returns table (project_id uuid, principal_id uuid, name text, created_at timestamptz)
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select p.id, p.principal_id, p.name, p.created_at
    from ujira.sessions as s
    join ujira.principal_members as pm on pm.member_id = s.member_id and pm.status = 'active'
    join ujira.projects as p on p.principal_id = pm.principal_id
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now()
     and (
       pm.role in ('owner', 'admin')
       or exists (
         select 1
           from ujira.member_projects as mp
          where mp.principal_id = p.principal_id
            and mp.project_id = p.id
            and mp.member_id = s.member_id
       )
     )
   order by p.principal_id, p.created_at, p.id
$fn$;

revoke all on function ujira.member_access_replace(uuid, uuid[], uuid) from public;
revoke all on function ujira.member_invitation_accept(bytea, bytea) from public;
revoke all on function ujira.session_step_up(bytea) from public;
revoke all on function ujira.session_stepped_up(bytea, integer) from public;
revoke all on function ujira.keep_member_invitation_settled() from public;
revoke all on function ujira.keep_an_owner() from public;
grant execute on function
  ujira.member_access_replace(uuid, uuid[], uuid),
  ujira.member_invitation_accept(bytea, bytea),
  ujira.session_step_up(bytea),
  ujira.session_stepped_up(bytea, integer)
  to ujira_app;

-- Handing a function to another role needs that role to hold CREATE on the
-- schema, so it is granted for the handover only.
grant create on schema ujira to ujira_fn_principals, ujira_fn_sessions;
alter function ujira.member_access_replace(uuid, uuid[], uuid) owner to ujira_fn_principals;
alter function ujira.member_invitation_accept(bytea, bytea) owner to ujira_fn_principals;
alter function ujira.session_step_up(bytea) owner to ujira_fn_sessions;
alter function ujira.session_stepped_up(bytea, integer) owner to ujira_fn_sessions;
revoke create on schema ujira from ujira_fn_principals, ujira_fn_sessions;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create or replace function ujira.session_projects(session_token_sha256 bytea)
  returns table (project_id uuid, principal_id uuid, name text, created_at timestamptz)
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select p.id, p.principal_id, p.name, p.created_at
    from ujira.sessions as s
    join ujira.principal_members as pm on pm.member_id = s.member_id and pm.status = 'active'
    join ujira.projects as p on p.principal_id = pm.principal_id
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now()
   order by p.principal_id, p.created_at, p.id
$fn$;

create or replace function ujira.session_resolve(session_token_sha256 bytea, selected_project uuid)
  returns table (
    session_id uuid,
    member_id uuid,
    wallet_address text,
    idle_expires_at timestamptz,
    absolute_expires_at timestamptz,
    principal_id uuid,
    project_id uuid,
    member_role text
  )
  language sql
  stable
  security definer
  set search_path = pg_catalog
as $fn$
  select s.id, s.member_id, m.wallet_address, s.idle_expires_at, s.absolute_expires_at,
         access.principal_id, access.project_id, access.role
    from ujira.sessions as s
    join ujira.members as m on m.id = s.member_id
    left join lateral (
      select p.principal_id, p.id as project_id, pm.role
        from ujira.projects as p
        join ujira.principal_members as pm
          on pm.principal_id = p.principal_id
         and pm.member_id = s.member_id
         and pm.status = 'active'
       where p.id = selected_project
    ) as access on true
   where s.token_sha256 = session_token_sha256::ujira.hash32
     and s.revoked_at is null
     and s.idle_expires_at > now()
     and s.absolute_expires_at > now()
$fn$;

create or replace function ujira.add_member(member_wallet text, member_role text) returns uuid
  language plpgsql
  security definer
  set search_path = pg_catalog
as $fn$
declare
  acting_principal uuid := ujira.current_principal_id();
  added_member uuid;
begin
  -- Scope all reads and never writes, under every policy, so here too.
  if ujira.project_scope_all() then
    raise exception using
      errcode = '42501',
      message = 'a member cannot be added under scope all';
  end if;
  insert into ujira.members (wallet_address) values (member_wallet)
    on conflict (wallet_address) do nothing;
  select m.id into strict added_member from ujira.members as m where m.wallet_address = member_wallet;
  insert into ujira.principal_members (principal_id, member_id, wallet_address, role)
    values (acting_principal, added_member, member_wallet, member_role);
  return added_member;
end
$fn$;

drop function ujira.session_stepped_up(bytea, integer);
drop function ujira.session_step_up(bytea);
drop function ujira.member_invitation_accept(bytea, bytea);
drop function ujira.member_access_replace(uuid, uuid[], uuid);

revoke execute on function ujira.current_project_id() from ujira_fn_principals;
revoke select on ujira.sessions from ujira_fn_principals;
revoke select on ujira.projects from ujira_fn_principals;
revoke select, update (role, status) on ujira.principal_members from ujira_fn_principals;
drop policy invitation_accept on ujira.audit_log;
drop policy invitation_accept on ujira.sessions;
drop policy members_read on ujira.projects;
drop policy members_rejoin on ujira.principal_members;
drop policy members_read on ujira.principal_members;

alter table ujira.sessions drop column stepped_up_at;

drop trigger principal_members_keep_an_owner on ujira.principal_members;
drop function ujira.keep_an_owner();

drop table ujira.member_invitations;
drop function ujira.keep_member_invitation_settled();
drop table ujira.member_projects;

reset role;
