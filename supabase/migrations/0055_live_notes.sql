-- Private, provisional notes. Final summaries continue to use the full transcript.
create table if not exists app.live_notes (
  session_id char(26) primary key references app.sessions(id) on delete cascade,
  workspace_id char(26) not null references app.workspaces(id) on delete cascade,
  notes jsonb,
  source_hashes jsonb not null default '{}'::jsonb,
  revision integer not null default 0,
  attempted_at timestamptz,
  lease_token text,
  lease_until timestamptz
);

alter table app.live_notes enable row level security;
alter table app.live_notes force row level security;
grant select, insert, update on app.live_notes to wiss_api;
create policy live_notes_owner on app.live_notes for all to wiss_api using (
  exists (select 1 from app.sessions s where s.id = session_id
    and s.workspace_id = live_notes.workspace_id
    and s.owner_user_id = app.current_user_id() and s.deleted_at is null)
) with check (
  exists (select 1 from app.sessions s where s.id = session_id
    and s.workspace_id = live_notes.workspace_id
    and s.owner_user_id = app.current_user_id() and s.deleted_at is null)
);
