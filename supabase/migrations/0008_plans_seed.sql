-- 0008_plans_seed.sql
-- §14.4 One source of entitlement truth, read by enforcement, by the pricing
-- page and by the settings checklist. No hand-maintained second list anywhere --
-- that is precisely how the benchmark ended up advertising three seats on one
-- screen and five on another. [FR-SET-004, FR-TEA-009]
--
-- monthly_price_cents null means "not purchasable". The pricing page renders an
-- explicit error and checkout is blocked; it must never fall back to zero.
-- [FR-BIL-011]
--
-- Prices are agorot (ILS minor units). quota_seconds is the monthly grant.

insert into app.plans (
  code, display_name, monthly_price_cents, annual_price_cents, currency,
  quota_seconds, seats_included, extra_seat_cents, overage_cents_hour,
  max_session_seconds, features, sort_order, is_public
) values
  ('free', 'Free', null, null, 'ILS',
    1 * 3600, 1, null, 0, 30 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true}'::jsonb,
    0, false),

  ('trial', 'Trial', null, null, 'ILS',
    5 * 3600, 1, null, 0, 60 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true}'::jsonb,
    1, false),

  ('basic', 'Basic', 3900, 2800, 'ILS',
    12 * 3600, 1, null, 600, 60 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true}'::jsonb,
    2, true),

  ('pro', 'Pro', 9900, 8800, 'ILS',
    20 * 3600, 3, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"cross_meeting":true,"assistant":true,
      "live_interim":true,"knowledge_base":true,"video":true,"custom_vocab":true}'::jsonb,
    3, true),

  ('business', 'Business', 29900, 24900, 'ILS',
    40 * 3600, 10, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"cross_meeting":true,"assistant":true,
      "live_interim":true,"knowledge_base":true,"video":true,"custom_vocab":true,
      "workspace":true}'::jsonb,
    4, true)
on conflict (code) do update set
  display_name        = excluded.display_name,
  monthly_price_cents = excluded.monthly_price_cents,
  annual_price_cents  = excluded.annual_price_cents,
  currency            = excluded.currency,
  quota_seconds       = excluded.quota_seconds,
  seats_included      = excluded.seats_included,
  extra_seat_cents    = excluded.extra_seat_cents,
  overage_cents_hour  = excluded.overage_cents_hour,
  max_session_seconds = excluded.max_session_seconds,
  features            = excluded.features,
  sort_order          = excluded.sort_order,
  is_public           = excluded.is_public;

-- A new workspace starts on the trial, not on 'free': the free tier is the
-- floor a lapsed workspace falls back to. [FR-ONB-013]
alter table app.workspaces alter column plan_code set default 'trial';

alter table app.workspaces drop constraint if exists workspaces_plan_code_fkey;
alter table app.workspaces add constraint workspaces_plan_code_fkey
  foreign key (plan_code) references app.plans(code);

-- Seat limit follows the plan unless an admin has bought extra seats; keeping
-- them in one place is what stops the two numbers disagreeing.
create or replace function app.plan_seat_limit(p text)
returns int language sql stable as $fn$
  select seats_included from app.plans where code = p
$fn$;
