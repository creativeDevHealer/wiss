-- 0009_rls_recursion.sql
-- Breaks a policy cycle in 0007. §5.2
--
-- sessions_read referenced app.session_shares inline. session_shares is itself
-- under RLS and its policy reaches back to app.sessions, so evaluating either
-- one re-entered the other: "infinite recursion detected in policy for relation
-- sessions".
--
-- The fix is the pattern 0007 already uses for membership lookups. Resolve the
-- grant sets through SECURITY DEFINER functions, which run as the owner
-- (BYPASSRLS) and therefore read the grant tables without triggering their
-- policies. The access rule of §5.1 is unchanged and still stated once; only
-- the mechanism by which two of its clauses are evaluated has moved.
--
-- Each function is `stable`, so Postgres evaluates it once per statement rather
-- than once per row -- which also makes the policy cheaper than the inline
-- EXISTS it replaces.

-- A4: sessions explicitly shared with the caller, share live and unexpired.
create or replace function app.shared_session_ids() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $fn$
  select session_id from app.session_shares
   where grantee_user_id = app.current_user_id()
     and revoked_at is null
     and (expires_at is null or expires_at > now())
$fn$;

-- A3: folders shared with one of the caller's active memberships.
create or replace function app.granted_folder_ids() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $fn$
  select g.folder_id
    from app.folder_grants g
    join app.memberships m on m.id = g.membership_id
   where m.user_id = app.current_user_id()
     and m.accepted_at is not null
     and m.revoked_at is null
$fn$;

-- Sessions the caller may write: A1 or A2. Used by the child-table policies so
-- the rule is evaluated once per statement instead of once per utterance.
create or replace function app.writable_session_ids() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $fn$
  select id from app.sessions
   where deleted_at is null
     and (owner_user_id = app.current_user_id()
          or workspace_id in (select app.admin_workspaces()))
$fn$;

-- The set of sessions the caller may read.
--
-- Deliberately NOT `security definer`: it is an ordinary stable function, so
-- selecting from app.sessions inside it applies sessions_read. The rule of §5.1
-- is therefore evaluated by the policy below and by nothing else — this
-- function inherits the answer rather than restating it. Making it a definer
-- function would mean writing §5.1 down a second time, which is the one thing
-- §5.1 says not to do.
create or replace function app.readable_session_ids() returns setof char(26)
language sql stable as $fn$
  select id from app.sessions
$fn$;

-- ---------------------------------------------------------------------------
-- §5.1 in policy form. This is the only definition of read access; the four
-- clauses map one-to-one onto A1..A4.
-- ---------------------------------------------------------------------------
drop policy if exists sessions_read on app.sessions;
create policy sessions_read on app.sessions for select using (
  deleted_at is null
  and (
        owner_user_id = app.current_user_id()              -- A1 owner
     or workspace_id in (select app.admin_workspaces())    -- A2 workspace admin
     or folder_id in (select app.granted_folder_ids())     -- A3 shared folder
     or id in (select app.shared_session_ids())            -- A4 explicit share
  )
);

-- The child tables reached app.sessions through an inline EXISTS, which pulled
-- the parent policy -- and with it session_shares -- into the same cycle.
do $$
declare t text;
begin
  foreach t in array array['participants','utterances','summaries','action_items',
                           'suggestions','exports']
  loop
    execute format('drop policy if exists %I on app.%I', t || '_read', t);
    execute format($p$create policy %I on app.%I for select
      using (session_id in (select app.readable_session_ids()))$p$, t || '_read', t);

    execute format('drop policy if exists %I on app.%I', t || '_write', t);
    execute format($p$create policy %I on app.%I for all
      using (session_id in (select app.writable_session_ids()))
      with check (session_id in (select app.writable_session_ids()))$p$, t || '_write', t);
  end loop;
end $$;

-- session_shares is the table the cycle ran through, so its own policy must not
-- reach back into app.sessions. A share row is visible to the person who
-- granted it and to the person it was granted to; managing shares is a write on
-- the parent session and is gated by writable_session_ids().
drop policy if exists session_shares_read on app.session_shares;
drop policy if exists session_shares_write on app.session_shares;

create policy session_shares_read on app.session_shares for select using (
     grantee_user_id = app.current_user_id()
  or created_by = app.current_user_id()
  or workspace_id in (select app.admin_workspaces())
);
create policy session_shares_write on app.session_shares for all
  using (session_id in (select app.writable_session_ids()))
  with check (session_id in (select app.writable_session_ids()));

-- folder_grants likewise: resolved against the workspace, not through folders.
drop policy if exists folder_grants_rw on app.folder_grants;
create policy folder_grants_read on app.folder_grants for select using (
  membership_id in (select id from app.memberships where user_id = app.current_user_id())
  or folder_id in (select id from app.folders where workspace_id in (select app.member_workspaces()))
);
create policy folder_grants_write on app.folder_grants for all
  using (folder_id in (select id from app.folders
                        where workspace_id in (select app.admin_workspaces())))
  with check (folder_id in (select id from app.folders
                             where workspace_id in (select app.admin_workspaces())));

-- Embeddings reached app.sessions inline as well. This is the RLS half of the
-- retrieval trap's two controls; the other half is the explicit workspace
-- predicate inside app.search_embeddings(). §23.3 asserts each independently.
drop policy if exists embeddings_read on app.embeddings;
create policy embeddings_read on app.embeddings for select using (
  workspace_id in (select app.member_workspaces())
  and (session_id is null or session_id in (select app.readable_session_ids()))
);
