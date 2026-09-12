-- 0016_organise.sql
-- Organising the archive: folders any member can create, tags, favourites, and
-- comments anchored to a moment in the recording.
-- FR-MTG-005 (comments), FR-MTG-006, FR-MTG-022 (bulk actions), FR-TEA-005.
--
-- Every new table reaches app.sessions through readable_session_ids() /
-- writable_session_ids() (0009), so the access rule of §5.1 is still stated
-- exactly once.

-- ---------------------------------------------------------------------------
-- Folders.
--
-- 0007 made folders admin-writable, which left a team member unable to file
-- their own meeting. Members now create folders; the creator or a workspace
-- admin renames or removes one. Who can read *through* a folder is still
-- folder_grants, and that stays admin-only (FR-TEA-005).
-- ---------------------------------------------------------------------------
drop policy if exists folders_write on app.folders;
drop policy if exists folders_insert on app.folders;
drop policy if exists folders_update on app.folders;
drop policy if exists folders_delete on app.folders;

create policy folders_insert on app.folders for insert with check (
  workspace_id in (select app.member_workspaces())
  and created_by = app.current_user_id()
);
create policy folders_update on app.folders for update
  using (created_by = app.current_user_id() or workspace_id in (select app.admin_workspaces()))
  with check (workspace_id in (select app.member_workspaces()));
create policy folders_delete on app.folders for delete
  using (created_by = app.current_user_id() or workspace_id in (select app.admin_workspaces()));

create index if not exists folders_workspace_idx on app.folders (workspace_id)
  where deleted_at is null;
create index if not exists sessions_folder_idx on app.sessions (folder_id)
  where folder_id is not null and deleted_at is null;

-- A session may only be filed in a live folder of its own workspace.
--
-- Without this, PATCH /sessions/:id could set folder_id to another tenant's
-- folder, and that folder's grantees would read the session through clause A3.
-- The API validates too; this is the backstop that holds whatever the caller.
-- SECURITY DEFINER so the check sees the folder even when the caller's RLS
-- would hide it — hiding it is exactly the case being refused.
create or replace function app.session_folder_guard() returns trigger
language plpgsql security definer set search_path = app, pg_catalog as $fn$
begin
  if new.folder_id is not null and not exists (
       select 1 from app.folders f
        where f.id = new.folder_id
          and f.workspace_id = new.workspace_id
          and f.deleted_at is null) then
    raise exception 'folder % is not a live folder of this session''s workspace', new.folder_id
      using errcode = '23514';
  end if;
  return new;
end
$fn$;

drop trigger if exists sessions_folder_guard on app.sessions;
create trigger sessions_folder_guard
  before insert or update of folder_id on app.sessions
  for each row execute function app.session_folder_guard();

-- ---------------------------------------------------------------------------
-- Tags. Shared by everyone who can read the session; set by whoever can write
-- it. No workspace_id column: the tag list is scoped by joining the session,
-- so there is no second copy of the tenant to fall out of step.
-- ---------------------------------------------------------------------------
create table if not exists app.session_tags (
  session_id   char(26) not null references app.sessions(id) on delete cascade,
  tag          text not null,
  created_by   char(26) references app.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  primary key (session_id, tag),
  constraint tag_shape check (char_length(tag) between 1 and 40 and tag = btrim(tag))
);
create index if not exists session_tags_tag_idx on app.session_tags (tag);

alter table app.session_tags enable row level security;
alter table app.session_tags force row level security;
drop policy if exists session_tags_read on app.session_tags;
drop policy if exists session_tags_write on app.session_tags;
create policy session_tags_read on app.session_tags for select
  using (session_id in (select app.readable_session_ids()));
create policy session_tags_write on app.session_tags for all
  using (session_id in (select app.writable_session_ids()))
  with check (session_id in (select app.writable_session_ids()));

-- ---------------------------------------------------------------------------
-- Favourites. Per person: marking a meeting a favourite is nobody else's
-- business, and it is only possible on a meeting the person can read.
-- ---------------------------------------------------------------------------
create table if not exists app.session_favorites (
  user_id      char(26) not null references app.users(id) on delete cascade,
  session_id   char(26) not null references app.sessions(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (user_id, session_id)
);

alter table app.session_favorites enable row level security;
alter table app.session_favorites force row level security;
drop policy if exists session_favorites_own on app.session_favorites;
create policy session_favorites_own on app.session_favorites for all
  using (user_id = app.current_user_id())
  with check (user_id = app.current_user_id()
              and session_id in (select app.readable_session_ids()));

-- ---------------------------------------------------------------------------
-- Comments anchored to a timestamp (FR-MTG-005): "visible to anyone with
-- access to the session", so readable — and writable — on read access. The
-- author, or whoever can write the session, may remove one.
--
-- author_name is a snapshot taken when the comment is written. A share
-- recipient from another workspace cannot read the author's users row under
-- RLS, and a comment must not render as "unknown" for exactly the people it
-- was shared with.
-- ---------------------------------------------------------------------------
create table if not exists app.session_comments (
  id              char(26) primary key default app.ulid(),
  session_id      char(26) not null references app.sessions(id) on delete cascade,
  author_user_id  char(26) references app.users(id) on delete set null,
  author_name     text not null default '',
  at_ms           int not null,
  body            text not null,
  created_at      timestamptz not null default now(),
  edited_at       timestamptz,
  deleted_at      timestamptz,
  constraint comment_at_nonneg check (at_ms >= 0),
  constraint comment_body_len check (char_length(body) between 1 and 2000)
);
create index if not exists session_comments_session_idx on app.session_comments (session_id, at_ms)
  where deleted_at is null;

alter table app.session_comments enable row level security;
alter table app.session_comments force row level security;
drop policy if exists session_comments_read on app.session_comments;
drop policy if exists session_comments_insert on app.session_comments;
drop policy if exists session_comments_update on app.session_comments;
drop policy if exists session_comments_delete on app.session_comments;
create policy session_comments_read on app.session_comments for select
  using (session_id in (select app.readable_session_ids()));
create policy session_comments_insert on app.session_comments for insert
  with check (author_user_id = app.current_user_id()
              and session_id in (select app.readable_session_ids()));
create policy session_comments_update on app.session_comments for update
  using (author_user_id = app.current_user_id()
         or session_id in (select app.writable_session_ids()))
  with check (session_id in (select app.readable_session_ids()));
create policy session_comments_delete on app.session_comments for delete
  using (author_user_id = app.current_user_id()
         or session_id in (select app.writable_session_ids()));

-- 0007's default privileges already cover tables created here; stated anyway
-- so this file reads complete on its own.
grant select, insert, update, delete on app.session_tags, app.session_favorites,
  app.session_comments to wiss_api;
grant execute on function app.session_folder_guard() to wiss_api;
