-- 0020_capture_pipeline.sql
-- What the capture → ingest → transcription path needs to be honest. §7, §8, §9
--
-- sessions
--   assistant_override     C2: a per-meeting {meeting_type, objective, style} the
--                          live assistant reads instead of the profile default.
--   sweep_count            §7.1 "re-enqueue; fail after N sweeps". The sweeper used
--                          to count `session.failed` audit rows, which a requeue
--                          never writes — so it requeued forever. Reset on every
--                          status change by sessions.transition().
--   diarized               whether speakers were separated (FR-ASR-011). False
--                          travels to the interface so it can say "speakers were
--                          not separated" rather than show invented ones.
--   transcript_provenance  where the transcript of record came from — the batch
--                          recogniser, or the meeting bot's own segments when the
--                          provider never produced a recording — and the
--                          provider's service provenance on completion.
--   provider_transcript_key  media-raw object holding the bot provider's own
--                          segments and participants, snapshotted at capture end:
--                          the speaker names of FR-ASR-012 and the fallback
--                          transcript, durable before the provider purges them.
--   delayed_at             set once when a processing stage passes the hard ceiling
--                          of requirements §5.3, so a slow session surfaces a status
--                          of its own rather than appearing to hang (NFR-010).
--   chunk_mime, chunks_signed, chunk_count, last_chunk_at
--                          FR-CAP-024 / §8.3 incremental browser upload: chunks go
--                          to storage keyed (session_id, chunk_seq); the close
--                          carries the expected count; the sweeper finalises from
--                          whatever exists when the close never arrives.
--   provider_last_segment_at  FR-CAP-008 idle leave: when the bot last heard speech.
--   leave_requested_at     a leave was asked of the provider (idle, hard cap,
--                          overrun, user stop); the recording grace starts here.
--   provider_completed_at  the provider reported the meeting over. "Done" is not
--                          "recording ready": the grace window counts from here.
--
-- users
--   recording_consent_accepted_at / _version   FR-CAP-041: the account holder's
--                          affirmative acceptance of responsibility for obtaining
--                          every participant's consent, recorded before first use.

alter table app.sessions add column if not exists assistant_override      jsonb;
alter table app.sessions add column if not exists sweep_count             int not null default 0;
alter table app.sessions add column if not exists diarized                boolean;
alter table app.sessions add column if not exists transcript_provenance   jsonb;
alter table app.sessions add column if not exists provider_transcript_key text;
alter table app.sessions add column if not exists delayed_at              timestamptz;
alter table app.sessions add column if not exists chunk_mime              text;
alter table app.sessions add column if not exists chunks_signed           int not null default 0;
alter table app.sessions add column if not exists chunk_count             int;
alter table app.sessions add column if not exists last_chunk_at           timestamptz;
alter table app.sessions add column if not exists provider_last_segment_at timestamptz;
alter table app.sessions add column if not exists provider_last_segment_end_ms int;
alter table app.sessions add column if not exists leave_requested_at      timestamptz;
alter table app.sessions add column if not exists provider_completed_at   timestamptz;

do $$ begin
  alter table app.sessions add constraint sessions_chunks_sane
    check (chunks_signed >= 0 and (chunk_count is null or chunk_count between 0 and 100000));
exception when duplicate_object then null; end $$;

-- The bot webhook names a provider meeting id; external_bot_id is
-- `vexa:{meeting_id}:{platform}:{native_id}`, found by prefix.
create index if not exists sessions_bot_prefix_idx
  on app.sessions (external_bot_id text_pattern_ops)
  where external_bot_id is not null;

-- The orphaned-browser-recording sweep rides this.
create index if not exists sessions_browser_capturing_idx
  on app.sessions (last_chunk_at)
  where source = 'browser' and status = 'capturing';

comment on column app.sessions.assistant_override is
  'C2: per-meeting assistant settings {meeting_type, objective, style}; null = the profile.';
comment on column app.sessions.sweep_count is
  '§7.1 sweeper re-enqueues since the last status change; reset by every transition.';
comment on column app.sessions.transcript_provenance is
  'Where the transcript of record came from (asr | provider_transcript) and provider service provenance.';

alter table app.users add column if not exists recording_consent_accepted_at timestamptz;
alter table app.users add column if not exists recording_consent_version     text;

comment on column app.users.recording_consent_accepted_at is
  'FR-CAP-041: when the account holder accepted responsibility for participant consent.';
