import "server-only";
import { withService } from "../db";
import { env } from "../env";
import { problem, FAILURE_CODES, isFailureCode } from "../problem";
import { route, type Ctx } from "../http";
import type { Principal } from "../auth";
import { audit } from "../audit";
import { adminEmailAllowed, parseAdminEmails } from "../admin/access";
import { resolveAdminRange, RangeError_, addDays, todayIn, ADMIN_TZ, type AdminRange } from "../admin/range";

/**
 * Platform-admin dashboard. [admin]
 *
 * Read-only, cross-tenant aggregates for the operator: signups, trials,
 * subscriptions, billing, usage, meetings and calendar health. Every handler is
 * gated by `requirePlatformAdmin` — an email allowlist checked server-side on
 * every request, on top of the ordinary signed-in principal. Hiding the menu is
 * not the lock; this is.
 *
 * Definitions live next to the SQL that enforces them, Chatmen-style:
 * a metric whose denominator is not written down will be misread.
 *
 * Everything here is a read. The dashboard deliberately has no write actions:
 * refunds, cancellations and plan changes stay in the billing provider and the
 * existing account APIs, where consent and audit already live.
 */

export function requirePlatformAdmin(principal: Principal): void {
  if (!adminEmailAllowed(principal.email, parseAdminEmails(env.adminEmails))) {
    throw problem.forbidden("This area requires platform-admin access.");
  }
}

/** route() + the allowlist gate + the shared date range. */
function adminRoute(handler: (ctx: Ctx, range: AdminRange) => Promise<unknown>) {
  return route(async (ctx) => {
    requirePlatformAdmin(ctx.principal);
    let range: AdminRange;
    try {
      range = resolveAdminRange({
        preset: ctx.url.searchParams.get("preset"),
        from: ctx.url.searchParams.get("from"),
        to: ctx.url.searchParams.get("to"),
      });
    } catch (err) {
      if (err instanceof RangeError_) throw problem.validation(err.message);
      throw err;
    }
    return handler(ctx, range);
  });
}

// The range's UTC instants, computed by Postgres so DST stays its problem.
// $1 = fromDay, $2 = toDay (YYYY-MM-DD, Israeli civil days, both inclusive).
const START = `(($1)::date)::timestamp at time zone '${ADMIN_TZ}'`;
const END = `((($2)::date) + 1)::timestamp at time zone '${ADMIN_TZ}'`;

/** Webhook events are purged after this many days (workers/retention.ts). */
const WEBHOOK_RETENTION_DAYS = 30;

/**
 * A session that was actually RECORDED: capture concluded with media, or the
 * pipeline is at/past captured. The same shape as the capture-success SLI
 * (api/metrics.ts). Scheduled, dispatching, waiting-room and failed sessions
 * all fall outside it — "held a meeting" must not be satisfiable by a bot
 * stuck in a waiting room. `{a}` is the sessions alias.
 */
const RECORDED = (a: string) =>
  `(${a}.media_key is not null or ${a}.canonical_key is not null
    or ${a}.status in ('captured','transcribing','transcribed','summarising','ready'))`;

/**
 * A real payment: the charge collected a positive amount. billing_charges
 * also mirrors zero-amount invoices (a card-gated trial's first invoice is
 * ₪0), and those must not make a workspace a "payer".
 */
const PAID = (a: string) => `${a}.amount_agorot > 0`;

function webhookWindowComplete(range: AdminRange): boolean {
  // Complete when the whole range falls inside the retention window.
  return range.fromDay >= addDays(todayIn(ADMIN_TZ), -(WEBHOOK_RETENTION_DAYS - 1));
}

// ---------------------------------------------------------------------------
// GET /admin/overview — the headline numbers for the range, plus the
// now-snapshots (subscription states) that a range cannot slice.
// ---------------------------------------------------------------------------
interface OverviewRow {
  signups: number;
  onboarded: number;
  trials_started: number;
  charges_count: number;
  revenue_agorot: number;
  refunds_agorot: number;
  refunds_count: number;
  new_paying_workspaces: number;
  payment_failed_events: number;
  payment_failed_customers: number;
  subscriptions_deleted_events: number;
  snap_trialing: number;
  snap_active: number;
  snap_past_due: number;
  snap_canceled: number;
  snap_cancel_at_period_end: number;
  snap_paying_workspaces: number;
  snap_auto_recharge_off: number;
  snap_users_total: number;
}

