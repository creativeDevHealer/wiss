-- 0021_calendar_integrations.sql
-- Calendar attendees, join overrides, dispatch bookkeeping, token custody. §8.1, §8.2, §15.1
--
-- calendar_events
--   attendees        [{name, email, organizer, self, response}] — the input to
--                    participants (C15), the organiser recipient and vocabulary
--                    harvesting (FR-ASR-006).
--   organizer_email  the event's organiser, for is_organiser on participants.
--   join_forced      the user asked the bot to join an event the default would
--                    not (POST /calendar/events/:id/join). A later sync recomputes
--                    join_intent from the event and preferences and must not
--                    undo the choice, so it is stored apart from the computed flag.
--   meeting_key      `{platform}:{native meeting id}`. The same meeting can arrive
--                    through Google Calendar and Zoom's own listing; one key is
--                    what stops it getting two bots (§8.2, NFR-023).
--   skip_reason      why the scanner did not dispatch: 'quota' (FR-CAP-004) or
--                    'plan' (auto_join not in the plan). Distinct from
--                    join_cancelled_at, which is the user's own choice.
--   missed_at        NFR-023: the event passed its start with a join intent and no
--                    session. Recorded once, audited, and alertable.
--
-- integrations.expiry_warned_at   integration.expiring is sent once, not hourly.
--
-- pending_revocations   §15.1 "revoke upstream": a disconnection whose provider
--                       revocation failed is retried by the health job rather than
--                       leaving a live grant the user believes they removed.
--
-- pipeline_marks        watermarks for incremental maintenance jobs (the
--                       vocabulary harvest). Not tenant data.

alter table app.calendar_events add column if not exists attendees       jsonb not null default '[]';
alter table app.calendar_events add column if not exists organizer_email citext;
alter table app.calendar_events add column if not exists join_forced     boolean not null default false;
alter table app.calendar_events add column if not exists meeting_key     text;
alter table app.calendar_events add column if not exists skip_reason     text;
alter table app.calendar_events add column if not exists missed_at       timestamptz;

do $$ begin
  alter table app.calendar_events add constraint calendar_events_skip_reason_known
    check (skip_reason is null or skip_reason in ('quota','plan'));
exception when duplicate_object then null; end $$;

create index if not exists calendar_events_meeting_key_idx
  on app.calendar_events (user_id, meeting_key)
  where meeting_key is not null;

-- The missed-dispatch sweep: intent, past start, never dispatched, not yet recorded.
create index if not exists calendar_events_missed_idx on app.calendar_events (starts_at)
  where join_intent and join_cancelled_at is null and dispatched_session_id is null
    and missed_at is null;

alter table app.integrations add column if not exists expiry_warned_at timestamptz;

create table if not exists app.pending_revocations (
  id               char(26) primary key default app.ulid(),
  user_id          char(26) not null,
  workspace_id     char(26) not null,
  kind             app.integration_kind not null,
  token_enc        bytea not null,                   -- envelope-encrypted, §4.5
  token_type       text not null default 'access',
  attempts         int not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_error       text,
  created_at       timestamptz not null default now(),
  constraint pending_revocations_token_type check (token_type in ('access','refresh'))
);
create index if not exists pending_revocations_due_idx on app.pending_revocations (next_attempt_at);

-- Tenant-owned (it carries workspace_id) but never readable through the API:
-- it holds a token. RLS forced, no policy, and the API role revoked — only the
-- service pool (the health job, the disconnect path) reaches it.
alter table app.pending_revocations enable row level security;
alter table app.pending_revocations force row level security;
revoke all on app.pending_revocations from wiss_api;

create table if not exists app.pipeline_marks (
  name        text primary key,
  mark        timestamptz not null,
  updated_at  timestamptz not null default now()
);
alter table app.pipeline_marks enable row level security;
alter table app.pipeline_marks force row level security;
revoke all on app.pipeline_marks from wiss_api;

comment on column app.calendar_events.join_forced is
  'The user asked for the bot on this event; survives a sync that recomputes join_intent.';
comment on column app.calendar_events.meeting_key is
  '{platform}:{native meeting id}; de-duplicates one meeting seen through two integrations.';
