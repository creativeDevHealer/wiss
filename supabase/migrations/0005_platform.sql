-- 0005_platform.sql
-- Integrations, calendar, quota ledger, delivery, consent, billing, audit. §4.5, §14

create table if not exists app.integrations (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  kind               app.integration_kind not null,
  external_account   text,                           -- provider account identifier or email
  scopes             text[] not null default '{}',
  access_token_enc   bytea,                          -- envelope-encrypted, key in the secret manager
  refresh_token_enc  bytea,
  token_expires_at   timestamptz,
  status             app.integration_status not null default 'active',
  last_sync_at       timestamptz,
  sync_cursor        text,                           -- provider delta/sync token
  last_error         text,
  created_at         timestamptz not null default now(),
  unique (user_id, kind)
);

-- OAuth state, so a callback can be tied back to the request that started it.
create table if not exists app.oauth_states (
  state              text primary key,
  user_id            char(26) not null references app.users(id) on delete cascade,
  workspace_id       char(26) not null,
  kind               app.integration_kind not null,
  code_verifier      text,
  redirect_to        text,
  created_at         timestamptz not null default now(),
  expires_at         timestamptz not null
);

create table if not exists app.calendar_events (
  id                    char(26) primary key default app.ulid(),
  user_id               char(26) not null references app.users(id) on delete cascade,
  workspace_id          char(26) not null,
  integration_id        char(26) not null references app.integrations(id) on delete cascade,
  external_event_id     text not null,
  title                 text,
  starts_at             timestamptz not null,
  ends_at               timestamptz,
  conference_url        text,
  platform              app.meeting_platform,
  is_all_day            boolean not null default false,
  self_response         text,                        -- accepted|declined|tentative|needs_action
  join_intent           boolean not null default false,
  join_cancelled_at     timestamptz,
  dispatched_session_id char(26) references app.sessions(id) on delete set null,
  updated_at            timestamptz not null default now(),
  unique (integration_id, external_event_id)
);

-- The index the dispatch scanner rides: events due to be joined and not yet handled.
create index if not exists calendar_events_due_idx on app.calendar_events (starts_at)
  where join_intent and join_cancelled_at is null and dispatched_session_id is null;
create index if not exists calendar_events_user_idx on app.calendar_events (user_id, starts_at);

alter table app.sessions drop constraint if exists sessions_calendar_event_id_fkey;
alter table app.sessions add constraint sessions_calendar_event_id_fkey
  foreign key (calendar_event_id) references app.calendar_events(id) on delete set null;

-- ---------------------------------------------------------------------------
-- Quota ledger. §14.1 -- balance is the sum of signed entries [ADR-05]; there is
-- no counter to drift. Grants and top-ups positive, holds and consumes negative,
-- a release the positive inverse of its hold.
-- ---------------------------------------------------------------------------
create table if not exists app.quota_ledger (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  period             char(7) not null,               -- 'YYYY-MM', Asia/Jerusalem calendar month
  kind               app.ledger_kind not null,
  seconds            bigint not null,                -- signed
  session_id         char(26) references app.sessions(id) on delete set null,
  hold_id            char(26),                       -- links release/consume back to its hold
  expires_at         timestamptz,                    -- top-ups expire, §17.5
  note               text,
  created_at         timestamptz not null default now()
);
create index if not exists quota_ledger_period_idx on app.quota_ledger (workspace_id, period);

-- At most one hold, one consume and one release per session for all time, so a
-- redelivered job cannot double-charge. §14.2
create unique index if not exists quota_ledger_once_per_session
  on app.quota_ledger (session_id, kind)
  where kind in ('hold','consume','release');

create or replace function app.quota_balance(ws char(26), p char(7))
returns bigint language sql stable as $fn$
  select coalesce(sum(seconds), 0)::bigint from app.quota_ledger
   where workspace_id = ws and period = p
$fn$;

-- The Asia/Jerusalem calendar month, deliberately: a user told their quota resets
-- on the 1st means their 1st. UTC midnight would reset two or three hours early
-- depending on DST. §17.5
create or replace function app.quota_period(at timestamptz default now())
returns char(7) language sql stable as $fn$
  select to_char(at at time zone 'Asia/Jerusalem', 'YYYY-MM')::char(7)
$fn$;

-- ---------------------------------------------------------------------------
-- Entitlements. §14.4 -- one source of truth, read by enforcement, by the
-- pricing page and by the settings checklist. A null price means "not
-- purchasable" and must never render as zero. [FR-BIL-011]
-- ---------------------------------------------------------------------------
create table if not exists app.plans (
  code                text primary key,
  display_name        text not null,
  monthly_price_cents int,
  annual_price_cents  int,
  currency            text not null default 'ILS',
  quota_seconds       bigint not null,
  seats_included      int not null,
  extra_seat_cents    int,
  overage_cents_hour  int not null,
  max_session_seconds int not null,
  features            jsonb not null default '{}',   -- {assistant, video, cross_meeting, kb, workspace}
  psp_price_monthly   text,
  psp_price_annual    text,
  sort_order          int not null default 0,
  is_public           boolean not null default true
);