export const GET_adminOverview = adminRoute(async ({ principal, request }, range) => {
  // tenancy: exempt — platform-admin dashboard; cross-tenant aggregates by definition, gated by requirePlatformAdmin.
  const row = await withService((db) =>
    db.one<OverviewRow>(
      `select
         -- Signups: accounts created in the range, deleted ones included — a
         -- signup that later deleted itself still happened.
         (select count(*)::int from app.users u
           where u.created_at >= ${START} and u.created_at < ${END}) as signups,
         (select count(*)::int from app.users u
           where u.onboarding_done_at >= ${START} and u.onboarding_done_at < ${END}) as onboarded,
         -- Trials started: the card-gated trial, stamped once per workspace
         -- (billing_profiles.trial_used_at). The free plan is not a trial.
         (select count(*)::int from app.billing_profiles b
           where b.trial_used_at >= ${START} and b.trial_used_at < ${END}) as trials_started,
         -- Revenue: successful charges only (billing_charges mirrors paid
         -- provider events; failures never create a row). Gross, VAT included.
         (select count(*)::int from app.billing_charges c
           where c.paid_at >= ${START} and c.paid_at < ${END}) as charges_count,
         (select coalesce(sum(c.amount_agorot), 0)::int from app.billing_charges c
           where c.paid_at >= ${START} and c.paid_at < ${END}) as revenue_agorot,
         -- Refunds are dated by the day of the refund, not of the charge.
         (select coalesce(sum(c.refunded_agorot), 0)::int from app.billing_charges c
           where c.refunded_at >= ${START} and c.refunded_at < ${END}) as refunds_agorot,
         (select count(*)::int from app.billing_charges c
           where c.refunded_at >= ${START} and c.refunded_at < ${END}) as refunds_count,
         -- Conversion numerator: workspaces whose FIRST positive charge ever
         -- falls in the range. A renewal keeps a payer; it does not create
         -- one — and a mirrored ₪0 invoice (a trial's first) never does.
         (select count(*)::int from (
            select c.workspace_id, min(c.paid_at) as first_paid
              from app.billing_charges c where ${PAID("c")} group by c.workspace_id) f
           where f.first_paid >= ${START} and f.first_paid < ${END}) as new_paying_workspaces,
         -- Billing failures: provider webhooks. The table is purged after
         -- ${WEBHOOK_RETENTION_DAYS} days, so a wider range is reported as partial, never as zero.
         (select count(*)::int from app.webhook_events w
           where w.event_type = 'invoice.payment_failed'
             and w.occurred_at >= ${START} and w.occurred_at < ${END}) as payment_failed_events,
         (select count(distinct w.payload->'data'->'object'->>'customer')::int from app.webhook_events w
           where w.event_type = 'invoice.payment_failed'
             and w.occurred_at >= ${START} and w.occurred_at < ${END}) as payment_failed_customers,
         (select count(*)::int from app.webhook_events w
           where w.event_type = 'customer.subscription.deleted'
             and w.occurred_at >= ${START} and w.occurred_at < ${END}) as subscriptions_deleted_events,
         -- Snapshots of now: a subscription state has no "inside the range".
         (select count(*)::int from app.subscriptions s where s.status = 'trialing') as snap_trialing,
         (select count(*)::int from app.subscriptions s where s.status = 'active') as snap_active,
         (select count(*)::int from app.subscriptions s where s.status = 'past_due') as snap_past_due,
         (select count(*)::int from app.subscriptions s where s.status = 'canceled') as snap_canceled,
         (select count(*)::int from app.subscriptions s
           where s.cancel_at_period_end and s.status in ('trialing','active','past_due')) as snap_cancel_at_period_end,
         (select count(distinct c.workspace_id)::int from app.billing_charges c
           where ${PAID("c")}) as snap_paying_workspaces,
         (select count(*)::int from app.billing_profiles b
           where b.auto_recharge_disabled_reason is not null) as snap_auto_recharge_off,
         (select count(*)::int from app.users u where u.deleted_at is null) as snap_users_total`,
      [range.fromDay, range.toDay],
    ),
  );

  // tenancy: exempt — platform-admin dashboard; per-kind revenue split, numbers only.
  const kinds = await withService((db) =>
    db.query<{ kind: string; count: number; amount_agorot: number }>(
      `select c.kind, count(*)::int as count, coalesce(sum(c.amount_agorot), 0)::int as amount_agorot
         from app.billing_charges c
        where c.paid_at >= ${START} and c.paid_at < ${END}
        group by c.kind order by amount_agorot desc`,
      [range.fromDay, range.toDay],
    ),
  );

  // Access trail: who looked, when, at what range. Best-effort by design.
  await audit({
    workspaceId: principal.workspaceId,
    actorUserId: principal.userId,
    action: "admin.panel_viewed",
    targetType: "admin_panel",
    ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null,
    metadata: { from: range.fromDay, to: range.toDay },
  });

  const webhooksComplete = webhookWindowComplete(range);
  return {
    range,
    generated_at: new Date().toISOString(),
    signups: row.signups,
    onboarded: row.onboarded,
    trials_started: row.trials_started,
    billing: {
      charges_count: row.charges_count,
      revenue_agorot: row.revenue_agorot,
      refunds_agorot: row.refunds_agorot,
      refunds_count: row.refunds_count,
      net_agorot: row.revenue_agorot - row.refunds_agorot,
      by_kind: kinds.rows,
      // Failures come from provider webhooks, kept ~30 days. null = not
      // knowable for this range, which the UI must not render as zero.
      failures: webhooksComplete
        ? { events: row.payment_failed_events, customers: row.payment_failed_customers, window_complete: true }
        : { events: null, customers: null, window_complete: false, partial_events: row.payment_failed_events },
    },
    conversion: {
      new_paying_workspaces: row.new_paying_workspaces,
      trials_started: row.trials_started,
      // Period ratio, not a cohort: the payers of this range may have started
      // their trial in an earlier one. null when there is nothing to divide by.
      ratio: row.trials_started > 0 ? row.new_paying_workspaces / row.trials_started : null,
    },
    cancellations: {
      // Events inside the range come from webhooks, same retention caveat.
      deleted_events: webhooksComplete ? row.subscriptions_deleted_events : null,
      window_complete: webhooksComplete,
      // Snapshot: live subscriptions whose renewal is already switched off.
      renewal_off_now: row.snap_cancel_at_period_end,
    },
    snapshot: {
      users_total: row.snap_users_total,
      trialing: row.snap_trialing,
      active: row.snap_active,
      past_due: row.snap_past_due,
      canceled: row.snap_canceled,
      ever_paid_workspaces: row.snap_paying_workspaces,
      auto_recharge_disabled: row.snap_auto_recharge_off,
    },
    notes: {
      webhook_retention_days: WEBHOOK_RETENTION_DAYS,
      timezone: ADMIN_TZ,
    },
  };
});

