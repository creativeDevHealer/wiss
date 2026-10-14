-- 0053_meeting_sharing.sql
-- Who can open a meeting, and how much of it they see. [meetings] FR-MTG-005
--
--   1. General access, per meeting: 'restricted' (only the people it was
--      shared with), 'workspace' (everyone in the meeting's workspace, too), or
--      'link' (the workspace, and anyone holding the meeting's link).
--   2. The view level, per meeting, for everyone who is not its owner or an
--      admin of its workspace: 'summary' (summary and action items),
--      'transcript' (and the transcript), 'full' (and the recording).
--   3. §5.1 gains clause A5 — workspace access — and the transcript, the
--      recording's derived data and the transcript's embeddings stop following
--      plain readability: they follow the view level.
--   4. One general link per meeting, alongside the expiring links and clips
--      that already exist.
--
-- Defaults keep today's behaviour exactly: every meeting is 'restricted'
-- (private unless shared, which is what it was), and every viewer sees 'full'
-- (which is what a share admitted to). Links issued before this migration are
-- not general links and keep working as they did, until they expire or are
-- revoked; turning on 'link' access would also open each such meeting to its
-- whole workspace, so they are not mapped onto it.
--
-- Forward-only and idempotent.

-- ---------------------------------------------------------------------------
-- 1 and 2. The two settings.
-- ---------------------------------------------------------------------------
alter table app.sessions
  add column if not exists share_access text not null default 'restricted',
  add column if not exists share_view   text not null default 'full';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'session_share_access_known') then
    alter table app.sessions
      add constraint session_share_access_known check (share_access in ('restricted', 'workspace', 'link'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'session_share_view_known') then
    alter table app.sessions
      add constraint session_share_view_known check (share_view in ('summary', 'transcript', 'full'));
  end if;
end $$;

comment on column app.sessions.share_access is
  'General access: restricted (people it was shared with), workspace (and its workspace), link (and anyone with the link).';
comment on column app.sessions.share_view is
  'What a viewer who is not the owner or a workspace admin sees: summary, transcript, or full (with the recording).';

-- ---------------------------------------------------------------------------
-- 4. The general link. Its token is derived from the row id by the server
-- (an HMAC under AUTH_SECRET), so the owner can copy it again at any time and
-- the table still holds only its hash. At most one is live per meeting.
-- ---------------------------------------------------------------------------
alter table app.session_shares add column if not exists general_link boolean not null default false;
create unique index if not exists session_shares_one_general_link
  on app.session_shares (session_id) where general_link and revoked_at is null;
-- The sharing dialog lists a meeting's people and links on every open.
create index if not exists session_shares_session_idx
  on app.session_shares (session_id) where revoked_at is null;

-- ---------------------------------------------------------------------------
-- 3. §5.1 with A5. Still the only definition of read access.
-- ---------------------------------------------------------------------------
drop policy if exists sessions_read on app.sessions;
create policy sessions_read on app.sessions for select using (
  deleted_at is null
  and (
        owner_user_id = app.current_user_id()              -- A1 owner
     or workspace_id in (select app.admin_workspaces())    -- A2 workspace admin
     or folder_id in (select app.granted_folder_ids())     -- A3 shared folder
     or id in (select app.shared_session_ids())            -- A4 explicit share
     or (share_access in ('workspace', 'link')             -- A5 workspace access
         and workspace_id in (select app.member_workspaces()))
  )
);

-- The sessions whose transcript the caller may read: readable (sessions_read
-- applies, as in readable_session_ids — deliberately not security definer),
-- and either writable (A1, A2 see everything) or shared at 'transcript' or
-- above.
create or replace function app.transcript_session_ids() returns setof char(26)
language sql stable set search_path = app, pg_catalog as $fn$
  select id from app.sessions
   where share_view in ('transcript', 'full')
      or owner_user_id = app.current_user_id()
      or workspace_id in (select app.admin_workspaces())
$fn$;

-- The sessions whose recording the caller may play: as above, at 'full'.
create or replace function app.media_session_ids() returns setof char(26)
language sql stable set search_path = app, pg_catalog as $fn$
  select id from app.sessions
   where share_view = 'full'
      or owner_user_id = app.current_user_id()
      or workspace_id in (select app.admin_workspaces())
$fn$;

grant execute on function app.transcript_session_ids() to wiss_api;
grant execute on function app.media_session_ids() to wiss_api;

-- The transcript, and what is computed from its words: the live assistant's
-- suggestions and the exports (each carries the transcript).
drop policy if exists utterances_read on app.utterances;
create policy utterances_read on app.utterances for select
  using (session_id in (select app.transcript_session_ids()));

drop policy if exists suggestions_read on app.suggestions;
create policy suggestions_read on app.suggestions for select
  using (session_id in (select app.transcript_session_ids()));

drop policy if exists exports_read on app.exports;
create policy exports_read on app.exports for select
  using (session_id in (select app.transcript_session_ids()));

-- The recording's derived data (silences for skip-silence).
drop policy if exists session_media_read on app.session_media;
create policy session_media_read on app.session_media for select
  using (session_id in (select app.media_session_ids()));

-- Embeddings: a meeting's summary chunks follow readability; its transcript
-- chunks follow the view level, so retrieval cannot answer from words the
-- reader may not see. The workspace predicate (the retrieval trap's other
-- control, §5.2) is unchanged.
drop policy if exists embeddings_read on app.embeddings;
create policy embeddings_read on app.embeddings for select using (
  workspace_id in (select app.member_workspaces())
  and (
        session_id is null
     or (source = 'summary' and session_id in (select app.readable_session_ids()))
     or session_id in (select app.transcript_session_ids())
  )
);
