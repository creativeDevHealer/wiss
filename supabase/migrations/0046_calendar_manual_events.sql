-- 0046_calendar_manual_events.sql
-- [pipeline] Meetings added by hand, edits kept in Wiss, deleted meetings kept
-- hidden, and a sync window that reaches into the past. FR-CAP-001, FR-CAP-003,
-- FR-INT-002, NFR-023, §8.1
--
-- The integrations stay read-only toward Google and Zoom (FR-INT-002): nothing
-- here is ever written back to the provider.
--
-- calendar_events
--   origin            'sync'   read from a connected calendar; integration_id and
--                              external_event_id are set.
--                     'manual' added from the rail's day panel; neither is set. A
--                              manual meeting with a meeting link joins the same
--                              dispatch scan as a synced one.
--   title_overridden  the user edited that part of a synced meeting in Wiss. The
--   time_overridden   sync still reads the event, and keeps the edited title, the
--   link_overridden   edited start and end, or the edited link (with its platform
--                     and meeting key) instead of the provider's. The effective
--                     values live in the ordinary columns, so the scan, the rail
--                     and the day panel read the edited meeting unchanged.
--   hidden_at         a synced meeting the user deleted in Wiss. Kept — the next
--                     sync would otherwise insert it again — with its join
--                     cancelled, and never listed or dispatched.
--   start_known_at    when Wiss first knew the meeting's current start. The sync
--                     now imports the past (from the start of the previous month),
--                     and a meeting first seen after it began must never get a bot
--                     late or be recorded as a missed dispatch: NFR-023's alert is
--                     for meetings Wiss knew about in time. The scan considers only
--                     events whose start was known by five minutes after it (a
--                     meeting added at the last minute still gets its bot). Rows
--                     that exist today keep today's behaviour: their value is their
--                     start, where that is earlier than now.
--
-- integrations.sync_window   the listing window the stored sync token was issued
--                     for (SYNC_WINDOW, lib/calendar.ts). A token from another
--                     window is not used, so the widened window is listed in full
--                     once — whichever of this migration and the code lands first.
--
-- RLS: calendar_events_own (0007) already admits exactly the caller's own rows
-- for every command, manual rows included; nothing about it changes. A
-- restrictive insert policy adds that a new row belongs to one of the caller's
-- workspaces. The sync and the scan run on the service pool, as before.
--
-- Forward-only and idempotent: every statement can run twice.

alter table app.calendar_events alter column integration_id    drop not null;
alter table app.calendar_events alter column external_event_id drop not null;

alter table app.calendar_events add column if not exists origin           text not null default 'sync';
alter table app.calendar_events add column if not exists title_overridden boolean not null default false;
alter table app.calendar_events add column if not exists time_overridden  boolean not null default false;
alter table app.calendar_events add column if not exists link_overridden  boolean not null default false;
alter table app.calendar_events add column if not exists hidden_at        timestamptz;
alter table app.calendar_events add column if not exists start_known_at   timestamptz;

update app.calendar_events set start_known_at = least(now(), starts_at) where start_known_at is null;
alter table app.calendar_events alter column start_known_at set default now();
alter table app.calendar_events alter column start_known_at set not null;

do $$ begin
  alter table app.calendar_events add constraint calendar_events_origin_known
    check (origin in ('sync','manual'));
exception when duplicate_object then null; end $$;

-- A synced row names its calendar and the provider's event; a manual row names neither.
do $$ begin
  alter table app.calendar_events add constraint calendar_events_origin_shape
    check ((origin = 'sync'   and integration_id is not null and external_event_id is not null)
        or (origin = 'manual' and integration_id is null     and external_event_id is null));
exception when duplicate_object then null; end $$;

drop policy if exists calendar_events_member_insert on app.calendar_events;
create policy calendar_events_member_insert on app.calendar_events as restrictive for insert
  with check (workspace_id in (select app.member_workspaces()));

-- The due and missed indexes (0005, 0021) stay as they are: a hidden row carries
-- join_cancelled_at, which both of their predicates already exclude.

alter table app.integrations add column if not exists sync_window text;

comment on column app.calendar_events.origin is
  '''sync'' (from a connected calendar) or ''manual'' (added in Wiss); 0046.';
comment on column app.calendar_events.hidden_at is
  'Deleted in Wiss: never listed or dispatched, and kept so the next sync cannot bring it back.';
comment on column app.calendar_events.start_known_at is
  'When Wiss first knew the current start; a meeting first seen after it began is never dispatched or marked missed.';
comment on column app.integrations.sync_window is
  'The listing window the stored sync token belongs to (lib/calendar.ts SYNC_WINDOW).';
