-- 0037_billing_plans_ledger.sql
-- [billing] The §13.1 entitlement matrix, the retired "trial" plan, lazily
-- computed period grants, and the repair of top-up expiry rows that docked the
-- wrong month. FR-BIL-002, FR-BIL-003, FR-SET-004, FR-TEA-009, §14.
--
-- Forward-only and idempotent: every statement can run twice.

-- ---------------------------------------------------------------------------
-- Plan columns. trial_days: a card-gated provider trial (FR-BIL-016) is a
-- property of the plan, so it is stated from the same row as its price.
-- psp_price_seat_*: the provider price ids for an extra seat (FR-TEA-008).
-- ---------------------------------------------------------------------------
alter table app.plans add column if not exists trial_days int;
alter table app.plans add column if not exists psp_price_seat_monthly text;
alter table app.plans add column if not exists psp_price_seat_annual text;

alter table app.plans drop constraint if exists plans_trial_days_sane;
alter table app.plans add constraint plans_trial_days_sane
  check (trial_days is null or trial_days between 3 and 30);

-- ---------------------------------------------------------------------------
-- §13.1, exactly. Codes stay stable (subscriptions and provider metadata carry
-- them); display names follow the spec: basic is "Solo", business is "Team".
--
-- Free is genuinely ₪0 — a resolved zero, not a missing price — so it is
-- public and priced 0/0. FR-BIL-011 forbids a zero that stands in for a value
-- that failed to resolve; it does not forbid a free plan.
--
-- Transcript, summary, single-meeting chat and keyword search are on every
-- plan. "kb" is the C6 feature key; "knowledge_base" is its older spelling,
-- still read by existing gates, and is kept equal to it.
--
-- Prices are a commercial decision (§13.1 calls them placeholders), so an
-- operator's edit survives this migration: only a missing price is filled.
-- Everything else — quotas, seats, session caps, features — is the matrix and
-- is set.
-- ---------------------------------------------------------------------------
insert into app.plans (
  code, display_name, monthly_price_cents, annual_price_cents, currency,
  quota_seconds, seats_included, extra_seat_cents, overage_cents_hour,
  max_session_seconds, features, trial_days, sort_order, is_public
) values
  ('free', 'Free', 0, 0, 'ILS',
    2 * 3600, 1, null, 600, 45 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true}'::jsonb,
    null, 0, true),

  ('basic', 'Solo', 3900, 2800, 'ILS',
    12 * 3600, 1, null, 600, 60 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"custom_vocab":true}'::jsonb,
    null, 1, true),

  ('pro', 'Pro', 9900, 8800, 'ILS',
    20 * 3600, 3, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"custom_vocab":true,
      "cross_meeting":true,"assistant":true,"live_interim":true,
      "kb":true,"knowledge_base":true,"video":true}'::jsonb,
    7, 2, true),

  ('business', 'Team', 29900, 24900, 'ILS',
    40 * 3600, 10, 1900, 500, 120 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true,
      "delivery":true,"auto_join":true,"custom_vocab":true,
      "cross_meeting":true,"assistant":true,"live_interim":true,
      "kb":true,"knowledge_base":true,"video":true,"workspace":true}'::jsonb,
    null, 3, true),

  -- Retired. The trial is now a card-gated trial *of Pro* (subscription status
  -- 'trialing' on plan 'pro'), not a plan. The row stays only so historic
  -- foreign keys resolve; it carries Free's entitlements and is never listed.
  ('trial', 'Free', 0, 0, 'ILS',
    2 * 3600, 1, null, 600, 45 * 60,
    '{"transcript":true,"summary":true,"chat":true,"keyword_search":true}'::jsonb,
    null, 99, false)
on conflict (code) do update set
  display_name        = excluded.display_name,
  monthly_price_cents = case when excluded.code in ('free','trial') then 0
                             else coalesce(app.plans.monthly_price_cents, excluded.monthly_price_cents) end,
  annual_price_cents  = case when excluded.code in ('free','trial') then 0
                             else coalesce(app.plans.annual_price_cents, excluded.annual_price_cents) end,
  currency            = excluded.currency,
  quota_seconds       = excluded.quota_seconds,
  seats_included      = excluded.seats_included,
  extra_seat_cents    = excluded.extra_seat_cents,
  overage_cents_hour  = excluded.overage_cents_hour,
  max_session_seconds = excluded.max_session_seconds,
  features            = excluded.features,
  trial_days          = excluded.trial_days,
  sort_order          = excluded.sort_order,
  is_public           = excluded.is_public;

-- ---------------------------------------------------------------------------
-- Move every workspace off the retired code. Free is the entry plan now and
-- the floor a lapsed subscription falls back to. A workspace that was on the
-- 5 h trial keeps whatever this month's ledger already granted it — grants are
-- never clawed back mid-period — and gets Free's 2 h from next month.
-- ---------------------------------------------------------------------------
update app.workspaces set plan_code = 'free' where plan_code = 'trial';
update app.subscriptions set plan_code = 'free' where plan_code = 'trial';
alter table app.workspaces alter column plan_code set default 'free';

