import "server-only";
import { requireTrialActivation } from "./trial-activation";
import { lockWorkspace, withService, withServiceTx, type Db } from "./db";
import { enqueue, QUEUES } from "./jobs";
import { notify } from "./notify";
import { problem, ProblemError } from "./problem";

/**
 * Quota. §14
 *
 * Balance is the sum of a signed ledger [ADR-05]. There is no counter, so there
 * is nothing to drift: grants and top-ups are positive, holds and consumes
 * negative, and a release is the positive inverse of its hold.
 *
 * Each recording attempt has a hold and release in the same period; a
 * failed attempt keeps its history when explicitly retried:
 *
 *   hold      written in the same transaction that creates the session,
 *             under the per-workspace advisory lock (§14.3)
 *   release   gives the estimate back — written by consume() alongside the
 *             consume, or alone by release() when no consume exists
 *   consume   takes the true figure, exactly once
 *
 * Release-then-consume rather than a single adjustment keeps every entry
 * independently meaningful when reading the ledger to answer a billing dispute.
 * Unique reservations and a unique consume per session prevent double
 * charging, including explicit retries; the lock plus the
 * "consume exists?" check make the first consume the only one, and a release
 * after a consume a no-op rather than a refund of real usage. [FR-BIL-007]
 *
 * The pair is written in the hold's period, not the current one. A meeting
 * reserved at 23:50 on the 31st and settled at 00:10 on the 1st must not hand
 * its estimate back to the new month while the old month keeps the hold.
 *
 * The period's grant is computed, not scheduled: every read and hold calls
 * app.ensure_period_grant() (0037), which writes whatever the current plan is
 * owed this month and nothing more. A new workspace, the first minutes of the
 * 1st and a mid-month upgrade all see the right number without waiting for a job.
 */

export interface QuotaState {
  period: string;
  entitled_seconds: number;
  consumed_seconds: number;
  held_seconds: number;
  remaining_seconds: number;
  /** Purchased this period — part of entitled_seconds, and gone at the reset. FR-BIL-003 */
  topup_seconds: number;
  /** FR-BIL-005: 'warning' from 80% consumed, 'exhausted' when nothing remains. */
  warning: "none" | "warning" | "exhausted";
  /** 00:00 on the next 1st, Asia/Jerusalem. FR-BIL-002 */
  resets_at: string;
  /** Lifetime free meetings; monthly meetings for other count-metered plans; null otherwise. */
  meetings: MeetingsState | null;
}

/** The share of the month's entitlement at which the warning starts. FR-BIL-005 */
export const WARNING_RATIO = 0.8;

/**
 * A plan metered in meetings (app.plans.quota_meetings, 0043) — the trial's
 * "5 meetings total". Free workspaces count their complete ledger history; other
 * meeting-metered plans count the current month. A refunded failed attempt does not count —
 * a meeting that failed before a usable transcript existed, or was cancelled
 * or discarded first (FR-BIL-007). The seconds ledger still runs underneath,
 * capped at count × maximum meeting length.
 */
export interface MeetingsState {
  used: number;
  limit: number;
  remaining: number;
  /** Same thresholds as the hours: 'warning' from 80% used, 'exhausted' at the limit. */
  warning: QuotaState["warning"];
}

/** The meeting figures for a count and a plan's limit. Pure; exported for tests. */
export function meetingsState(used: number, limit: number): MeetingsState {
  const u = Math.max(0, Math.floor(used));
  const l = Math.max(0, Math.floor(limit));
  const remaining = Math.max(0, l - u);
  return {
    used: u,
    limit: l,
    remaining,
    warning: remaining <= 0 ? "exhausted" : u >= l * WARNING_RATIO ? "warning" : "none",
  };
}

/** Whether one more meeting may start. A null limit is a plan metered in hours only. Pure. */
export function meetingAllowed(used: number, limit: number | null): boolean {
  return limit === null || meetingsState(used, limit).remaining > 0;
}

const WARNING_RANK: Record<QuotaState["warning"], number> = { none: 0, warning: 1, exhausted: 2 };

