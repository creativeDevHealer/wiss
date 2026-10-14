-- 0054_ops_transcription_diagnostics.sql
-- Operator diagnostics for Hebrew transcription: raw live-snapshot capture
-- and the recogniser bake-off (src/lib/server/diagnostics/, docs/runbooks.md).
--
-- These tables hold meeting content (window transcripts as rows; snapshots
-- and window audio are objects in the private exports bucket, indexed here),
-- so:
--   - only the service pool reads them, behind CRON_SECRET: RLS is forced
--     with no policy and wiss_api is granted nothing;
--   - every content row carries expires_at (default 14 days from creation)
--     and maintenance.diagnostics_purge, hourly, deletes rows and objects
--     past it;
--   - every row hangs off its session with on delete cascade, and objects
--     sit under {workspace}/{session}/, which the deletion cascade already
--     purges in every bucket (§21.2): a deleted meeting or account takes its
--     diagnostics with it.
--
-- Forward-only and idempotent: create if not exists, on conflict do nothing.

-- ---------------------------------------------------------------------------
-- Live-snapshot capture
-- ---------------------------------------------------------------------------

-- An operator's arm: one meeting, or every meeting of one owner, until
-- expires_at or disarm. Snapshots past max_snapshots per meeting are dropped.
create table if not exists app.ops_live_captures (
  id              char(26) primary key default app.ulid(),
  session_id      char(26) references app.sessions(id) on delete cascade,
  owner_user_id   char(26) references app.users(id) on delete cascade,
  max_snapshots   int not null check (max_snapshots between 1 and 5000),
  retention_days  int not null default 14 check (retention_days between 1 and 30),
  armed_by        text,
  armed_at        timestamptz not null default now(),
  expires_at      timestamptz not null,
  disarmed_at     timestamptz,
  constraint ops_live_captures_target check (session_id is not null or owner_user_id is not null)
);
create index if not exists ops_live_captures_active_idx
  on app.ops_live_captures (expires_at) where disarmed_at is null;

-- One kept snapshot: the object it is in, when it arrived, and its content
-- hash (a repeat of the same transcripts array is not kept twice).
create table if not exists app.ops_live_snapshots (
  session_id    char(26) not null references app.sessions(id) on delete cascade,
  seq           int not null check (seq >= 1),
  capture_id    char(26) not null references app.ops_live_captures(id) on delete cascade,
  workspace_id  char(26) not null references app.workspaces(id) on delete cascade,
  sha256        text not null,
  received_at   timestamptz not null,
  object_key    text not null,
  bytes         int not null,
  segments      int not null,
  expires_at    timestamptz not null,
  primary key (session_id, seq),
  unique (session_id, sha256)
);
create index if not exists ops_live_snapshots_expiry_idx on app.ops_live_snapshots (expires_at);
create index if not exists ops_live_snapshots_capture_idx on app.ops_live_snapshots (capture_id);

-- ---------------------------------------------------------------------------
-- Recogniser bake-off
-- ---------------------------------------------------------------------------

-- A run: what was asked for and which engines were configured at the time.
create table if not exists app.ops_asr_bakeoffs (
  id           char(26) primary key default app.ulid(),
  params       jsonb not null default '{}',
  engines      jsonb not null default '[]',
  created_by   text,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  revealed_at  timestamptz
);
create index if not exists ops_asr_bakeoffs_expiry_idx on app.ops_asr_bakeoffs (expires_at);

-- Each meeting of a run, and how far its job has got.
create table if not exists app.ops_asr_bakeoff_meetings (
  run_id        char(26) not null references app.ops_asr_bakeoffs(id) on delete cascade,
  session_id    char(26) not null references app.sessions(id) on delete cascade,
  workspace_id  char(26) not null references app.workspaces(id) on delete cascade,
  status        text not null default 'queued'
                check (status in ('queued', 'cutting', 'transcribing', 'done', 'failed')),
  detail        text,
  updated_at    timestamptz not null default now(),
  primary key (run_id, session_id)
);

-- A stretch of a meeting, its audio (exports bucket) and, once an operator
-- supplies it, the corrected reference text.
create table if not exists app.ops_asr_bakeoff_windows (
  id              char(26) primary key default app.ulid(),
  run_id          char(26) not null references app.ops_asr_bakeoffs(id) on delete cascade,
  session_id      char(26) not null references app.sessions(id) on delete cascade,
  workspace_id    char(26) not null references app.workspaces(id) on delete cascade,
  seq             int not null check (seq >= 1),
  start_ms        int not null check (start_ms >= 0),
  end_ms          int not null,
  speech_ratio    real,
  audio_key       text,
  reference_text  text check (reference_text is null or length(reference_text) <= 20000),
  reference_at    timestamptz,
  expires_at      timestamptz not null,
  constraint ops_asr_bakeoff_windows_span check (end_ms > start_ms),
  unique (run_id, session_id, seq)
);
create index if not exists ops_asr_bakeoff_windows_expiry_idx on app.ops_asr_bakeoff_windows (expires_at);

-- One engine's output for one window.
create table if not exists app.ops_asr_bakeoff_outputs (
  window_id      char(26) not null references app.ops_asr_bakeoff_windows(id) on delete cascade,
  engine         text not null,
  status         text not null check (status in ('ok', 'empty', 'error', 'skipped')),
  text           text,
  detail         text,
  latency_ms     int,
  audio_seconds  real,
  cost_usd       numeric(10, 5),
  created_at     timestamptz not null default now(),
  primary key (window_id, engine)
);

-- A reviewer's blind rating (1-5) and best pick, per window and engine.
create table if not exists app.ops_asr_bakeoff_ratings (
  window_id     char(26) not null references app.ops_asr_bakeoff_windows(id) on delete cascade,
  engine        text not null,
  rater         text not null check (length(rater) between 1 and 40),
  rating        smallint check (rating between 1 and 5),
  best          boolean not null default false,
  after_reveal  boolean not null default false,
  updated_at    timestamptz not null default now(),
  primary key (window_id, engine, rater)
);

-- ---------------------------------------------------------------------------
-- Operators only
-- ---------------------------------------------------------------------------
alter table app.ops_live_captures enable row level security;
alter table app.ops_live_captures force row level security;
alter table app.ops_live_snapshots enable row level security;
alter table app.ops_live_snapshots force row level security;
alter table app.ops_asr_bakeoffs enable row level security;
alter table app.ops_asr_bakeoffs force row level security;
alter table app.ops_asr_bakeoff_meetings enable row level security;
alter table app.ops_asr_bakeoff_meetings force row level security;
alter table app.ops_asr_bakeoff_windows enable row level security;
alter table app.ops_asr_bakeoff_windows force row level security;
alter table app.ops_asr_bakeoff_outputs enable row level security;
alter table app.ops_asr_bakeoff_outputs force row level security;
alter table app.ops_asr_bakeoff_ratings enable row level security;
alter table app.ops_asr_bakeoff_ratings force row level security;

revoke all on app.ops_live_captures, app.ops_live_snapshots, app.ops_asr_bakeoffs, app.ops_asr_bakeoff_meetings,
  app.ops_asr_bakeoff_windows, app.ops_asr_bakeoff_outputs, app.ops_asr_bakeoff_ratings from wiss_api;

-- ---------------------------------------------------------------------------
-- Retention: hourly purge of everything past expires_at.
-- ---------------------------------------------------------------------------
insert into jobs.schedules (name, queue, interval_seconds, next_run_at) values
  ('diagnostics.purge', 'maintenance.diagnostics_purge', 3600, now())
on conflict (name) do nothing;