// ---------------------------------------------------------------------------
// GET /admin/onboarding — the join funnel, in cohort terms: of the accounts
// CREATED in the range, how many reached each milestone — ever, not only
// inside the range, so the rows can only shrink left to right and a late
// completion still counts. Plus a snapshot of who is stuck mid-onboarding now
// (onboarding_state keeps the last saved step, 1–12, cleared on completion),
// and the cohort's answers to "how did you hear about us" and "what do you do".
// ---------------------------------------------------------------------------
interface OnboardingFunnelRow {
  signups: number;
  verified: number;
  onboarded: number;
  chose_plan: number;
  chose_trial: number;
  chose_free: number;
  calendar_connected: number;
  first_meeting: number;
  card_trial: number;
}

export const GET_adminOnboarding = adminRoute(async (_ctx, range) => {
  // tenancy: exempt — platform-admin dashboard; onboarding-funnel aggregates across tenants, gated by requirePlatformAdmin.
  const data = await withService(async (db) => {
    const funnel = await db.one<OnboardingFunnelRow>(
      `with cohort as (
         select u.id, u.email_verified_at, u.onboarding_done_at, u.plan_choice
           from app.users u
          where u.created_at >= ${START} and u.created_at < ${END}
       )
       select
         count(*)::int as signups,
         count(*) filter (where c.email_verified_at is not null)::int as verified,
         count(*) filter (where c.onboarding_done_at is not null)::int as onboarded,
         count(*) filter (where c.plan_choice is not null)::int as chose_plan,
         count(*) filter (where c.plan_choice = 'trial')::int as chose_trial,
         count(*) filter (where c.plan_choice = 'free')::int as chose_free,
         count(*) filter (where exists (
           select 1 from app.integrations i
            where i.user_id = c.id and i.kind in ('google_calendar','microsoft')))::int as calendar_connected,
         count(*) filter (where exists (
           select 1 from app.sessions s
            where s.owner_user_id = c.id and s.deleted_at is null and ${RECORDED("s")}))::int as first_meeting,
         count(*) filter (where exists (
           select 1 from app.memberships m
             join app.billing_profiles b on b.workspace_id = m.workspace_id
            where m.user_id = c.id and m.revoked_at is null and b.trial_used_at is not null))::int as card_trial
         from cohort c`,
      [range.fromDay, range.toDay],
    );

    // Who is stuck where, right now. Step 0 = registered but never saved a
    // step; completion clears the state, so everyone here is genuinely mid-way.
    const stuck = await db.query<{ step: number; count: number; stale_48h: number }>(
      `select coalesce(nullif(u.onboarding_state->>'step', ''), '0')::int as step,
              count(*)::int as count,
              count(*) filter (where u.created_at < now() - interval '48 hours')::int as stale_48h
         from app.users u
        where u.onboarding_done_at is null and u.deleted_at is null
        group by 1 order by 1`,
    );

    const attribution = await db.query<{ answer: string | null; count: number }>(
      `select nullif(trim(u.attribution), '') as answer, count(*)::int as count
         from app.users u
        where u.created_at >= ${START} and u.created_at < ${END}
        group by 1 order by count desc, answer nulls last
        limit 12`,
      [range.fromDay, range.toDay],
    );

    const roles = await db.query<{ answer: string | null; count: number }>(
      `select nullif(trim(u.role_tag), '') as answer, count(*)::int as count
         from app.users u
        where u.created_at >= ${START} and u.created_at < ${END}
        group by 1 order by count desc, answer nulls last
        limit 12`,
      [range.fromDay, range.toDay],
    );

    return { funnel, stuck: stuck.rows, attribution: attribution.rows, roles: roles.rows };
  });

  return {
    range,
    // The strict sequence every account passes through, in order.
    funnel: {
      signups: data.funnel.signups,
      verified: data.funnel.verified,
      onboarded: data.funnel.onboarded,
      chose_plan: data.funnel.chose_plan,
      chose_trial: data.funnel.chose_trial,
      chose_free: data.funnel.chose_free,
    },
    // Optional milestones after joining — unordered, so cards, not a funnel.
    milestones: {
      calendar_connected: data.funnel.calendar_connected,
      first_meeting: data.funnel.first_meeting,
      card_trial: data.funnel.card_trial,
    },
    stuck_now: data.stuck,
    attribution: data.attribution,
    roles: data.roles,
  };
});