/**
 * The workspace's lifetime free meetings (monthly for other plans), or null when not metered in
 * meetings. `excludeSessionId` leaves one session's own hold out of the count —
 * hold() passes the session it is holding for, so a redelivered hold is not
 * counted against itself. Ledger hold IDs survive deletion of the recording,
 * so deleting a used session cannot replenish the free allowance.
 */
export async function readMeetings(
  db: Db,
  workspaceId: string,
  excludeSessionId: string | null = null,
): Promise<MeetingsState | null> {
  const row = await db.maybe<{ meetings_limit: number | null; used: number }>(
    `select p.quota_meetings as meetings_limit,
            (select count(distinct coalesce(h.session_id, h.hold_id, h.id))::int
               from app.quota_ledger h
              where h.workspace_id = w.id and h.kind = 'hold'
                and (p.code = 'trial' or h.period = app.quota_period())
                and ($2::text is null or h.session_id is distinct from $2)
                and (exists (select 1 from app.quota_ledger c
                              where c.workspace_id = h.workspace_id
                                and (c.session_id = h.session_id or c.hold_id = h.hold_id)
                                and c.kind = 'consume')
                     or not exists (select 1 from app.quota_ledger r
                                     where r.workspace_id = h.workspace_id
                                       and r.kind = 'release' and r.hold_id = h.hold_id))) as used
       from app.workspaces w
       join app.plans p on p.code = w.plan_code
      where w.id = $1`,
    [workspaceId, excludeSessionId],
  );
  if (!row || row.meetings_limit === null) return null;
  return meetingsState(Number(row.used), Number(row.meetings_limit));
}

/** The Asia/Jerusalem calendar month. §17.5 — a user told their quota resets on the 1st means their 1st. */
export async function currentPeriod(db: Db): Promise<string> {
  const row = await db.one<{ period: string }>("select app.quota_period() as period");
  return row.period;
}

/**
 * Writes the current period's grant if the workspace is owed one (0037).
 * Returns the seconds granted now — 0 almost always.
 */
export async function ensureGrant(db: Db, workspaceId: string): Promise<number> {
  const row = await db.one<{ granted: number }>("select app.ensure_period_grant($1) as granted", [workspaceId]);
  return Number(row.granted);
}

function warningFor(entitled: number, consumed: number, balance: number): QuotaState["warning"] {
  if (balance <= 0) return "exhausted";
  if (entitled > 0 && consumed >= entitled * WARNING_RATIO) return "warning";
  return "none";
}

export async function readQuota(db: Db, workspaceId: string): Promise<QuotaState> {
  await ensureGrant(db, workspaceId);
  const row = await db.one<{
    period: string;
    entitled: number;
    topup: number;
    consumed: number;
    held: number;
    balance: number;
    resets_at: Date;
  }>(
    // `held` is what is still reserved: holds are negative and each release is
    // the positive inverse of its hold, so summing the pair and negating gives
    // the outstanding reservation — and a settled session contributes zero.
    //
    // `entitled` is everything that is not a session's own entry: grants,
    // top-ups, and adjustments (refund deductions, repair reversals). With
    // that, entitled − consumed − held is exactly the balance.
    `select app.quota_period() as period,
            coalesce(sum(seconds) filter (where kind in ('grant','topup','adjust','expire')), 0) as entitled,
            coalesce(sum(seconds) filter (where kind = 'topup'), 0)                              as topup,
            coalesce(-sum(seconds) filter (where kind = 'consume'), 0)                          as consumed,
            coalesce(-sum(seconds) filter (where kind in ('hold','release')), 0)                as held,
            coalesce(sum(seconds), 0)                                                           as balance,
            (date_trunc('month', now() at time zone 'Asia/Jerusalem') + interval '1 month')
              at time zone 'Asia/Jerusalem'                                                     as resets_at
       from app.quota_ledger
      where workspace_id = $1 and period = app.quota_period()`,
    [workspaceId],
  );
  const entitled = Number(row.entitled);
  const consumed = Number(row.consumed);
  const balance = Number(row.balance);
  const meetings = await readMeetings(db, workspaceId);
  const hours = warningFor(entitled, consumed, balance);
  return {
    period: row.period,
    entitled_seconds: entitled,
    consumed_seconds: consumed,
    held_seconds: Number(row.held),
    remaining_seconds: Math.max(0, balance),
    topup_seconds: Number(row.topup),
    // The worse of the two, so a trial on its last meeting warns like a
    // paid plan on its last hours. FR-BIL-005
    warning: meetings && WARNING_RANK[meetings.warning] > WARNING_RANK[hours] ? meetings.warning : hours,
    resets_at: new Date(row.resets_at).toISOString(),
    meetings,
  };
}

