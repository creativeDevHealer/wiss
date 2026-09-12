-- 0003_sessions.sql
-- Sessions and transcripts. §4.3

create table if not exists app.sessions (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  owner_user_id      char(26) not null references app.users(id),
  folder_id          char(26) references app.folders(id) on delete set null,
  title              text not null default '',
  source             app.session_source not null,
  platform           app.meeting_platform,
  calendar_event_id  char(26),                       -- fk added in 0005, after that table exists
  external_bot_id    text,                           -- provider bot handle
  join_url           text,
  language           app.transcript_lang not null default 'he',
  status             app.session_status not null default 'scheduled',
  failure_code       text,                           -- closed set, appendix 25.1
  failure_detail     text,
  scheduled_at       timestamptz,
  started_at         timestamptz,
  ended_at           timestamptz,
  duration_seconds   int,
  billable_seconds   int,                            -- may differ: failed segments excluded
  has_video          boolean not null default false,
  media_key          text,                           -- object-store key, null until durable
  media_bytes        bigint,
  media_sha256       char(64),
  canonical_key      text,                           -- media-canonical artefact, §6.1
  playback_key       text,
  assistant_enabled  boolean not null default false,
  summary_stale      boolean not null default false, -- set when a transcript edit lands
  status_changed_at  timestamptz not null default now(),
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  purge_after        timestamptz,                    -- §21.2 grace window
  constraint duration_nonneg check (duration_seconds is null or duration_seconds >= 0),
  constraint failed_has_reason check (status <> 'failed' or failure_code is not null)
);

create index if not exists sessions_workspace_idx on app.sessions (workspace_id, created_at desc)
  where deleted_at is null;
create index if not exists sessions_active_status_idx on app.sessions (status, status_changed_at)
  where status not in ('ready','failed','cancelled','deleted');
create index if not exists sessions_bot_idx on app.sessions (external_bot_id)
  where external_bot_id is not null;
create index if not exists sessions_owner_idx on app.sessions (owner_user_id, created_at desc)
  where deleted_at is null;
create index if not exists sessions_title_trgm on app.sessions using gin (title gin_trgm_ops);

create table if not exists app.participants (
  id                 char(26) primary key default app.ulid(),
  session_id         char(26) not null references app.sessions(id) on delete cascade,
  workspace_id       char(26) not null,
  display_name       text not null,
  email              citext,
  is_organiser       boolean not null default false,
  is_host            boolean not null default false,
  speaker_label      text,                           -- diarized speaker, null until mapped
  user_id            char(26) references app.users(id),
  created_at         timestamptz not null default now(),
  unique (session_id, speaker_label)
);
create index if not exists participants_session_idx on app.participants (session_id);

-- ---------------------------------------------------------------------------
-- Utterances. The highest-volume table: a two-hour meeting produces 1,500-3,000
-- rows. Partitioned monthly from day one -- retrofitting partitioning onto a
-- live table of this size is painful. §4.3
--
-- Postgres requires the partition key in every unique constraint, so the
-- (session_id, seq) uniqueness of the design carries created_at alongside it.
-- All of a session's utterances are written in one pass, so the pair is still
-- unique in practice.
-- ---------------------------------------------------------------------------
create table if not exists app.utterances (
  id                 char(26) not null default app.ulid(),
  session_id         char(26) not null,
  workspace_id       char(26) not null,
  seq                int not null,                   -- ordinal, stable across edits
  speaker_label      text,
  participant_id     char(26),
  start_ms           int not null,
  end_ms             int not null,
  text               text not null,
  text_original      text,                           -- populated only when a human edits
  confidence         real,
  edited_by          char(26),
  edited_at          timestamptz,
  created_at         timestamptz not null default now(),
  primary key (id, created_at),
  unique (session_id, seq, created_at),
  constraint span_valid check (end_ms >= start_ms)
) partition by range (created_at);

create index if not exists utterances_session_idx on app.utterances (session_id, seq);
create index if not exists utterances_text_trgm on app.utterances using gin (text gin_trgm_ops);

-- Monthly partition maintenance. Called by maintenance.partitions (§17.5) and at
-- migration time, so the current and next month always exist.
create or replace function app.ensure_month_partition(tbl regclass, month date)
returns void language plpgsql as $fn$
declare
  start_ts date := date_trunc('month', month)::date;
  end_ts   date := (date_trunc('month', month) + interval '1 month')::date;
  part     text := format('%s_%s', split_part(tbl::text, '.', 2), to_char(start_ts, 'YYYYMM'));
