-- 0025_meetings.sql
-- The meeting workspace. [meetings]
--
--   1. FR-MTG-006  transcripts no longer survive deletion: utterances cascade.
--   2. §9.4        one search key, mirrored in SQL, indexed for trigram search.
--   3. FR-SUM-002/004/005/007  overview citations, template sections, length,
--                  and the "primary" version rule of §10.5.
--   4. FR-SUM-012  action-item provenance and soft delete (undo).
--   5. FR-MTG-007  clips are real excerpts, rendered by a job.
--   6. FR-MTG-002  silences are computed once and cached.
--   7. §10.5       regeneration runs, so a regeneration has a visible state.
--
-- Forward-only and idempotent. Every new table reaches app.sessions through
-- readable_session_ids() / writable_session_ids() (0009), so §5.1 is still
-- stated exactly once.

-- ---------------------------------------------------------------------------
-- 1. FR-MTG-006 — utterances cascade with their session.
--
-- The purge job deletes the sessions row; every other child table already had
-- ON DELETE CASCADE, and utterances — the transcript itself — had no foreign
-- key at all, so the words of a deleted meeting outlived it. Partitioned tables
-- support outbound foreign keys (the FK is cloned onto every partition, present
-- and future). Orphans from past purges are removed first, or the constraint
-- could not be validated.
-- ---------------------------------------------------------------------------
delete from app.utterances u
 where not exists (select 1 from app.sessions s where s.id = u.session_id);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'utterances_session_fk') then
    alter table app.utterances
      add constraint utterances_session_fk
      foreign key (session_id) references app.sessions(id) on delete cascade;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. §9.4 — the search key, in SQL.
--
-- hebrew.ts#searchKey is what every search compares: niqqud stripped, final
-- forms folded, geresh/gershayim (and their ASCII lookalikes) removed, Latin
-- lowercased, punctuation to spaces. This is the same function for the column
-- side of a comparison, so "שלום" finds "שלום," and "שָׁלוֹם", and "צה״ל" finds
-- "צה\"ל". Stored text is already NFC (normaliseForStorage runs before every
-- write), which is why normalisation to NFC is not repeated here.
--
-- Immutable, so it can back an expression index. search_path pinned (0010).
-- ---------------------------------------------------------------------------
create or replace function app.search_key(t text) returns text
language sql immutable strict parallel safe
set search_path = pg_catalog
as $fn$
  -- Escapes rather than literal characters: half of these are invisible or
  -- right-to-left, and a literal is unreviewable.
  select btrim(
    regexp_replace(
      regexp_replace(
        lower(
          translate(
            regexp_replace(
              regexp_replace(
                regexp_replace(
                  translate(
                    t,
                    -- maqaf → hyphen, paseq and sof pasuq → space, Arabic-Indic
                    -- and extended digits → ASCII. Nun hafukha and the bidi
                    -- controls have no counterpart in the second list, so
                    -- translate() drops them.
                    E'־׀׃'
                      || E'٠١٢٣٤٥٦٧٨٩'
                      || E'۰۱۲۳۴۵۶۷۸۹'
                      || E'׆‎‏‪‫‬‭‮⁦⁧⁨⁩؜',
                    '-  ' || '01234567890123456789'),
                  -- vowel points and cantillation
                  E'[֑-ׇ]', '', 'g'),
                -- a quote-like mark between Hebrew letters is a gershayim: gone
                E'([א-ת])["“”„″]([א-ת])', E'\\1\\2', 'g'),
              -- an apostrophe-like mark after a Hebrew letter is a geresh: gone
              E'([א-ת])[''’‘`´]', E'\\1', 'g'),
            -- final forms fold to their base (ך ם ן ף ץ → כ מ נ פ צ);
            -- geresh and gershayim (׳ ״) have no counterpart and are dropped
            E'ךםןףץ׳״',
            E'כמנפצ')),
        -- everything that is not a letter, a digit, whitespace or a hyphen
        E'[^0-9A-Za-zÀ-ÖØ-öø-ɏͰ-ϿЀ-ӿא-תװ-ײؠ-ي[:space:]-]',
        ' ', 'g'),
      E'[[:space:]]+', ' ', 'g'));
$fn$;

-- Trigram indexes on the key, for the archive search (title + content), the
-- lexical half of retrieval (§11.2) and in-session search. A partitioned
-- parent's index is created on every partition.
create index if not exists utterances_search_key_trgm
  on app.utterances using gin (app.search_key(text) gin_trgm_ops);
create index if not exists sessions_title_search_key_trgm
  on app.sessions using gin (app.search_key(title) gin_trgm_ops);

-- The archive filters on when a meeting happened, not when its row was made.
create index if not exists sessions_started_idx
  on app.sessions (workspace_id, (coalesce(started_at, created_at)) desc)
  where deleted_at is null;

-- ---------------------------------------------------------------------------
-- 3. Summaries. FR-SUM-002, FR-SUM-005, FR-SUM-007, §10.5
-- ---------------------------------------------------------------------------
alter table app.summaries
  add column if not exists overview_citations jsonb not null default '[]',
  add column if not exists sections           jsonb not null default '{}',
  add column if not exists length             text  not null default 'standard',
  add column if not exists adopted_at         timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'summary_length_known') then
    alter table app.summaries
      add constraint summary_length_known check (length in ('brief', 'standard', 'detailed'));
  end if;
end $$;

comment on column app.summaries.overview_citations is
  'Utterance ids supporting the overview paragraph. FR-SUM-002.';
comment on column app.summaries.sections is
  'Template-specific sections, e.g. {"objections":[{text,citations}], "next_steps":[…]}. FR-SUM-005.';
