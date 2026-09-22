-- Final live phrases are shared across serverless instances, not process memory.
alter table app.sessions add column if not exists live_transcript_enabled boolean not null default false;

create table if not exists app.live_transcript_segments (
  session_id char(26) not null references app.sessions(id) on delete cascade,
  workspace_id char(26) not null references app.workspaces(id) on delete cascade,
  bot_id text not null,
  event_key text not null,
  start_ms integer not null check (start_ms >= 0),
  end_ms integer not null check (end_ms > start_ms and end_ms <= 86400000),
  speaker text,
  text text not null check (length(text) between 1 and 16000),
  updated_at timestamptz not null default now(),
  primary key (session_id, bot_id, event_key)
);
create index if not exists live_transcript_recent_idx
  on app.live_transcript_segments(session_id, bot_id, start_ms desc, end_ms desc);
create index if not exists live_transcript_expiry_idx on app.live_transcript_segments(updated_at);

alter table app.live_transcript_segments enable row level security;
alter table app.live_transcript_segments force row level security;
revoke all on app.live_transcript_segments from wiss_api;
grant select on app.live_transcript_segments to wiss_api;
drop policy if exists live_transcript_owner on app.live_transcript_segments;
create policy live_transcript_owner on app.live_transcript_segments for select to wiss_api using (
  exists (select 1 from app.sessions s
           where s.id = session_id and s.workspace_id = live_transcript_segments.workspace_id
             and s.owner_user_id = app.current_user_id() and s.deleted_at is null)
);
