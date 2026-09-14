-- 0043_existing_app_plans.sql
-- [billing] The plan matrix of the existing application: the Trial ("התנסות")
-- as the entry plan and the floor a lapsed subscription falls back to, beside
-- Basic, Pro and Business. Reverses 0037's retirement of the trial.
-- FR-BIL-001, FR-BIL-002, FR-BIL-011, FR-SET-004, FR-TEA-009, §14.
--
-- Forward-only and idempotent: every statement can run twice.

-- ---------------------------------------------------------------------------
-- quota_meetings: a plan metered by the number of meetings in the
-- Asia/Jerusalem calendar month rather than by hours. Null = hours only.
-- A plan with a meeting count still carries quota_seconds — the technical cap
-- of count × maximum meeting length — so the hold/consume ledger is unchanged.
-- ---------------------------------------------------------------------------
alter table app.plans add column if not exists quota_meetings int;

alter table app.plans drop constraint if exists plans_quota_meetings_sane;
alter table app.plans add constraint plans_quota_meetings_sane
  check (quota_meetings is null or quota_meetings between 1 and 1000);

-- ---------------------------------------------------------------------------
-- The matrix. Prices are the owner's decision (agorot, VAT included), set here
-- rather than filled only when missing as 0037 did. The provider price ids
-- (psp_price_*) are operator configuration and are deliberately not touched.
--
-- Trial is public so GET /plans can name it (the sidebar, the billing tab and
-- the pricing page's "current plan" line), and priced 0/0 so it reads as a
-- free plan: it is never offered as a pricing card and checkout refuses it.
-- ---------------------------------------------------------------------------
insert into app.plans (
  code, display_name, monthly_price_cents, annual_price_cents, currency,
  quota_seconds, quota_meetings, seats_included, extra_seat_cents, overage_cents_hour,
  max_session_seconds, features, trial_days, sort_order, is_public
) values
  ('trial', 'Trial', 0, 0, 'ILS',
    5 * 3600, 5, 1, null, 0, 60 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "cross_meeting":true}'::jsonb,
    null, 0, true),

  ('basic', 'Basic', 3900, 2800, 'ILS',
    12 * 3600, null, 1, null, 600, 60 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true}'::jsonb,
    null, 1, true),

  ('pro', 'Pro', 9900, 8800, 'ILS',
    20 * 3600, null, 3, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"cross_meeting":true,"assistant":true,
      "live_interim":true,"kb":true,"knowledge_base":true,"video":true,
      "custom_vocab":true}'::jsonb,
    7, 2, true),

  ('business', 'Business', 29900, 24900, 'ILS',
    40 * 3600, null, 10, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"cross_meeting":true,"assistant":true,
      "live_interim":true,"kb":true,"knowledge_base":true,"video":true,
      "custom_vocab":true,"workspace":true}'::jsonb,
    null, 3, true)
on conflict (code) do update set
  display_name        = excluded.display_name,
  monthly_price_cents = excluded.monthly_price_cents,
  annual_price_cents  = excluded.annual_price_cents,
  currency            = excluded.currency,
  quota_seconds       = excluded.quota_seconds,
  quota_meetings      = excluded.quota_meetings,
  seats_included      = excluded.seats_included,
  extra_seat_cents    = excluded.extra_seat_cents,
  overage_cents_hour  = excluded.overage_cents_hour,
  max_session_seconds = excluded.max_session_seconds,
  features            = excluded.features,
  trial_days          = excluded.trial_days,
  sort_order          = excluded.sort_order,
  is_public           = excluded.is_public;

-- Free stays only so historic rows and foreign keys resolve. Never listed.
update app.plans
   set is_public = false, quota_meetings = null, sort_order = 99
 where code = 'free';

-- ---------------------------------------------------------------------------
-- Every new workspace starts on the trial again, and nothing rewrites it.
-- ---------------------------------------------------------------------------
alter table app.workspaces alter column plan_code set default 'trial';

drop trigger if exists workspaces_plan_alias on app.workspaces;
drop function if exists app.workspace_plan_alias();

-- ---------------------------------------------------------------------------
-- Back onto the trial: every workspace 0037 moved to Free, and every workspace
-- that fell to Free when its subscription ended — the trial is that floor now.
-- A workspace with a live subscription is on its paid plan, never on 'free',
-- and is not touched. The period grant tops the month up to the trial's cap on
-- the next quota read (ensure_period_grant, 0037); nothing is clawed back.
-- ---------------------------------------------------------------------------
update app.workspaces w
   set plan_code = 'trial',
       seat_limit = greatest(1, (select seats_included from app.plans where code = 'trial'))
 where w.plan_code = 'free'
   and not exists (
     select 1 from app.subscriptions s
      where s.workspace_id = w.id
        and s.status in ('active','trialing','past_due','incomplete'));
