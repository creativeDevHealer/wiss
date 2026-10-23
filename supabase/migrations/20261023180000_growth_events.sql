-- 20261023180000_growth_events.sql
-- [growth] First-party acquisition and funnel events for the launch dashboard.
--
-- One append-only table: entries to the site (by source), signups, calendar
-- connections, first meetings, checkout opens, trial starts and first
-- payments — each with a timestamp and the account's first-touch source.
--
-- Privacy by construction: no cookie and no browser storage anywhere in the
-- flow; no IP, no user agent, no full referrer URL (host only); labels
-- length-clamped by the writer (src/lib/growth); visitor_id is a random
-- per-page-load value that only de-duplicates a single load's beacons. A
-- missing source stays null and the dashboard shows it as its own "unknown"
-- bucket.
--
-- The app writes rows best-effort via the service pool: until this migration
-- runs, the product works unchanged and only measurement is missing.
--
-- NOTE [launch]: prepared as a FILE ONLY — not applied to production by the
-- task that wrote it. Apply later with the ordinary `npm run migrate`.

create table if not exists app.growth_events (
  id             char(26) primary key default app.ulid(),
  event          text not null,
  occurred_at    timestamptz not null default now(),
  -- Who, as far as is known at that moment. No FKs on purpose: like
  -- audit_log, the record that something happened outlives the account row.
  visitor_id     text,
  user_id        char(26),
  workspace_id   char(26),
  -- First-touch labels, already sanitised by the writer.
  source         text,
  medium         text,
  campaign       text,
  content        text,
  term           text,
  referrer_host  text,
  landing_path   text,
  meta           jsonb not null default '{}'::jsonb,
  constraint growth_event_known check (event in
    ('visit', 'signup', 'calendar_connected', 'first_meeting',
     'checkout_opened', 'trial_started', 'payment_completed')),
  constraint growth_labels_short check (
    coalesce(length(source), 0) <= 100 and coalesce(length(medium), 0) <= 100
    and coalesce(length(campaign), 0) <= 100 and coalesce(length(content), 0) <= 100
    and coalesce(length(term), 0) <= 100 and coalesce(length(referrer_host), 0) <= 100
    and coalesce(length(landing_path), 0) <= 200 and coalesce(length(visitor_id), 0) <= 64)
);

-- The dashboard reads by time, then slices by event and source.
create index if not exists growth_events_time_idx on app.growth_events (occurred_at desc);
create index if not exists growth_events_event_time_idx on app.growth_events (event, occurred_at desc);

-- Milestones happen once. A redelivered webhook or a double-submitted form
-- must not count twice, so uniqueness is the table's problem, not the
-- writer's discipline: once per user for the user milestones, once per
-- workspace for the billing ones. 'visit' and 'checkout_opened' repeat freely.
create unique index if not exists growth_once_per_user
  on app.growth_events (event, user_id)
  where event in ('signup', 'calendar_connected', 'first_meeting') and user_id is not null;
create unique index if not exists growth_once_per_workspace
  on app.growth_events (event, workspace_id)
  where event in ('trial_started', 'payment_completed') and workspace_id is not null;

-- Same posture as the ops tables (0054): only the service pool touches this.
-- The API role can neither read a stranger's acquisition trail nor write one.
alter table app.growth_events enable row level security;
alter table app.growth_events force row level security;
revoke all on app.growth_events from wiss_api;