-- Anything still writing the old code (a provisioning path not yet updated)
-- lands on Free rather than on a plan that no longer exists.
create or replace function app.workspace_plan_alias() returns trigger
language plpgsql set search_path = app, pg_catalog as $fn$
begin
  if new.plan_code = 'trial' then
    new.plan_code := 'free';
  end if;
  return new;
end
$fn$;

drop trigger if exists workspaces_plan_alias on app.workspaces;
create trigger workspaces_plan_alias
  before insert or update of plan_code on app.workspaces
  for each row execute function app.workspace_plan_alias();

-- ---------------------------------------------------------------------------
-- Ledger: an external reference per purchase, so a top-up delivered twice —
-- webhook redelivery, or the webhook racing the auto-recharge worker — lands
-- once. §14.2's per-session partial index is unchanged.
-- ---------------------------------------------------------------------------
alter table app.quota_ledger add column if not exists source_ref text;
create unique index if not exists quota_ledger_source_ref
  on app.quota_ledger (source_ref) where source_ref is not null;

-- ---------------------------------------------------------------------------
-- The period grant, computed rather than scheduled. §14.1, §17.5
--
-- The entitlement for the current Asia/Jerusalem month is the current plan's
-- quota. This writes the difference between that and what the month's grant
-- rows already hold — and nothing when they already hold enough:
--
--   no grant yet this month (new workspace, just past midnight on the 1st)
--       → the full quota
--   upgraded mid-month (Free 2 h → Pro 20 h)
--       → the 18 h difference, once
--   downgraded mid-month
--       → nothing; what was granted stays until the reset
--
-- Called by every quota read and hold, by the plan-change path and by the
-- rollover job, so no surface ever shows 0 while waiting for a scheduler. The
-- advisory lock is the same key hold() takes (db.ts lockWorkspace), and the
-- re-check under it is what makes two concurrent first reads grant once.
--
-- SECURITY DEFINER because a non-admin member's first read of the month must
-- be able to write the grant their workspace is owed. It writes only that
-- deterministic amount, and under the API role only for a workspace the caller
-- belongs to.
-- ---------------------------------------------------------------------------
create or replace function app.ensure_period_grant(ws char(26))
returns bigint
language plpgsql security definer set search_path = app, pg_catalog as $fn$
declare
  v_period   char(7) := app.quota_period();
  v_entitled bigint;
  v_granted  bigint;
begin
  if app.current_user_id() is not null
     and ws not in (select app.member_workspaces()) then
    return 0;
  end if;

  select p.quota_seconds into v_entitled
    from app.workspaces w
    join app.plans p on p.code = w.plan_code
   where w.id = ws and w.deleted_at is null;
  if v_entitled is null then
    return 0;
  end if;

  select coalesce(sum(seconds), 0) into v_granted
    from app.quota_ledger
   where workspace_id = ws and period = v_period and kind = 'grant';
  if v_granted >= v_entitled then
    return 0;
  end if;

  perform pg_advisory_xact_lock(hashtext('quota:' || ws));

  select coalesce(sum(seconds), 0) into v_granted
    from app.quota_ledger
   where workspace_id = ws and period = v_period and kind = 'grant';
  if v_granted >= v_entitled then
    return 0;
  end if;

  insert into app.quota_ledger (workspace_id, period, kind, seconds, note)
  values (ws, v_period, 'grant', v_entitled - v_granted,
          case when v_granted = 0 then 'period grant' else 'plan change top-up' end);
  return v_entitled - v_granted;
end
$fn$;

grant execute on function app.ensure_period_grant(char) to wiss_api;
grant execute on function app.workspace_plan_alias() to wiss_api;

-- ---------------------------------------------------------------------------
-- Repair. The old rollover wrote each purchased block as an 'expire' row in
-- whatever month the sweep ran — three months after purchase — docking a month
-- that never had those hours, used or not. FR-BIL-003 says a top-up simply
-- stops counting at the reset of its own month, which the per-period balance
-- already does without any row at all. Each such row is reversed by an
-- 'adjust' in the same period (the ledger is append-only; nothing is deleted),
-- keyed so a second run reverses nothing twice.
-- ---------------------------------------------------------------------------
insert into app.quota_ledger (workspace_id, period, kind, seconds, note, source_ref)
select e.workspace_id, e.period, 'adjust', -e.seconds,
       'reverses ' || e.note, 'expire-reversal:' || e.id
  from app.quota_ledger e
 where e.kind = 'expire' and e.note like 'expired topup %'
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Rollover at 00:00 on the 1st, Asia/Jerusalem, alongside the hourly safety
-- run 0006 already schedules. The handler realigns next_run_at to the next
-- month start after each run (jobs.schedules only knows fixed intervals).
-- ---------------------------------------------------------------------------
insert into jobs.schedules (name, queue, interval_seconds, next_run_at) values
  ('quota.rollover.month_start', 'maintenance.quota_rollover', 2419200,
   (date_trunc('month', now() at time zone 'Asia/Jerusalem') + interval '1 month')
     at time zone 'Asia/Jerusalem')
on conflict (name) do nothing;
