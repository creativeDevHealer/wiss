-- 0007_rls.sql
-- Tenancy and authorization. §5
--
-- The highest-severity correctness surface in the system: a leak here means one
-- company reading another's meetings.
--
-- §5.1 is the ONLY definition of read access. Every policy below implements it
-- and nothing implements it a second time:
--   A1  they own it                       sessions.owner_user_id = current_user_id()
--   A2  active admin membership in the session's workspace
--   A3  active membership + the session sits in a folder shared with it
--   A4  the session was explicitly shared with them, share not expired
-- Write access requires A1 or A2. `viewer` never grants write.
--
-- ---------------------------------------------------------------------------
-- The restricted role. §5.3 requires that a leak in request-handling code
-- cannot escalate to a cross-tenant read. Workers connect as the owner and
-- legitimately bypass RLS; the API enters every transaction with
-- `set local role wiss_api`, which does not, so policies bind even though the
-- pooled connection authenticates as the database owner.
-- ---------------------------------------------------------------------------
do $$ begin
  create role wiss_api nologin nobypassrls;
exception when duplicate_object then null; end $$;

grant usage on schema app to wiss_api;
grant select, insert, update, delete on all tables in schema app to wiss_api;
grant usage, select on all sequences in schema app to wiss_api;
grant execute on all functions in schema app to wiss_api;
alter default privileges in schema app
  grant select, insert, update, delete on tables to wiss_api;
alter default privileges in schema app grant execute on functions to wiss_api;

-- The API pool authenticates as the owner and assumes this role per
-- transaction, so the owner must be a member of it.
do $$
declare owner_role text := current_user;
begin
  execute format('grant wiss_api to %I', owner_role);
exception when others then null;
end $$;

-- The API never touches the queue directly; only workers enqueue and claim.
revoke all on schema jobs from wiss_api;

-- ---------------------------------------------------------------------------
-- Sessions: the parent policy. Everything else inherits reachability from it.
-- ---------------------------------------------------------------------------
alter table app.sessions enable row level security;
alter table app.sessions force row level security;

drop policy if exists sessions_read on app.sessions;
create policy sessions_read on app.sessions for select using (
  deleted_at is null
  and (
        owner_user_id = app.current_user_id()                              -- A1
     or workspace_id in (select app.admin_workspaces())                    -- A2
     or exists (select 1 from app.folder_grants g                          -- A3
                  join app.memberships m on m.id = g.membership_id
                 where g.folder_id = sessions.folder_id
                   and m.user_id = app.current_user_id()
                   and m.accepted_at is not null
                   and m.revoked_at is null)
     or exists (select 1 from app.session_shares s                         -- A4
                 where s.session_id = sessions.id
                   and s.grantee_user_id = app.current_user_id()
                   and s.revoked_at is null
                   and (s.expires_at is null or s.expires_at > now()))
  )
);

drop policy if exists sessions_write on app.sessions;
create policy sessions_write on app.sessions for update using (
      owner_user_id = app.current_user_id()
   or workspace_id in (select app.admin_workspaces())
);

drop policy if exists sessions_insert on app.sessions;
create policy sessions_insert on app.sessions for insert with check (
  owner_user_id = app.current_user_id()
  and workspace_id in (select app.member_workspaces())
);

drop policy if exists sessions_delete on app.sessions;
create policy sessions_delete on app.sessions for delete using (
      owner_user_id = app.current_user_id()
   or workspace_id in (select app.admin_workspaces())
);