create table if not exists app.subscriptions (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null unique references app.workspaces(id) on delete cascade,
  plan_code          text not null references app.plans(code),
  psp_customer_id    text,
  psp_subscription_id text unique,
  status             text not null default 'trialing', -- trialing|active|past_due|canceled|incomplete
  interval           text not null default 'monthly',  -- monthly|annual
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at         timestamptz not null default now()
);

-- PSP webhooks are deduplicated by provider event id and applied in occurred_at
-- order -- out-of-order delivery of renewed before payment_failed would
-- otherwise resurrect a lapsed subscription. §14.5
create table if not exists app.webhook_events (
  id                 char(26) primary key default app.ulid(),
  provider           text not null,
  external_event_id  text not null,
  event_type         text not null,
  occurred_at        timestamptz not null,
  payload            jsonb not null,
  received_at        timestamptz not null default now(),
  applied_at         timestamptz,
  apply_error        text,
  unique (provider, external_event_id)
);

create table if not exists app.deliveries (
  id                  char(26) primary key default app.ulid(),
  session_id          char(26) references app.sessions(id) on delete cascade,
  workspace_id        char(26) not null,
  channel             app.delivery_channel not null,
  recipient           text not null,                 -- email, or E.164 encrypted
  status              app.delivery_status not null default 'queued',
  provider_message_id text,
  idempotency_key     text not null,
  error_code          text,
  attempts            int not null default 0,
  created_at          timestamptz not null default now(),
  settled_at          timestamptz,
  unique (idempotency_key)
);
create index if not exists deliveries_session_idx on app.deliveries (session_id);

create table if not exists app.consents (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  channel            app.delivery_channel not null,
  granted            boolean not null,
  phone_e164_enc     bytea,
  evidence           jsonb not null default '{}',    -- ip, user agent, surface
  consented_at       timestamptz not null default now(),
  revoked_at         timestamptz
);
create index if not exists consents_user_idx on app.consents (user_id, channel);

-- User-level preferences that are not entitlements: capture defaults, delivery
-- channels, notification switches.
create table if not exists app.user_preferences (
  user_id            char(26) primary key references app.users(id) on delete cascade,
  auto_transcribe    boolean not null default true,
  auto_summarise     boolean not null default true,
  speaker_id         boolean not null default true,
  language           app.transcript_lang not null default 'he',
  join_mode          text not null default 'all',    -- all|none
  recipients         text not null default 'owner_only',
  deliver_email      boolean not null default true,
  deliver_whatsapp   boolean not null default false,
  phone_e164_enc     bytea,
  notification_prefs jsonb not null default '{}',
  nav_width          int not null default 230,
  rail_width         int not null default 248,
  updated_at         timestamptz not null default now(),
  constraint join_mode_known check (join_mode in ('all','none')),
  constraint prefs_recipients_known check (recipients in
    ('owner_only','owner_and_organiser','all_participants'))
);

-- ---------------------------------------------------------------------------
-- Audit log. Partitioned by month like utterances. Appendix 25.2 fixes the
-- action vocabulary.
-- ---------------------------------------------------------------------------
create table if not exists app.audit_log (
  id                 char(26) not null default app.ulid(),
  workspace_id       char(26),
  actor_user_id      char(26),
  action             text not null,
  target_type        text,
  target_id          char(26),
  ip                 inet,
  user_agent         text,
  metadata           jsonb not null default '{}',
  created_at         timestamptz not null default now(),
  primary key (id, created_at)
) partition by range (created_at);

create index if not exists audit_log_workspace_idx on app.audit_log (workspace_id, created_at desc);
create index if not exists audit_log_actor_idx on app.audit_log (actor_user_id, created_at desc);

select app.ensure_month_partition('app.audit_log', (now() - interval '1 month')::date);
select app.ensure_month_partition('app.audit_log', now()::date);
select app.ensure_month_partition('app.audit_log', (now() + interval '1 month')::date);

-- Idempotency-Key replay cache. §16.1 -- replays return the original response
-- for 24 hours.
create table if not exists app.idempotency_keys (
  key                text not null,
  user_id            char(26) not null references app.users(id) on delete cascade,
  endpoint           text not null,
  request_hash       text not null,
  status_code        int,
  response_body      jsonb,
  created_at         timestamptz not null default now(),
  completed_at       timestamptz,
  expires_at         timestamptz not null default now() + interval '24 hours',
  primary key (key, user_id, endpoint)
);
create index if not exists idempotency_expiry_idx on app.idempotency_keys (expires_at);