/**
 * Reserves an estimate against the balance, in the caller's transaction.
 *
 * §14.3: several bots can be dispatched at once and each checks the balance
 * before holding, so without serialisation they collectively overdraw. The
 * advisory lock covers the read-check-hold sequence and is released at commit —
 * a single-digit-millisecond transaction, scoped per workspace, so it never
 * becomes a global bottleneck.
 *
 * Bot callers reserve a strict budget bounded by remaining seconds and stop
 * at that budget. Other capture paths retain their estimated hold and verify
 * the actual media duration before processing.
 *
 * A refused hold, or one that leaves the balance under the workspace's
 * auto-recharge threshold, asks for a recharge (FR-BIL-004). The request is
 * committed on its own connection, so the refusal rolling back the caller's
 * transaction does not take the request with it; the worker re-checks
 * everything before it charges.
 *
 * A plan metered in meetings (the trial) is also refused once its applicable
 * count is reached — under the same lock, so two dispatches at once cannot both
 * take the last meeting. Every capture path (dispatch, upload, browser
 * recording, calendar auto-join) creates its session through here, which is
 * what makes this the one gate. Buying hours does not add meetings, so that
 * refusal asks for no recharge and points at the plans instead.
 */
export async function hold(
  db: Db,
  workspaceId: string,
  sessionId: string,
  estimatedSeconds: number,
  strictBudget = false,
): Promise<void> {
  await lockWorkspace(db, workspaceId);
  await requireTrialActivation(db, workspaceId);

  const prior = await sessionEntries(db, workspaceId, sessionId);
  if (prior.consumed) throw problem.validation("A charged session cannot reserve another recording.");
  if (prior.hold && !prior.released) return; // idempotent, including dispatch retries
  const state = await readQuota(db, workspaceId);
  const estimate = strictBudget
    ? Math.min(Math.max(0, Math.floor(estimatedSeconds)), state.remaining_seconds)
    : Math.max(0, Math.round(estimatedSeconds));

  const meetings = await readMeetings(db, workspaceId, sessionId);
  if (meetings && !meetingAllowed(meetings.used, meetings.limit)) {
    throw new ProblemError(
      "quota_exceeded",
      `All ${meetings.limit} included meetings are used.`,
      {
        requested_seconds: estimate,
        remaining_seconds: state.remaining_seconds,
        period: state.period,
        meetings_used: meetings.used,
        meetings_limit: meetings.limit,
        upgrade_url: "/pricing",
      },
    );
  }

  if (state.remaining_seconds <= 0 || (strictBudget && estimate < 60)) {
    await requestAutoRecharge(workspaceId, "exhausted");
    throw problem.quotaExceeded(estimate, state.remaining_seconds, state.period);
  }

  await db.query(
    `insert into app.quota_ledger (workspace_id, period, kind, seconds, session_id, hold_id)
     values ($1, app.quota_period(), 'hold', $2, $3, app.ulid())
     on conflict do nothing`,
    [workspaceId, -estimate, sessionId],
  );

  if (state.remaining_seconds - estimate < AUTO_RECHARGE_MAX_THRESHOLD) {
    await requestAutoRecharge(workspaceId, "low");
  }
}

/**
 * Which quota line, if any, one consumption crossed. FR-NOT-005, FR-BIL-006.
 *
 * Only a *crossing* counts: a session that takes usage from 70% to 85% warns,
 * the next one at 90% does not. Exhaustion outranks the warning when a single
 * long session crosses both. consume() additionally records each alert in
 * app.quota_alerts, so a top-up that moves the line and a second crossing do
 * not warn twice in one period.
 */