// ---------------------------------------------------------------------------
// GET /admin/sources — acquisition and conversion by first-touch source, from
// app.growth_events (visits, signup touches, checkout opens) joined to the
// ordinary tables for the later milestones. Until the growth migration runs
// the table does not exist; the endpoint then says `available: false` and the
// dashboard must show "not available" — never zeros.
//
// Grouping key: utm_source, else the external referrer host, else null — the
// "unknown" bucket, reported as its own row.
// ---------------------------------------------------------------------------
export const GET_adminSources = adminRoute(async (_ctx, range) => {
  try {
    // tenancy: exempt — platform-admin dashboard; acquisition aggregates across tenants, gated by requirePlatformAdmin.
    const data = await withService(async (db) => {
      // visitor_id is random PER PAGE LOAD (no cookie), so the honest unit is
      // the page load: distinct ids de-duplicate a load's double-fired
      // beacons and nothing more. There is no person-level count to show.
      const visitTotals = await db.one<{ loads: number; unknown_loads: number }>(
        `select count(distinct visitor_id)::int as loads,
                count(distinct visitor_id) filter (where source is null and referrer_host is null)::int
                  as unknown_loads
           from app.growth_events
          where event = 'visit' and occurred_at >= ${START} and occurred_at < ${END}`,
        [range.fromDay, range.toDay],
      );

      const visitsBySource = await db.query<{ key: string | null; loads: number }>(
        `select coalesce(source, referrer_host) as key,
                count(distinct visitor_id)::int as loads
           from app.growth_events
          where event = 'visit' and occurred_at >= ${START} and occurred_at < ${END}
          group by 1 order by loads desc, key nulls last limit 15`,
        [range.fromDay, range.toDay],
      );

      // Cohort: accounts whose signup touch landed in the range. Milestones
      // are "ever reached", from the tables that already record them.
      const funnelBySource = await db.query<{
        key: string | null;
        signups: number;
        calendar: number;
        meeting: number;
        trial: number;
        paid: number;
      }>(
        `with s as (
           select g.user_id, g.workspace_id, coalesce(g.source, g.referrer_host) as key
             from app.growth_events g
            where g.event = 'signup' and g.occurred_at >= ${START} and g.occurred_at < ${END}
         )
         select s.key, count(*)::int as signups,
                count(*) filter (where exists (
                  select 1 from app.integrations i
                   where i.user_id = s.user_id and i.kind in ('google_calendar','microsoft')))::int as calendar,
                count(*) filter (where exists (
                  select 1 from app.sessions se
                   where se.owner_user_id = s.user_id and se.deleted_at is null
                     and ${RECORDED("se")}))::int as meeting,
                count(*) filter (where exists (
                  select 1 from app.billing_profiles b
                   where b.workspace_id = s.workspace_id and b.trial_used_at is not null))::int as trial,
                count(*) filter (where exists (
                  select 1 from app.billing_charges c
                   where c.workspace_id = s.workspace_id and ${PAID("c")}))::int as paid
           from s group by s.key order by signups desc, s.key nulls last limit 15`,
        [range.fromDay, range.toDay],
      );

      // Coverage: accounts created in the range with no signup touch at all —
      // registered before the beacon shipped, or with cookies unavailable.
      // Their source is not "unknown", it is unmeasured; say which.
      const coverage = await db.one<{ users_created: number; touches: number }>(
        `select
           (select count(*)::int from app.users u
             where u.created_at >= ${START} and u.created_at < ${END}) as users_created,
           (select count(*)::int from app.growth_events g
             where g.event = 'signup' and g.occurred_at >= ${START} and g.occurred_at < ${END}) as touches`,
        [range.fromDay, range.toDay],
      );

      const checkout = await db.one<{ workspaces: number; trialed: number }>(
        `with o as (
           select distinct g.workspace_id from app.growth_events g
            where g.event = 'checkout_opened'
              and g.occurred_at >= ${START} and g.occurred_at < ${END}
              and g.workspace_id is not null
         )
         select count(*)::int as workspaces,
                count(*) filter (where exists (
                  select 1 from app.billing_profiles b
                   where b.workspace_id = o.workspace_id and b.trial_used_at is not null))::int as trialed
           from o`,
        [range.fromDay, range.toDay],
      );

      return { visitTotals, visitsBySource: visitsBySource.rows, funnelBySource: funnelBySource.rows, coverage, checkout };
    });

    return {
      range,
      available: true,
      visits: data.visitTotals,
      visits_by_source: data.visitsBySource,
      funnel_by_source: data.funnelBySource,
      coverage: {
        users_created: data.coverage.users_created,
        signup_touches: data.coverage.touches,
        unmeasured: Math.max(0, data.coverage.users_created - data.coverage.touches),
      },
      checkout: data.checkout,
    };
  } catch (err) {
    // relation does not exist — the growth migration has not been applied.
    if ((err as { code?: string }).code === "42P01") {
      return { range, available: false, reason: "not_migrated" };
    }
    throw err;
  }
});