begin
  execute format(
    'create table if not exists app.%I partition of %s for values from (%L) to (%L)',
    part, tbl::text, start_ts, end_ts);
end $fn$;

select app.ensure_month_partition('app.utterances', (now() - interval '1 month')::date);
select app.ensure_month_partition('app.utterances', now()::date);
select app.ensure_month_partition('app.utterances', (now() + interval '1 month')::date);

create table if not exists app.summaries (
  id                 char(26) primary key default app.ulid(),
  session_id         char(26) not null references app.sessions(id) on delete cascade,
  workspace_id       char(26) not null,
  version            int not null,
  template           text not null default 'general', -- general|sales|interview|standup|support
  overview           text not null,
  key_points         jsonb not null default '[]',     -- [{text, citations:[utterance_id]}]
  decisions          jsonb not null default '[]',
  open_questions     jsonb not null default '[]',
  model              text not null,                   -- provider/model/version actually used
  prompt_version     text not null,
  input_tokens       int,
  output_tokens      int,
  generated_at       timestamptz not null default now(),
  edited_at          timestamptz,
  edited_by          char(26) references app.users(id),
  unique (session_id, version)
);
create index if not exists summaries_session_idx on app.summaries (session_id, version desc);

-- owner_participant_id is nullable on purpose. [FR-SUM-011] The extraction prompt
-- leaves the owner empty below a confidence threshold rather than guess: a
-- wrongly-attributed task is the failure that makes users distrust every other
-- action item, and an unattributed one is a two-second fix.
create table if not exists app.action_items (
  id                   char(26) primary key default app.ulid(),
  session_id           char(26) not null references app.sessions(id) on delete cascade,
  workspace_id         char(26) not null,
  text                 text not null,
  owner_participant_id char(26) references app.participants(id) on delete set null,
  owner_confidence     real,
  due_date             date,
  status               text not null default 'open',  -- open|done|dismissed
  source_utterance_id  char(26),
  created_by           char(26) references app.users(id), -- null when model-generated
  created_at           timestamptz not null default now(),
  constraint action_status_known check (status in ('open','done','dismissed'))
);
create index if not exists action_items_lookup_idx
  on app.action_items (workspace_id, status, due_date);
create index if not exists action_items_session_idx on app.action_items (session_id);

-- §5.1 rule A4.
create table if not exists app.session_shares (
  id                 char(26) primary key default app.ulid(),
  session_id         char(26) not null references app.sessions(id) on delete cascade,
  workspace_id       char(26) not null,
  grantee_user_id    char(26) references app.users(id) on delete cascade,
  grantee_email      citext,
  public_token_hash  text unique,                     -- set when shared by link
  can_write          boolean not null default false,
  created_by         char(26) not null references app.users(id),
  created_at         timestamptz not null default now(),
  expires_at         timestamptz,
  revoked_at         timestamptz,
  constraint share_has_grantee check (
    grantee_user_id is not null or grantee_email is not null or public_token_hash is not null)
);
create index if not exists session_shares_grantee_idx on app.session_shares (grantee_user_id)
  where revoked_at is null;

create table if not exists app.exports (
  id                 char(26) primary key default app.ulid(),
  session_id         char(26) not null references app.sessions(id) on delete cascade,
  workspace_id       char(26) not null,
  format             text not null,                   -- pdf|docx|txt|srt
  status             text not null default 'queued',  -- queued|ready|failed
  storage_key        text,
  error_code         text,
  requested_by       char(26) not null references app.users(id),
  created_at         timestamptz not null default now(),
  completed_at       timestamptz,
  constraint export_format_known check (format in ('pdf','docx','txt','srt'))
);

create table if not exists app.notifications (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  workspace_id       char(26),
  kind               text not null,                   -- ready|joined|failed|billing|shared|tasks
  title              text not null,
  body               text not null default '',
  session_id         char(26) references app.sessions(id) on delete cascade,
  read_at            timestamptz,
  created_at         timestamptz not null default now()
);
create index if not exists notifications_user_idx on app.notifications (user_id, created_at desc);