comment on column app.summaries.adopted_at is
  'Set when a user chooses this version as the one shown, sent and exported. §10.5.';

-- The version a meeting shows, sends and exports. §10.5: a user-edited
-- summary is never replaced by regeneration — the new version is offered
-- alongside — so the primary is the most recently edited-or-adopted version,
-- and only when nothing was ever edited or adopted, the newest one.
--
-- Not security definer: under the API role it sees only rows RLS admits.
create or replace function app.primary_summary_id(sid char(26)) returns char(26)
language sql stable
set search_path = app, pg_catalog
as $fn$
  select id from app.summaries
   where session_id = sid
   order by greatest(edited_at, adopted_at) desc nulls last, version desc
   limit 1
$fn$;

-- ---------------------------------------------------------------------------
-- 4. Action items. FR-SUM-012, §10.1
-- ---------------------------------------------------------------------------
alter table app.action_items
  add column if not exists prompt_version text,
  add column if not exists model          text,
  add column if not exists deleted_at     timestamptz;

comment on column app.action_items.deleted_at is
  'Soft delete, so a deletion can be undone. A deleted row also stops regeneration re-adding the same commitment.';

create index if not exists action_items_open_idx
  on app.action_items (session_id) where deleted_at is null;

-- ---------------------------------------------------------------------------
-- 5. Clips. FR-MTG-007
--
-- 0013 modelled a clip as a range over the full recording and let the public
-- page limit playback in the browser — which signed the whole meeting's media
-- to anyone holding the link. A clip is now its own object in the exports
-- bucket, cut by a job; the public view signs that object and nothing else.
-- ---------------------------------------------------------------------------
alter table app.session_shares
  add column if not exists clip_status text,
  add column if not exists clip_key    text,
  add column if not exists clip_mime   text,
  add column if not exists clip_error  text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'share_clip_status_known') then
    alter table app.session_shares
      add constraint share_clip_status_known
      check (clip_status is null or clip_status in ('pending', 'ready', 'failed'));
  end if;
end $$;

-- A ranged share grants the range, not the meeting. Clause A4 used to admit a
-- person-mode clip's recipient to the whole session; ranged shares are now
-- excluded from the grant set (and the API issues clips by link only).
create or replace function app.shared_session_ids() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $fn$
  select session_id from app.session_shares
   where grantee_user_id = app.current_user_id()
     and revoked_at is null
     and range_start_ms is null
     and (expires_at is null or expires_at > now())
$fn$;

-- ---------------------------------------------------------------------------
-- Exports gain WebVTT. FR-MTG-004
-- ---------------------------------------------------------------------------
alter table app.exports drop constraint if exists export_format_known;
alter table app.exports
  add constraint export_format_known check (format in ('pdf', 'docx', 'txt', 'srt', 'vtt'));

-- ---------------------------------------------------------------------------
-- 6. Cached media analysis. FR-MTG-002 skip-silence
--
-- Computed once by the media.silences job (ffmpeg silencedetect over the
-- stored media) and read by the player. Written only by workers.
-- ---------------------------------------------------------------------------
create table if not exists app.session_media (
  session_id     char(26) primary key references app.sessions(id) on delete cascade,
  workspace_id   char(26) not null,
  source_sha256  text,
  silences       jsonb not null default '[]',   -- [{start_ms, end_ms}]
  computed_at    timestamptz,
  error          text
);

alter table app.session_media enable row level security;
alter table app.session_media force row level security;
drop policy if exists session_media_read on app.session_media;
create policy session_media_read on app.session_media for select
  using (session_id in (select app.readable_session_ids()));

-- ---------------------------------------------------------------------------
-- 7. Regeneration runs. §10.5, FR-SUM-004
--
-- A regeneration of a `ready` meeting does not move the session (§7.1: there
-- is no edge back from ready), so without a row of its own a regeneration had
-- no state to show and no way to say it failed.
-- ---------------------------------------------------------------------------
create table if not exists app.summary_runs (
  id            char(26) primary key default app.ulid(),
  session_id    char(26) not null references app.sessions(id) on delete cascade,
  workspace_id  char(26) not null,
  template      text not null default 'general',
  length        text not null default 'standard',
  status        text not null default 'queued',
  error_code    text,
  version       int,
  forced        boolean not null default false,
  requested_by  char(26) references app.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  constraint summary_run_status_known check (status in ('queued', 'running', 'done', 'failed')),
  constraint summary_run_length_known check (length in ('brief', 'standard', 'detailed'))
);
create index if not exists summary_runs_session_idx
  on app.summary_runs (session_id, created_at desc);

alter table app.summary_runs enable row level security;
alter table app.summary_runs force row level security;
drop policy if exists summary_runs_read on app.summary_runs;
drop policy if exists summary_runs_write on app.summary_runs;
create policy summary_runs_read on app.summary_runs for select
  using (session_id in (select app.readable_session_ids()));
create policy summary_runs_write on app.summary_runs for all
  using (session_id in (select app.writable_session_ids()))
  with check (session_id in (select app.writable_session_ids()));

-- ---------------------------------------------------------------------------
-- Chat turns name the knowledge-base documents an answer drew on. C17
-- ---------------------------------------------------------------------------
alter table app.chat_turns
  add column if not exists sources jsonb not null default '[]',
  add column if not exists intent  text;

-- ---------------------------------------------------------------------------
-- Grants. 0007's default privileges cover new tables; stated so this file
-- reads complete on its own.
-- ---------------------------------------------------------------------------
grant select on app.session_media to wiss_api;
grant select, insert, update, delete on app.summary_runs to wiss_api;
grant execute on function app.search_key(text) to wiss_api;
grant execute on function app.primary_summary_id(char) to wiss_api;
grant execute on function app.shared_session_ids() to wiss_api;