// ---------------------------------------------------------------------------
// GET /admin/series — one row per Israeli day in the range, zeros filled, for
// the charts. Days with no events still appear.
// ---------------------------------------------------------------------------
export const GET_adminSeries = adminRoute(async (_ctx, range) => {
  // tenancy: exempt — platform-admin dashboard; daily platform totals, numbers only.
  const { rows } = await withService((db) =>
    db.query<{ day: string; signups: number; revenue_agorot: number; meetings: number; meetings_failed: number }>(
      `with days as (
         select to_char(g.d::date, 'YYYY-MM-DD') as day,
                (g.d::date)::timestamp at time zone '${ADMIN_TZ}' as start_at,
                (g.d::date + 1)::timestamp at time zone '${ADMIN_TZ}' as end_at
           from generate_series(($1)::date, ($2)::date, interval '1 day') g(d)
       )
       select days.day,
              (select count(*)::int from app.users u
                where u.created_at >= days.start_at and u.created_at < days.end_at) as signups,
              (select coalesce(sum(c.amount_agorot), 0)::int from app.billing_charges c
                where c.paid_at >= days.start_at and c.paid_at < days.end_at) as revenue_agorot,
              (select count(*)::int from app.sessions s
                where s.created_at >= days.start_at and s.created_at < days.end_at) as meetings,
              (select count(*)::int from app.sessions s
                where s.status = 'failed'
                  and s.status_changed_at >= days.start_at and s.status_changed_at < days.end_at) as meetings_failed
         from days order by days.day`,
      [range.fromDay, range.toDay],
    ),
  );
  return { range, data: rows };
});

