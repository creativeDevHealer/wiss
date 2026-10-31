-- 20261101120000_meta_capi.sql
-- [growth] Server-side Meta Conversions API, behind explicit consent.
--
-- app.marketing_consents: the signed-in user's own choice in privacy
-- settings ("Allow measurement" / "No measurement"), one row per user. It is
-- written ONLY by POST /privacy/marketing-consent, which only the settings
-- buttons call. Nothing infers it: no default, no cookie import, no banner.
-- No row, or granted = false, means nothing is sent from the server. The
-- history of choices is in app.audit_log (consent.changed, category meta_measurement).
-- The Meta browser identifiers (_fbp/_fbc, set only after the same consent)
-- and the browser's user agent are kept here to match server events to the
-- browser's; a revocation erases them.
--
-- app.meta_capi_events: one row per conversion considered for the
-- Conversions API, created only at the moment the conversion happens (a new
-- account, or a trial the payment webhook just recorded), and only while the
-- META_CAPI_ENABLED switch is on. So nothing historical or backfilled can
-- ever be sent: there is no backfill here, and switching on later starts
-- from that moment. event_id is the same id the browser pixel sends, so Meta
-- deduplicates the pair; it is unique here, so a conversion is sent at most
-- once. Each row is sent by a job (marketing.meta_capi) that re-checks
-- consent at send time.
--
-- Nothing from meetings, no email, phone, name, IP or account id is stored
-- or sent.

create table if not exists app.marketing_consents (
  user_id      char(26) primary key references app.users (id) on delete cascade,
  granted      boolean not null,
  decided_at   timestamptz not null default now(),
  fbp          text,
  fbc          text,
  user_agent   text,
  updated_at   timestamptz not null default now(),
  constraint marketing_consent_ids_shape check (
    (fbp is null or fbp ~ '^fb\.1\.[0-9]{10,16}\.[0-9]{1,20}$')
    and (fbc is null or fbc ~ '^fb\.1\.[0-9]{10,16}\.[A-Za-z0-9_-]{5,500}$')
    and coalesce(length(user_agent), 0) <= 512),
  constraint marketing_consent_revoked_clean check (
    granted or (fbp is null and fbc is null and user_agent is null))
);

create table if not exists app.meta_capi_events (
  id           char(26) primary key default app.ulid(),
  event_id     text not null unique,
  event_name   text not null,
  user_id      char(26) not null references app.users (id) on delete cascade,
  workspace_id char(26),
  -- When the conversion actually happened (Meta's event_time), never the send time.
  event_time   timestamptz not null,
  source_url   text not null,
  -- False only for a payment-provider test-mode trial.
  livemode     boolean not null default true,
  -- queued -> sent | skipped | failed | cancelled
  status       text not null default 'queued',
  reason       text,
  attempts     integer not null default 0,
  test_event_code text,
  -- Meta's documented reply: events_received and fbtrace_id only.
  response     jsonb,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz,
  constraint meta_capi_event_known check (event_name in ('CompleteRegistration', 'StartTrial')),
  constraint meta_capi_status_known check (status in ('queued', 'sent', 'skipped', 'failed', 'cancelled')),
  constraint meta_capi_event_id_shape check (
    event_id ~ '^(registration-[0-9a-f]{64}|[0-9A-Z]{26})$'),
  constraint meta_capi_source_url check (
    source_url in ('https://app.wiss.co.il/register', 'https://app.wiss.co.il/onboarding'))
);

create index if not exists meta_capi_events_user_idx on app.meta_capi_events (user_id, status);
create index if not exists meta_capi_events_time_idx on app.meta_capi_events (created_at desc);

alter table app.marketing_consents enable row level security;
alter table app.marketing_consents force row level security;
alter table app.meta_capi_events enable row level security;
alter table app.meta_capi_events force row level security;
revoke all on app.marketing_consents from wiss_api, anon, authenticated;
revoke all on app.meta_capi_events from wiss_api, anon, authenticated;