export function quotaCrossing(
  entitled: number,
  consumedAfter: number,
  justConsumed: number,
): "warning" | "exhausted" | null {
  if (entitled <= 0 || justConsumed <= 0) return null;
  const before = consumedAfter - justConsumed;
  if (before < entitled && consumedAfter >= entitled) return "exhausted";
  if (before < entitled * WARNING_RATIO && consumedAfter >= entitled * WARNING_RATIO) return "warning";
  return null;
}

interface SessionEntries {
  hold: { seconds: number; period: string; hold_id: string } | null;
  released: boolean;
  consumed: boolean;
}

async function sessionEntries(db: Db, workspaceId: string, sessionId: string): Promise<SessionEntries> {
  const res = await db.query<{ kind: string; seconds: number; period: string; hold_id: string }>(
    `select kind::text as kind, seconds, period, hold_id from app.quota_ledger
      where session_id = $1 and workspace_id = $2 and kind in ('hold','release','consume')
      order by created_at desc, id desc`,
    [sessionId, workspaceId],
  );
  const hold = res.rows.find((r) => r.kind === "hold");
  return {
    hold: hold ? { seconds: Number(hold.seconds), period: hold.period, hold_id: hold.hold_id } : null,
    released: res.rows.some((r) => r.kind === "release" && r.hold_id === hold?.hold_id),
    consumed: res.rows.some((r) => r.kind === "consume"),
  };
}

/**
 * Settles a session at its true duration: release(estimate) + consume(actual),
 * exactly once. A second call — a redelivered job, or a later stage calling
 * again — finds the consume and writes nothing, and warns nobody a second time.
 *
 * Signature unchanged. Called once a usable transcript exists (FR-BIL-007);
 * *when* is the pipeline's decision, the exactness is this function's.
 */