// ---------------------------------------------------------------------------
// GET /admin/users — search and list accounts, newest first. ?q= matches email
// or display name; cursor pagination on the ULID id.
// ---------------------------------------------------------------------------
interface AdminUserRow {
  id: string;
  email: string;
  display_name: string;
  created_at: string;
  onboarding_done_at: string | null;
  deleted_at: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  plan_code: string | null;
  sub_status: string | null;
  cancel_at_period_end: boolean | null;
  current_period_end: string | null;
  trial_end: string | null;
  sessions_total: number;
}

export const GET_adminUsers = adminRoute(async ({ url }) => {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 25;
  const cursor = url.searchParams.get("cursor");
  if (cursor && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(cursor)) throw problem.validation("Bad cursor.");
  const like = q ? `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;

  // tenancy: exempt — platform-admin dashboard; account directory across tenants, gated by requirePlatformAdmin.
  const { rows } = await withService((db) =>
    db.query<AdminUserRow>(
      `select u.id, u.email::text as email, u.display_name, u.created_at, u.onboarding_done_at, u.deleted_at,
              w.id as workspace_id, w.name as workspace_name, w.plan_code,
              s.status as sub_status, s.cancel_at_period_end, s.current_period_end, s.trial_end,
              (select count(*)::int from app.sessions se
                where se.owner_user_id = u.id and se.deleted_at is null) as sessions_total
         from app.users u
         left join lateral (
           select w.id, w.name, w.plan_code
             from app.memberships m join app.workspaces w on w.id = m.workspace_id
            where m.user_id = u.id and m.revoked_at is null and m.accepted_at is not null
              and w.deleted_at is null
            order by m.accepted_at asc limit 1
         ) w on true
         left join app.subscriptions s on s.workspace_id = w.id
        where ($1::text is null or u.email::text ilike $1 or u.display_name ilike $1)
          and ($2::text is null or u.id < $2)
        order by u.id desc
        limit $3`,
      [like, cursor, limit + 1],
    ),
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { data: page, next_cursor: hasMore ? page[page.length - 1].id : null };
});

// ---------------------------------------------------------------------------
// GET /admin/meetings — capture pipeline for the range: volumes, outcomes,
// punctuality, and failures grouped by the closed failure-code set.
// ---------------------------------------------------------------------------
export const GET_adminMeetings = adminRoute(async (_ctx, range) => {
  // tenancy: exempt — platform-admin dashboard; pipeline aggregates across tenants, gated by requirePlatformAdmin.
  const data = await withService(async (db) => {
    const totals = await db.one<{
      created: number;
      ready: number;
      failed: number;
      cancelled: number;
      in_flight: number;
      bot_sessions: number;
      upload_sessions: number;
      browser_sessions: number;
      punctual: number;
      punctuality_measured: number;
      join_delay_median_seconds: number | null;
      billable_seconds: number;
    }>(
      `select
         count(*)::int as created,
         count(*) filter (where s.status = 'ready')::int as ready,
         count(*) filter (where s.status = 'failed')::int as failed,
         count(*) filter (where s.status = 'cancelled')::int as cancelled,
         count(*) filter (where s.status not in ('ready','failed','cancelled','deleted'))::int as in_flight,
         count(*) filter (where s.source = 'bot')::int as bot_sessions,
         count(*) filter (where s.source = 'upload')::int as upload_sessions,
         count(*) filter (where s.source = 'browser')::int as browser_sessions,
         -- Join punctuality (§19.2): the bot was in the call within a minute of
         -- the scheduled start. Measured only where both timestamps exist.
         count(*) filter (where s.source = 'bot' and s.scheduled_at is not null and s.started_at is not null
                            and s.started_at <= s.scheduled_at + interval '1 minute')::int as punctual,
         count(*) filter (where s.source = 'bot' and s.scheduled_at is not null and s.started_at is not null)::int
           as punctuality_measured,
         (percentile_cont(0.5) within group (
            order by extract(epoch from s.started_at - s.scheduled_at))
            filter (where s.source = 'bot' and s.scheduled_at is not null and s.started_at is not null)
         )::float8 as join_delay_median_seconds,
         coalesce(sum(s.billable_seconds), 0)::bigint as billable_seconds
         from app.sessions s
        where s.created_at >= ${START} and s.created_at < ${END}`,
      [range.fromDay, range.toDay],
    );

    const platforms = await db.query<{ platform: string | null; count: number }>(
      `select s.platform::text as platform, count(*)::int as count
         from app.sessions s
        where s.created_at >= ${START} and s.created_at < ${END}
        group by s.platform order by count desc`,
      [range.fromDay, range.toDay],
    );

    const failures = await db.query<{ failure_code: string; count: number }>(
      `select s.failure_code, count(*)::int as count
         from app.sessions s
        where s.status = 'failed'
          and s.status_changed_at >= ${START} and s.status_changed_at < ${END}
        group by s.failure_code order by count desc`,
      [range.fromDay, range.toDay],
    );

    const recentFailures = await db.query<{
      id: string;
      created_at: string;
      platform: string | null;
      source: string;
      failure_code: string;
      workspace_name: string | null;
      owner_email: string | null;
    }>(
      `select s.id, s.created_at, s.platform::text as platform, s.source::text as source, s.failure_code,
              w.name as workspace_name, u.email::text as owner_email
         from app.sessions s
         left join app.workspaces w on w.id = s.workspace_id
         left join app.users u on u.id = s.owner_user_id
        where s.status = 'failed'
          and s.status_changed_at >= ${START} and s.status_changed_at < ${END}
        order by s.status_changed_at desc
        limit 20`,
      [range.fromDay, range.toDay],
    );

    return { totals, platforms: platforms.rows, failures: failures.rows, recentFailures: recentFailures.rows };
  });

  // Attach the pipeline stage each failure code belongs to, from the closed set.
  const failuresWithStage = data.failures.map((f) => ({
    ...f,
    stage: isFailureCode(f.failure_code) ? FAILURE_CODES[f.failure_code].stage : "any",
  }));

  const t = data.totals;
  return {
    range,
    totals: {
      created: t.created,
      ready: t.ready,
      failed: t.failed,
      cancelled: t.cancelled,
      in_flight: t.in_flight,
      by_source: { bot: t.bot_sessions, upload: t.upload_sessions, browser: t.browser_sessions },
      billable_seconds: t.billable_seconds,
    },
    punctuality: {
      // null when no bot session in the range has both timestamps — unknown, not perfect.
      ratio: t.punctuality_measured > 0 ? t.punctual / t.punctuality_measured : null,
      measured: t.punctuality_measured,
      on_time: t.punctual,
      median_delay_seconds: t.join_delay_median_seconds,
    },
    platforms: data.platforms,
    failures: failuresWithStage,
    recent_failures: data.recentFailures,
  };
});

// ---------------------------------------------------------------------------
// GET /admin/usage — the quota ledger: what was consumed in the range, and the
// current Israeli month's balances per workspace (the model has no credits;
// usage is seconds, plus a meeting count on metered plans).
// ---------------------------------------------------------------------------
export const GET_adminUsage = adminRoute(async (_ctx, range) => {
  // tenancy: exempt — platform-admin dashboard; ledger aggregates across tenants, gated by requirePlatformAdmin.
  const data = await withService(async (db) => {
    const totals = await db.one<{
      consumed_seconds: number;
      meetings: number;
      topup_seconds: number;
      topups: number;
      active_workspaces: number;
    }>(
      `select
         coalesce(-sum(l.seconds) filter (where l.kind = 'consume'), 0)::bigint as consumed_seconds,
         count(distinct l.session_id) filter (where l.kind = 'consume')::int as meetings,
         coalesce(sum(l.seconds) filter (where l.kind = 'topup'), 0)::bigint as topup_seconds,
         count(*) filter (where l.kind = 'topup')::int as topups,
         count(distinct l.workspace_id) filter (where l.kind = 'consume')::int as active_workspaces
         from app.quota_ledger l
        where l.created_at >= ${START} and l.created_at < ${END}`,
      [range.fromDay, range.toDay],
    );

    const topWorkspaces = await db.query<{
      workspace_id: string;
      workspace_name: string;
      plan_code: string;
      entitled_seconds: number;
      consumed_seconds: number;
      balance_seconds: number;
    }>(
      `select w.id as workspace_id, w.name as workspace_name, w.plan_code,
              coalesce(sum(l.seconds) filter (where l.kind in ('grant','topup','adjust','expire')), 0)::bigint
                as entitled_seconds,
              coalesce(-sum(l.seconds) filter (where l.kind = 'consume'), 0)::bigint as consumed_seconds,
              coalesce(sum(l.seconds), 0)::bigint as balance_seconds
         from app.quota_ledger l
         join app.workspaces w on w.id = l.workspace_id
        where l.period = app.quota_period(now())
        group by w.id, w.name, w.plan_code
        order by consumed_seconds desc
        limit 10`,
    );

    const period = await db.one<{ period: string }>(`select app.quota_period(now()) as period`);
    return { totals: totals, topWorkspaces: topWorkspaces.rows, period: period.period };
  });

  return {
    range,
    in_range: data.totals,
    current_period: { period: data.period, top_workspaces: data.topWorkspaces },
  };
});

// ---------------------------------------------------------------------------
// GET /admin/calendar — integration health: states per provider, tokens about
// to expire, and syncs gone quiet. Snapshots of now; the range does not apply.
// ---------------------------------------------------------------------------
export const GET_adminCalendar = adminRoute(async () => {
  // tenancy: exempt — platform-admin dashboard; integration-state counts across tenants, gated by requirePlatformAdmin.
  const data = await withService(async (db) => {
    const states = await db.query<{ kind: string; status: string; count: number }>(
      `select i.kind::text as kind, i.status::text as status, count(*)::int as count
         from app.integrations i
        group by i.kind, i.status order by i.kind, i.status`,
    );
    const health = await db.one<{
      expiring_7d: number;
      stale_sync_24h: number;
      never_synced: number;
      pending_revocations: number;
    }>(
      `select
         (select count(*)::int from app.integrations i
           where i.status = 'active' and i.token_expires_at is not null
             and i.token_expires_at between now() and now() + interval '7 days') as expiring_7d,
         (select count(*)::int from app.integrations i
           where i.status = 'active' and i.kind in ('google_calendar','microsoft')
             and i.last_sync_at is not null and i.last_sync_at < now() - interval '24 hours') as stale_sync_24h,
         (select count(*)::int from app.integrations i
           where i.status = 'active' and i.kind in ('google_calendar','microsoft')
             and i.last_sync_at is null) as never_synced,
         (select count(*)::int from app.pending_revocations) as pending_revocations`,
    );
    return { states: states.rows, health };
  });
  return { generated_at: new Date().toISOString(), states: data.states, ...data.health };
});
