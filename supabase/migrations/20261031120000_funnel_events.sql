-- 20261031120000_funnel_events.sql
-- [growth] First-party acquisition funnel: visit -> onboarding questions ->
-- signup -> paywall -> checkout -> trial_activated.
--
-- One append-only table, each milestone deduplicated BY THE DATABASE (unique
-- partial indexes), so a reload, a double click, a redelivered webhook or a
-- second device can never count twice:
--   visit               one row per page load id (no cookie, no person-level id)
--   onboarding_started  once per onboarding flow (the guest draft's flow id)
--   signup              once per account (written where the account is created)
--   paywall_viewed      once per account
--   checkout_opened     once per workspace (its first payment page)
--   trial_activated     once per workspace, written ONLY by the payment
--                       provider's webhook, in the same transaction that
--                       applies the subscription (livemode recorded)
--
-- Privacy: no IP, no user agent, no full referrer URL (host only), no free
-- text beyond length-clamped UTM labels, nothing from meetings. A missing
-- source stays null and is reported as "unknown".
--
-- Tests are separated at read time (lib/server/funnel.ts): livemode false,
-- or an account listed in ADMIN_EMAILS / TEST_ACCOUNT_EMAILS.
--
-- NOTE [launch]: prepared as a FILE ONLY by the task that wrote it; applied
-- with the ordinary `npm run migrate` as part of the deploy plan. Until it
-- runs every writer is a no-op (savepoint / best-effort) and the product is
-- unchanged.

create table if not exists app.funnel_events (
  id             char(26) primary key default app.ulid(),
  event          text not null,
  occurred_at    timestamptz not null default now(),
  -- Who, as far as known at that moment. No FKs: the record that something
  -- happened outlives the account row, like audit_log.
  flow_id        text,
  user_id        char(26),
  workspace_id   char(26),
  -- First-touch acquisition labels, sanitised by the writer.
  source         text,
  medium         text,
  campaign       text,
  content        text,
  term           text,
  referrer_host  text,
  landing_path   text,
  -- False only for a provider test-mode event (trial_activated).
  livemode       boolean not null default true,
  -- When the browser confirmed the matching Meta pixel event was sent, so a
  -- second device never reports the same conversion again.
  meta_reported_at timestamptz,
  meta           jsonb not null default '{}'::jsonb,
  constraint funnel_event_known check (event in
    ('visit', 'onboarding_started', 'signup', 'paywall_viewed', 'checkout_opened', 'trial_activated')),
  constraint funnel_labels_short check (
    coalesce(length(source), 0) <= 100 and coalesce(length(medium), 0) <= 100
    and coalesce(length(campaign), 0) <= 100 and coalesce(length(content), 0) <= 100
    and coalesce(length(term), 0) <= 100 and coalesce(length(referrer_host), 0) <= 100
    and coalesce(length(landing_path), 0) <= 200 and coalesce(length(flow_id), 0) <= 64)
);

create index if not exists funnel_events_time_idx on app.funnel_events (event, occurred_at desc);

create unique index if not exists funnel_once_per_flow
  on app.funnel_events (event, flow_id)
  where event in ('visit', 'onboarding_started') and flow_id is not null;
create unique index if not exists funnel_once_per_user
  on app.funnel_events (event, user_id)
  where event in ('signup', 'paywall_viewed') and user_id is not null;
create unique index if not exists funnel_once_per_workspace
  on app.funnel_events (event, workspace_id)
  where event in ('checkout_opened', 'trial_activated') and workspace_id is not null;

-- Only the service pool touches it (same posture as the ops tables, 0054).
alter table app.funnel_events enable row level security;
alter table app.funnel_events force row level security;
revoke all on app.funnel_events from wiss_api;

-- Backfill, deduplicated by the same indexes:
-- signups from the accounts themselves (no attribution was recorded then)…
insert into app.funnel_events (event, occurred_at, user_id, workspace_id)
select 'signup', u.created_at, u.id,
       (select m.workspace_id from app.memberships m
         where m.user_id = u.id and m.revoked_at is null
         order by m.accepted_at nulls last limit 1)
  from app.users u
 where u.created_at >= '2026-10-01'
on conflict do nothing;

-- …and trials ONLY from the provider's own subscription events still held in
-- webhook_events (kept 30 days), never from local state.
insert into app.funnel_events (event, occurred_at, workspace_id, livemode, meta)
select distinct on (w.payload->'data'->'object'->'metadata'->>'workspace_id')
       'trial_activated', w.occurred_at,
       w.payload->'data'->'object'->'metadata'->>'workspace_id',
       coalesce((w.payload->'data'->'object'->>'livemode')::boolean, true),
       jsonb_build_object('backfilled', true,
                          'interval', w.payload->'data'->'object'->'metadata'->>'interval')
  from app.webhook_events w
 where w.event_type in ('customer.subscription.created', 'customer.subscription.updated')
   and w.payload->'data'->'object'->>'status' = 'trialing'
   and w.payload->'data'->'object'->'metadata'->>'workspace_id' ~ '^[0-9A-Z]{26}$'
 order by w.payload->'data'->'object'->'metadata'->>'workspace_id', w.occurred_at
on conflict do nothing;