export async function consume(
  workspaceId: string,
  sessionId: string,
  actualSeconds: number,
): Promise<void> {
  const seconds = Math.max(0, Math.round(actualSeconds));
  let alert: "warning" | "exhausted" | null = null;
  let recipients: string[] = [];
  let balanceAfter: number | null = null;

  // Tenant predicate: workspace_id and session_id on every statement. §5.3 rule 1.
  await withServiceTx(async (db) => {
    await lockWorkspace(db, workspaceId);
    const entries = await sessionEntries(db, workspaceId, sessionId);
    if (entries.consumed) return;

    const periodRow = await db.one<{ period: string; current: string }>(
      "select coalesce($1::text, app.quota_period()::text) as period, app.quota_period()::text as current",
      [entries.hold?.period ?? null],
    );
    const period = periodRow.period;

    if (entries.hold && !entries.released) {
      await db.query(
        `insert into app.quota_ledger (workspace_id, period, kind, seconds, session_id, hold_id)
         values ($1, $2, 'release', $3, $4, $5)
         on conflict do nothing`,
        [workspaceId, period, -entries.hold.seconds, sessionId, entries.hold.hold_id],
      );
    }
    const inserted = await db.query(
      `insert into app.quota_ledger (workspace_id, period, kind, seconds, session_id, hold_id)
       values ($1, $2, 'consume', $3, $4, $5)
       on conflict do nothing`,
      [workspaceId, period, -seconds, sessionId, entries.hold?.hold_id ?? sessionId],
    );
    if (inserted.rowCount === 0) return;

    const q = await db.one<{ entitled: number; consumed: number; balance: number }>(
      `select coalesce(sum(seconds) filter (where kind in ('grant','topup','adjust','expire')), 0) as entitled,
              coalesce(-sum(seconds) filter (where kind = 'consume'), 0)                          as consumed,
              coalesce(sum(seconds), 0)                                                           as balance
         from app.quota_ledger
        where workspace_id = $1 and period = $2`,
      [workspaceId, period],
    );
    const entitled = Number(q.entitled);
    const consumed = Number(q.consumed);
    balanceAfter = Number(q.balance);

    // Alerts belong to the month being used. A late settlement of last
    // month's meeting does not warn about a month that is over.
    if (period !== periodRow.current || entitled <= 0) return;
    const reached = consumed >= entitled ? "exhausted" : consumed >= entitled * WARNING_RATIO ? "warning" : null;
    if (!reached) return;

    // Once per workspace per period for each (FR-BIL-005). An exhaustion
    // also consumes the warning, so a top-up afterwards does not produce a
    // stale "80%" notice for a month that already ran out.
    const fresh = await db.query<{ kind: string }>(
      `insert into app.quota_alerts (workspace_id, period, kind)
       select $1, $2, k from unnest($3::text[]) as k
       on conflict do nothing
       returning kind`,
      [workspaceId, period, reached === "exhausted" ? ["exhausted", "warning"] : ["warning"]],
    );
    if (!fresh.rows.some((r) => r.kind === reached)) return;
    alert = reached;

    // The person whose meeting it was, whoever holds the subscription, and
    // the workspace's admins — the people who can buy hours.
    const who = await db.query<{ user_id: string }>(
      `select owner_user_id as user_id from app.sessions where id = $1 and workspace_id = $2
        union
       select owner_user_id from app.workspaces where id = $2
        union
       select user_id from app.memberships
        where workspace_id = $2 and role = 'admin' and accepted_at is not null
          and revoked_at is null and user_id is not null`,
      [sessionId, workspaceId],
    );
    recipients = who.rows.map((r) => r.user_id);
  });

  // After commit: a notification about usage that was then rolled back would
  // be a lie. notify() never throws, so a failed write cannot undo the charge.
  for (const userId of recipients) {
    await notify(userId, {
      kind: "billing",
      title: alert === "exhausted" ? "quota.exhausted" : "quota.warning",
      body: alert === "exhausted" ? "quota.exhausted.body" : "quota.warning.body",
      workspaceId,
      sessionId,
    });
  }

  if (balanceAfter !== null && balanceAfter < AUTO_RECHARGE_MAX_THRESHOLD) {
    await requestAutoRecharge(workspaceId, balanceAfter <= 0 ? "exhausted" : "low");
  }
}

/**
 * Gives the estimate back without charging — only when no consume exists.
 * [FR-BIL-007] A session that was consumed has already had its hold released
 * by the consume; releasing again after it would hand back real usage.
 */
export async function release(workspaceId: string, sessionId: string): Promise<void> {
  // Tenant predicate: session_id and workspace_id on every statement.
  await withServiceTx(async (db) => {
    await lockWorkspace(db, workspaceId);
    const entries = await sessionEntries(db, workspaceId, sessionId);
    if (entries.consumed || !entries.hold || entries.released) return;
    await db.query(
      `insert into app.quota_ledger (workspace_id, period, kind, seconds, session_id, hold_id)
       values ($1, $2, 'release', $3, $4, $5)
       on conflict do nothing`,
      [workspaceId, entries.hold.period, -entries.hold.seconds, sessionId, entries.hold.hold_id],
    );
  });
}

/**
 * A purchased block of hours, in the current period. FR-BIL-003
 *
 * It counts toward this calendar month only (Asia/Jerusalem) and simply stops
 * counting at the reset, because the balance is per period — no sweep, no
 * 'expire' row, and so no way to dock a later month. `expires_at` records the
 * reset instant for display. `sourceRef` makes the write idempotent per
 * purchase: the same payment delivered twice lands once. Returns whether it
 * was written.
 */
export async function topUp(
  db: Db,
  workspaceId: string,
  seconds: number,
  note: string,
  opts: { sourceRef?: string | null } = {},
): Promise<boolean> {
  const res = await db.query(
    `insert into app.quota_ledger (workspace_id, period, kind, seconds, note, expires_at, source_ref)
     values ($1, app.quota_period(), 'topup', $2, $3,
             (date_trunc('month', now() at time zone 'Asia/Jerusalem') + interval '1 month')
               at time zone 'Asia/Jerusalem',
             $4)
     on conflict do nothing`,
    [workspaceId, Math.max(0, Math.round(seconds)), note, opts.sourceRef ?? null],
  );
  return res.rowCount > 0;
}