-- ---------------------------------------------------------------------------
-- Child tables inherit reachability from the parent rather than restating the
-- rule. Because app.sessions is itself under RLS, the `exists` below is
-- evaluated with the parent policy applied -- so the access rule lives in
-- exactly one place, and changing §5.1 changes every table at once.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['participants','utterances','summaries','action_items',
                           'suggestions','session_shares','exports']
  loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);

    execute format('drop policy if exists %I on app.%I', t || '_read', t);
    execute format($p$create policy %I on app.%I for select using (
      exists (select 1 from app.sessions s where s.id = %I.session_id))$p$,
      t || '_read', t, t);

    execute format('drop policy if exists %I on app.%I', t || '_write', t);
    execute format($p$create policy %I on app.%I for all using (
      exists (select 1 from app.sessions s
               where s.id = %I.session_id
                 and (s.owner_user_id = app.current_user_id()
                      or s.workspace_id in (select app.admin_workspaces()))))
      with check (
      exists (select 1 from app.sessions s
               where s.id = %I.session_id
                 and (s.owner_user_id = app.current_user_id()
                      or s.workspace_id in (select app.admin_workspaces()))))$p$,
      t || '_write', t, t, t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Embeddings. The retrieval trap, §5.2: this policy is the second of two
-- independent controls. The first is the explicit workspace predicate that
-- app.search_embeddings() applies before the ANN operator. §23.3 requires a
-- test asserting each one independently.
-- ---------------------------------------------------------------------------
alter table app.embeddings enable row level security;
alter table app.embeddings force row level security;

drop policy if exists embeddings_read on app.embeddings;
create policy embeddings_read on app.embeddings for select using (
  workspace_id in (select app.member_workspaces())
  and (session_id is null or exists (select 1 from app.sessions s where s.id = embeddings.session_id))
);

drop policy if exists embeddings_write on app.embeddings;
create policy embeddings_write on app.embeddings for all
  using (workspace_id in (select app.admin_workspaces()))
  with check (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- Workspace-scoped tables: readable by any accepted member, writable by admins.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['folders','kb_documents','quota_ledger','deliveries','subscriptions']
  loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);

    execute format('drop policy if exists %I on app.%I', t || '_read', t);
    execute format($p$create policy %I on app.%I for select
      using (workspace_id in (select app.member_workspaces()))$p$, t || '_read', t);

    execute format('drop policy if exists %I on app.%I', t || '_write', t);
    execute format($p$create policy %I on app.%I for all
      using (workspace_id in (select app.admin_workspaces()))
      with check (workspace_id in (select app.admin_workspaces()))$p$, t || '_write', t);
  end loop;
end $$;

alter table app.workspaces enable row level security;
alter table app.workspaces force row level security;
drop policy if exists workspaces_read on app.workspaces;
create policy workspaces_read on app.workspaces for select
  using (id in (select app.member_workspaces()));
drop policy if exists workspaces_write on app.workspaces;
create policy workspaces_write on app.workspaces for update
  using (id in (select app.admin_workspaces()));

alter table app.memberships enable row level security;
alter table app.memberships force row level security;
drop policy if exists memberships_read on app.memberships;
create policy memberships_read on app.memberships for select using (
     user_id = app.current_user_id()
  or workspace_id in (select app.member_workspaces())
);
drop policy if exists memberships_write on app.memberships;
create policy memberships_write on app.memberships for all
  using (workspace_id in (select app.admin_workspaces()))
  with check (workspace_id in (select app.admin_workspaces()));

alter table app.folder_grants enable row level security;
alter table app.folder_grants force row level security;
drop policy if exists folder_grants_rw on app.folder_grants;
create policy folder_grants_rw on app.folder_grants for all using (
  exists (select 1 from app.folders f where f.id = folder_grants.folder_id)
);

-- ---------------------------------------------------------------------------
-- User-scoped tables: a user sees exactly their own rows.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['integrations','calendar_events','assistant_profiles',
                           'notifications','consents','user_preferences','chat_turns',
                           'auth_sessions','user_identities']
  loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);
    execute format('drop policy if exists %I on app.%I', t || '_own', t);
    execute format($p$create policy %I on app.%I for all
      using (user_id = app.current_user_id())
      with check (user_id = app.current_user_id())$p$, t || '_own', t);
  end loop;
end $$;

alter table app.users enable row level security;
alter table app.users force row level security;
drop policy if exists users_self on app.users;
create policy users_self on app.users for all
  using (id = app.current_user_id())
  with check (id = app.current_user_id());

-- Members can see the names and avatars of the people they share a workspace
-- with; the policy above already covers the user's own row.
drop policy if exists users_coworkers on app.users;
create policy users_coworkers on app.users for select using (
  exists (select 1 from app.memberships m
           where m.user_id = app.users.id
             and m.revoked_at is null
             and m.workspace_id in (select app.member_workspaces()))
);

-- Credentials and single-use tokens are never readable through the API role.
-- Authentication runs on the service pool before any user identity exists.
revoke all on app.user_credentials from wiss_api;
revoke all on app.auth_tokens from wiss_api;
revoke all on app.oauth_states from wiss_api;
revoke all on app.webhook_events from wiss_api;
revoke all on app.audit_log from wiss_api;
grant insert on app.audit_log to wiss_api;

-- Plans are public reference data. [FR-BIL-011] reads the same row the
-- enforcement path reads, so the pricing page cannot drift from the gate.
alter table app.plans enable row level security;
drop policy if exists plans_public on app.plans;
create policy plans_public on app.plans for select using (true);
