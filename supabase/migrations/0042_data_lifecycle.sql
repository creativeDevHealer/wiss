-- 0042_data_lifecycle.sql                                                [ops]
--
-- Data lifecycle, §21:
--
--   1. Media retention per workspace (NFR-047). The previous sweep read
--      workspaces.retention_days and soft-deleted *whole sessions* — transcripts
--      and summaries included — which is the opposite of the requirement: the
--      enterprise ask is "delete the recording, keep the notes". Retention is
--      now media-only, in the four steps §21.1 names (30 / 90 / 365 days or
--      never), and a session records when its media was retired.
--   2. Delivery records survive a session purge (§21.2: "retain: audit rows,
--      quota ledger entries, delivery records"). app.deliveries cascaded on
--      session delete, so the purge destroyed the one record of who was sent a
--      meeting's summary.
--   3. Audit partitions age out, never younger than 13 months (NFR-034 asks
--      for at least 12).

-- ---------------------------------------------------------------------------
-- 1. Media retention
-- ---------------------------------------------------------------------------
alter table app.workspaces add column if not exists media_retention_days int;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'workspaces_media_retention_allowed'
       and conrelid = 'app.workspaces'::regclass
  ) then
    alter table app.workspaces
      add constraint workspaces_media_retention_allowed
      check (media_retention_days is null or media_retention_days in (30, 90, 365));
  end if;
end $$;

comment on column app.workspaces.media_retention_days is
  'NFR-047: days after a meeting ends before its media (raw, canonical, playback) is deleted. '
  'Transcripts, summaries and action items are kept. null = keep media while the account is active.';

-- Carry an existing setting across, rounded *up* to the next allowed step so no
-- workspace ends up deleting sooner than it asked to. retention_days is then
-- cleared: nothing reads it any more, and leaving a value there would suggest
-- sessions are still being deleted on that schedule.
update app.workspaces
   set media_retention_days = case
         when retention_days <= 30  then 30
         when retention_days <= 90  then 90
         when retention_days <= 365 then 365
         else null
       end,
       retention_days = null
 where retention_days is not null;

comment on column app.workspaces.retention_days is
  'Superseded by media_retention_days (0042). Not read by the retention sweep.';

alter table app.sessions add column if not exists media_expired_at timestamptz;
comment on column app.sessions.media_expired_at is
  'When the media-retention sweep deleted this session''s media. Transcript and summary remain.';

-- The sweep's scan: live sessions that still hold media, oldest first.
create index if not exists sessions_media_held_idx
  on app.sessions (workspace_id, created_at)
  where deleted_at is null
    and media_expired_at is null
    and (media_key is not null or canonical_key is not null or playback_key is not null);

-- ---------------------------------------------------------------------------
-- 2. Deliveries outlive the session they were for
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'deliveries_session_id_fkey'
       and conrelid = 'app.deliveries'::regclass
       and confdeltype = 'c'
  ) then
    alter table app.deliveries drop constraint deliveries_session_id_fkey;
    alter table app.deliveries
      add constraint deliveries_session_id_fkey
      foreign key (session_id) references app.sessions(id) on delete set null;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Audit partitions age out at 13 months, never sooner
-- ---------------------------------------------------------------------------
-- Drops monthly audit partitions whose *entire* range is older than
-- `keep_months` (floored at 13, whatever the caller passes). Called by
-- maintenance.partitions. Returns the names it dropped.
create or replace function app.drop_expired_audit_partitions(keep_months int default 13)
returns setof text
language plpgsql
set search_path = app, pg_catalog
as $fn$
declare
  part   record;
  upper_bound date;
  cutoff date := (date_trunc('month', now()) - make_interval(months => greatest(coalesce(keep_months, 13), 13)))::date;
begin
  for part in
    select c.relname, n.nspname
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_namespace n on n.oid = c.relnamespace
     where i.inhparent = 'app.audit_log'::regclass
  loop
    -- ensure_month_partition names them audit_log_YYYYMM; anything else is
    -- left alone rather than guessed at.
    continue when part.relname !~ '^audit_log_[0-9]{6}$';
    upper_bound := (to_date(right(part.relname, 6), 'YYYYMM') + interval '1 month')::date;
    if upper_bound <= cutoff then
      execute format('drop table if exists %I.%I', part.nspname, part.relname);
      return next part.relname;
    end if;
  end loop;
end
$fn$;
revoke all on function app.drop_expired_audit_partitions(int) from wiss_api;