/**
 * Writes the period's grant if owed. Idempotent: see ensure_period_grant
 * (0037). The workspace's current plan decides the amount; the parameter is
 * kept for existing callers and ignored.
 */
export async function grantForPeriod(db: Db, workspaceId: string, _planCode?: string): Promise<boolean> {
  return (await ensureGrant(db, workspaceId)) > 0;
}

// ---------------------------------------------------------------------------
// Auto-recharge trigger. FR-BIL-004
// ---------------------------------------------------------------------------

/** The largest threshold a workspace can choose (0038's check), so a cheap pre-filter. */
const AUTO_RECHARGE_MAX_THRESHOLD = 36_000;

/**
 * Asks the worker to buy a block of hours if the workspace has auto-recharge
 * on and its balance is under its threshold (or gone). Never charges here:
 * the charge is an external call, and it belongs in a job with its own
 * idempotency key, not in a request. Keyed per workspace, period and block
 * index, so however many sessions trip the threshold at once, one block is
 * bought. Never throws.
 */
export async function requestAutoRecharge(
  workspaceId: string,
  reason: "low" | "exhausted",
): Promise<boolean> {
  try {
    // Tenant predicate: workspace_id = the workspace whose balance ran low.
    return await withService(async (db) => {
      const row = await db.maybe<{ threshold: number; balance: number; period: string; blocks: number }>(
        `select bp.auto_recharge_threshold_seconds as threshold,
                app.quota_period()::text as period,
                (select coalesce(sum(l.seconds), 0) from app.quota_ledger l
                  where l.workspace_id = bp.workspace_id and l.period = app.quota_period()) as balance,
                (select count(*)::int from app.quota_ledger l
                  where l.workspace_id = bp.workspace_id and l.period = app.quota_period()
                    and l.kind = 'topup' and l.note like 'auto-recharge%') as blocks
           from app.billing_profiles bp
          where bp.workspace_id = $1 and bp.auto_recharge_enabled`,
        [workspaceId],
      );
      if (!row) return false;
      if (reason === "low" && Number(row.balance) >= Number(row.threshold)) return false;
      return enqueue(
        db,
        QUEUES.autoRecharge,
        { workspace_id: workspaceId, period: row.period, block: row.blocks, reason },
        { key: `${QUEUES.autoRecharge}|${workspaceId}|${row.period}|${row.blocks}` },
      );
    });
  } catch (err) {
    console.error("[quota] auto-recharge request failed", err instanceof Error ? err.message : err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Entitlements. §14.4
// ---------------------------------------------------------------------------

/** The entitlement row that gates a feature. §14.4 — one source of truth. */
export interface Plan {
  code: string;
  display_name: string;
  monthly_price_cents: number | null;
  annual_price_cents: number | null;
  currency: string;
  quota_seconds: number;
  /** Meetings a month, for a plan metered in meetings (0043); null = hours only. */
  quota_meetings: number | null;
  seats_included: number;
  extra_seat_cents: number | null;
  overage_cents_hour: number;
  max_session_seconds: number;
  features: Record<string, boolean>;
  is_public: boolean;
  sort_order: number;
  trial_days: number | null;
  psp_price_monthly: string | null;
  psp_price_annual: string | null;
  psp_price_seat_monthly: string | null;
  psp_price_seat_annual: string | null;
}

export async function readPlan(db: Db, code: string): Promise<Plan> {
  const plan = await db.maybe<Plan>("select * from app.plans where code = $1", [code]);
  if (!plan) throw problem.notFound(`plan ${code}`);
  return plan;
}

export async function listPublicPlans(db: Db): Promise<Plan[]> {
  const res = await db.query<Plan>(
    "select * from app.plans where is_public order by sort_order",
  );
  return res.rows;
}

/** "kb" is the C6 key; "knowledge_base" its older spelling. Either answers for both. */
function planHas(plan: Plan, feature: string): boolean {
  const f = plan.features ?? {};
  if (feature === "kb" || feature === "knowledge_base") return !!(f.kb || f.knowledge_base);
  return !!f[feature];
}

/**
 * Throws unless the plan includes the feature. The gate reads the same row the
 * pricing page renders, which is what stops the two disagreeing. [FR-SET-004]
 */
export async function requireFeature(db: Db, planCode: string, feature: string): Promise<void> {
  const plan = await readPlan(db, planCode);
  if (!planHas(plan, feature)) throw problem.planRequired(feature);
}

/** Caps a session at the plan's maximum length. The overdraw bound of §14.3. */
export async function maxSessionSeconds(db: Db, planCode: string): Promise<number> {
  return (await readPlan(db, planCode)).max_session_seconds;
}

// ---------------------------------------------------------------------------
// [pipeline] additions — appended, per the file's ownership rule.
// ---------------------------------------------------------------------------

/**
 * Refuses unless `seconds` fits in what remains this period. FR-CAP-033
 *
 * `hold` only refuses an empty balance; an upload knows its length before it
 * starts, so it is refused up front — with the top-up path — rather than after
 * the bytes are already stored.
 */
export async function requireSeconds(db: Db, workspaceId: string, seconds: number): Promise<QuotaState> {
  const state = await readQuota(db, workspaceId);
  const wanted = Math.max(0, Math.round(seconds));
  if (wanted > 0 && state.remaining_seconds < wanted) {
    throw problem.quotaExceeded(wanted, state.remaining_seconds, state.period);
  }
  return state;
}

/**
 * The seconds one session may still use: the period balance plus the hold that
 * session itself still has outstanding. §8.4 — the probed duration of an upload
 * is checked against this, since its own hold is already in the balance.
 */
export async function availableForSession(db: Db, workspaceId: string, sessionId: string): Promise<number> {
  const row = await db.one<{ balance: number; own_hold: number }>(
    `select coalesce(sum(seconds) filter (where period = app.quota_period()), 0) as balance,
            coalesce(-sum(seconds) filter (where session_id = $2 and kind in ('hold','release')), 0) as own_hold
       from app.quota_ledger
      where workspace_id = $1`,
    [workspaceId, sessionId],
  );
  return Math.max(0, Number(row.balance) + Math.max(0, Number(row.own_hold)));
}

/** Whether the session has been charged (a consume entry exists). FR-BIL-007 */
export async function hasConsumed(db: Db, workspaceId: string, sessionId: string): Promise<boolean> {
  const row = await db.maybe(
    `select 1 from app.quota_ledger
      where session_id = $1 and workspace_id = $2 and kind = 'consume'`,
    [sessionId, workspaceId],
  );
  return row !== null;
}

// ---------------------------------------------------------------------------
// [pipeline] may append exported functions below this line.
// ---------------------------------------------------------------------------

/** Re-check before external dispatch. Only an outstanding, current-period
 * reservation can start a bot. Other meetings never borrow these seconds. */
export async function botCaptureBudget(db: Db, workspaceId: string, sessionId: string, planCap: number): Promise<number> {
  await lockWorkspace(db, workspaceId);
  const meetings = await readMeetings(db, workspaceId, sessionId);
  if (meetings && !meetingAllowed(meetings.used, meetings.limit)) return 0;
  const reserved = await db.maybe<{ seconds: number }>(
    `select -h.seconds as seconds from app.quota_ledger h
      where h.workspace_id = $1 and h.session_id = $2 and h.kind = 'hold'
        and h.period = app.quota_period()
        and not exists (select 1 from app.quota_ledger r where r.session_id = h.session_id
          and (r.kind = 'consume' or (r.kind = 'release' and r.hold_id = h.hold_id)))`,
    [workspaceId, sessionId],
  );
  if (!reserved) return 0;
  const available = await availableForSession(db, workspaceId, sessionId);
  // The provider accepts whole minutes; never round past the reserved quota.
  return Math.floor(Math.max(0, Math.min(planCap, Number(reserved.seconds), available)) / 60) * 60;
}
