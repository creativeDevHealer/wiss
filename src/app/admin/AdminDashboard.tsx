"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * The platform-admin dashboard. [admin]
 *
 * Hebrew, RTL, Wiss design tokens. One date range feeds every section; each
 * section loads independently (a failed one says so and the rest still render),
 * and "unavailable" is a distinct state that is never drawn as zero — the
 * Chatmen rule: a panel that can silently show wrong numbers is worse than one
 * that says it cannot.
 */

// --- types mirroring /api/v1/admin/* ----------------------------------------
interface Range {
  fromDay: string;
  toDay: string;
  preset: string | null;
  days: number;
}
interface Overview {
  range: Range;
  generated_at: string;
  signups: number;
  onboarded: number;
  trials_started: number;
  billing: {
    charges_count: number;
    revenue_agorot: number;
    refunds_agorot: number;
    refunds_count: number;
    net_agorot: number;
    by_kind: { kind: string; count: number; amount_agorot: number }[];
    failures:
      | { events: number; customers: number; window_complete: true }
      | { events: null; customers: null; window_complete: false; partial_events: number };
  };
  conversion: { new_paying_workspaces: number; trials_started: number; ratio: number | null };
  cancellations: { deleted_events: number | null; window_complete: boolean; renewal_off_now: number };
  snapshot: {
    users_total: number;
    trialing: number;
    active: number;
    past_due: number;
    canceled: number;
    ever_paid_workspaces: number;
    auto_recharge_disabled: number;
  };
}
interface Onboarding {
  funnel: {
    signups: number;
    verified: number;
    onboarded: number;
    chose_plan: number;
    chose_trial: number;
    chose_free: number;
  };
  milestones: { calendar_connected: number; first_meeting: number; card_trial: number };
  stuck_now: { step: number; count: number; stale_48h: number }[];
  attribution: { answer: string | null; count: number }[];
  roles: { answer: string | null; count: number }[];
}
interface Sources {
  available: boolean;
  reason?: string;
  visits?: { events: number; visitors: number; unknown_visitors: number };
  visits_by_source?: { key: string | null; events: number; visitors: number }[];
  funnel_by_source?: {
    key: string | null;
    signups: number;
    calendar: number;
    meeting: number;
    trial: number;
    paid: number;
  }[];
  coverage?: { users_created: number; signup_touches: number; unmeasured: number };
  checkout?: { workspaces: number; trialed: number };
}
interface SeriesDay {
  day: string;
  signups: number;
  revenue_agorot: number;
  meetings: number;
  meetings_failed: number;
}
interface Meetings {
  totals: {
    created: number;
    ready: number;
    failed: number;
    cancelled: number;
    in_flight: number;
    by_source: { bot: number; upload: number; browser: number };
    billable_seconds: number;
  };
  punctuality: { ratio: number | null; measured: number; on_time: number; median_delay_seconds: number | null };
  platforms: { platform: string | null; count: number }[];
  failures: { failure_code: string; count: number; stage: string }[];
  recent_failures: {
    id: string;
    created_at: string;
    platform: string | null;
    source: string;
    failure_code: string;
    workspace_name: string | null;
    owner_email: string | null;
  }[];
}
interface Usage {
  in_range: {
    consumed_seconds: number;
    meetings: number;
    topup_seconds: number;
    topups: number;
    active_workspaces: number;
  };
  current_period: {
    period: string;
    top_workspaces: {
      workspace_id: string;
      workspace_name: string;
      plan_code: string;
      entitled_seconds: number;
      consumed_seconds: number;
      balance_seconds: number;
    }[];
  };
}
interface CalendarHealth {
  states: { kind: string; status: string; count: number }[];
  expiring_7d: number;
  stale_sync_24h: number;
  never_synced: number;
  pending_revocations: number;
}
interface AdminUser {
  id: string;
  email: string;
  display_name: string;
  created_at: string;
  onboarding_done_at: string | null;
  deleted_at: string | null;
  workspace_name: string | null;
  plan_code: string | null;
  sub_status: string | null;
  cancel_at_period_end: boolean | null;
  current_period_end: string | null;
  trial_end: string | null;
  sessions_total: number;
}

// --- formatting (he-IL, Asia/Jerusalem) --------------------------------------
const TZ = "Asia/Jerusalem";
const nf = new Intl.NumberFormat("he-IL");
const fmtN = (v: number) => nf.format(v);
/** Agorot to whole shekels, truncated — ‎₪399.90 must not read as ₪400. */
const fmtIls = (agorot: number) => `₪${nf.format(Math.trunc(Math.abs(agorot) / 100) * Math.sign(agorot) || 0)}`;
const fmtPct = (r: number | null) => (r === null ? "—" : `${nf.format(Math.round(r * 1000) / 10)}%`);
const fmtHours = (seconds: number) => `${nf.format(Math.round((seconds / 3600) * 10) / 10)} שעות`;
const fmtDate = (iso: string) =>
  new Intl.DateTimeFormat("he-IL", { timeZone: TZ, day: "numeric", month: "numeric", year: "2-digit" }).format(new Date(iso));
const fmtDateTime = (iso: string) =>
  new Intl.DateTimeFormat("he-IL", { timeZone: TZ, day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }).format(
    new Date(iso),
  );
const dayLabel = (day: string) =>
  new Intl.DateTimeFormat("he-IL", { timeZone: TZ, day: "numeric", month: "numeric" }).format(new Date(`${day}T12:00:00Z`));

const SUB_STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: "פעיל", tone: "ok" },
  trialing: { label: "בניסיון", tone: "brand" },
  past_due: { label: "חיוב נכשל", tone: "danger" },
  canceled: { label: "בוטל", tone: "neutral" },
  incomplete: { label: "לא הושלם", tone: "warn" },
  unpaid: { label: "לא שולם", tone: "danger" },
  paused: { label: "מושהה", tone: "neutral" },
};
const PLATFORM: Record<string, string> = { zoom: "Zoom", meet: "Meet", teams: "Teams", other: "אחר" };
const SOURCE: Record<string, string> = { bot: "בוט", upload: "העלאה", browser: "דפדפן" };
const STAGE: Record<string, string> = {
  dispatch: "שיגור",
  join: "הצטרפות",
  capture: "הקלטה",
  ingest: "קליטת מדיה",
  transcribe: "תמלול",
  summarise: "סיכום",
  any: "כללי",
};
const KIND: Record<string, string> = { subscription: "מנוי", topup: "רכישת שעות", auto_recharge: "טעינה אוטומטית" };
const INTEGRATION: Record<string, string> = {
  google_calendar: "יומן Google",
  microsoft: "יומן Microsoft",
  zoom: "Zoom",
  whatsapp: "WhatsApp",
};
const INTEGRATION_STATUS: Record<string, { label: string; tone: string }> = {
  active: { label: "פעיל", tone: "ok" },
  expired: { label: "פג תוקף", tone: "warn" },
  revoked: { label: "נותק", tone: "neutral" },
  error: { label: "שגיאה", tone: "danger" },
};
const FAILURE_HE: Record<string, string> = {
  dispatch_timeout: "השיגור לא הושלם בזמן",
  join_timeout: "הבוט לא הצליח להיכנס בזמן",
  not_admitted: "הבוט לא הוכנס לפגישה",
  meeting_locked: "הפגישה נעולה",
  invalid_join_url: "קישור פגישה לא תקין",
  removed_by_host: "המארח הוציא את הבוט",
  platform_unsupported: "פלטפורמה לא נתמכת",
  media_unreadable: "המדיה לא קריאה",
  media_empty: "המדיה ריקה",
  quota_exceeded: "המכסה נגמרה",
  asr_failed: "התמלול נכשל",
  asr_timeout: "התמלול לא הסתיים בזמן",
  llm_failed: "הסיכום נכשל",
  llm_invalid_output: "פלט סיכום לא תקין",
  llm_timeout: "הסיכום לא הסתיים בזמן",
  stage_timeout: "שלב נתקע",
  cancelled_by_user: "בוטל על ידי המשתמש",
  internal_error: "שגיאה פנימית",
  host_absent: "המארח לא פתח את הפגישה",
  media_too_large: "קובץ גדול מדי",
  not_recorded: "לא הוקלט",
  no_one_joined: "איש לא הצטרף",
};

// --- data loading -------------------------------------------------------------
type Section<T> = { data: T | null; error: string | null; loading: boolean };
const initial = <T,>(): Section<T> => ({ data: null, error: null, loading: true });

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`/api/v1/${path}`, { cache: "no-store" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { detail?: string; title?: string } | null;
    throw new Error(body?.detail ?? body?.title ?? `שגיאה ${res.status}`);
  }
  return res.json() as Promise<T>;
}

const PRESETS: { key: string; label: string }[] = [
  { key: "today", label: "היום" },
  { key: "7d", label: "7 ימים" },
  { key: "30d", label: "30 יום" },
  { key: "month", label: "החודש" },
];

export default function AdminDashboard({ adminEmail }: { adminEmail: string }) {
  const [preset, setPreset] = useState<string>("today");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const custom = preset === "custom" && customFrom && customTo;
  const rangeQuery = custom ? `from=${customFrom}&to=${customTo}` : `preset=${preset === "custom" ? "today" : preset}`;

  const [overview, setOverview] = useState<Section<Overview>>(initial());
  const [onboarding, setOnboarding] = useState<Section<Onboarding>>(initial());
  const [sources, setSources] = useState<Section<Sources>>(initial());
  const [series, setSeries] = useState<Section<{ data: SeriesDay[] }>>(initial());
  const [meetings, setMeetings] = useState<Section<Meetings>>(initial());
  const [usage, setUsage] = useState<Section<Usage>>(initial());
  const [calendar, setCalendar] = useState<Section<CalendarHealth>>(initial());
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const load = useCallback(() => {
    // Old numbers stay on screen while the new period loads: a blank page under
    // someone reading it is worse than a stale one with a spinner.
    const mark = <T,>(s: Section<T>): Section<T> => ({ ...s, loading: true });
    setOverview(mark);
    setOnboarding(mark);
    setSources(mark);
    setSeries(mark);
    setMeetings(mark);
    setUsage(mark);
    setCalendar(mark);
    const run = <T,>(path: string, set: (s: Section<T>) => void) =>
      getJson<T>(path).then(
        (data) => set({ data, error: null, loading: false }),
        (err: Error) => set({ data: null, error: err.message, loading: false }),
      );
    void Promise.allSettled([
      run<Overview>(`admin/overview?${rangeQuery}`, setOverview),
      run<Onboarding>(`admin/onboarding?${rangeQuery}`, setOnboarding),
      run<Sources>(`admin/sources?${rangeQuery}`, setSources),
      run<{ data: SeriesDay[] }>(`admin/series?${rangeQuery}`, setSeries),
      run<Meetings>(`admin/meetings?${rangeQuery}`, setMeetings),
      run<Usage>(`admin/usage?${rangeQuery}`, setUsage),
      run<CalendarHealth>(`admin/calendar`, setCalendar),
    ]).then(() => setUpdatedAt(new Date()));
  }, [rangeQuery]);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  const scope = custom
    ? `הנתונים: ${dayLabel(customFrom)}–${dayLabel(customTo)}`
    : `הנתונים: ${PRESETS.find((p) => p.key === preset)?.label ?? "היום"}`;

  return (
    <div dir="rtl" className="mx-auto max-w-6xl px-4 pb-16 pt-8 text-[var(--ink)]">
      <header className="mb-6">
        <h1 className="text-2xl font-semibold">ניהול Wiss</h1>
        <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">
          לוח קריאה בלבד · <span className="bdi">{adminEmail}</span> · ימים לפי שעון ישראל (Asia/Jerusalem)
        </p>
      </header>

      {/* date filter — one range for every number on the page */}
      <div className="surface mb-6 flex flex-wrap items-center gap-2 p-3">
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => setPreset(p.key)}
            className={`rounded-full px-3 py-1 text-[0.8125rem] transition ${
              preset === p.key
                ? "bg-[var(--accent-brand)] text-white"
                : "border border-[var(--line)] text-[var(--muted)] hover:border-[var(--line-strong)]"
            }`}
          >
            {p.label}
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-[var(--line)]" aria-hidden />
        <label className="flex items-center gap-1 text-[0.8125rem] text-[var(--muted)]">
          מ־
          <input
            type="date"
            value={customFrom}
            onChange={(e) => {
              setCustomFrom(e.target.value);
              if (e.target.value && customTo) setPreset("custom");
            }}
            className="field-outline rounded-md px-2 py-1 text-[0.8125rem]"
          />
        </label>
        <label className="flex items-center gap-1 text-[0.8125rem] text-[var(--muted)]">
          עד
          <input
            type="date"
            value={customTo}
            onChange={(e) => {
              setCustomTo(e.target.value);
              if (customFrom && e.target.value) setPreset("custom");
            }}
            className="field-outline rounded-md px-2 py-1 text-[0.8125rem]"
          />
        </label>
        <span className="ms-auto text-[0.75rem] text-[var(--faint)]">{scope}</span>
      </div>

      <OverviewSection s={overview} />
      <SourcesSection s={sources} />
      <OnboardingSection s={onboarding} />
      <SeriesSection s={series} />
      <MeetingsSection s={meetings} />
      <UsageSection s={usage} />
      <CalendarSection s={calendar} />
      <UsersSection />

      <footer className="mt-10 text-center text-[0.75rem] text-[var(--faint)]">
        {updatedAt
          ? `עודכן ב־${new Intl.DateTimeFormat("he-IL", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(updatedAt)}`
          : "טוען…"}
        {" · הלוח מתרענן כל דקה · אפס בטבלה אינו הוכחה שלא קרה דבר — סעיף שלא נטען אומר זאת במפורש"}
      </footer>
    </div>
  );
}

// --- shared bits --------------------------------------------------------------
function SectionShell({
  title,
  note,
  error,
  loading,
  children,
}: {
  title: string;
  note?: string;
  error: string | null;
  loading: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        {note ? <span className="text-[0.75rem] text-[var(--faint)]">{note}</span> : null}
        {loading ? <span className="spinner ms-1" aria-label="טוען" /> : null}
      </div>
      {error ? (
        <div className="surface border-[var(--color-danger)] p-4 text-[0.8125rem]">
          הסעיף לא נטען: <span className="bdi">{error}</span>. אין להסיק מכך שאין פעילות.
        </div>
      ) : (
        children
      )}
    </section>
  );
}

function Card({ label, value, sub, tone }: { label: string; value: string; sub?: React.ReactNode; tone?: "money" }) {
  return (
    <div className={`surface p-4 ${tone === "money" ? "border-[var(--accent-brand)]" : ""}`}>
      <div className="text-[0.8125rem] text-[var(--muted)]">{label}</div>
      <div className="mt-1 text-2xl font-semibold" style={{ fontVariantNumeric: "tabular-nums" }}>
        {value}
      </div>
      {sub ? <div className="mt-1 text-[0.75rem] text-[var(--faint)]">{sub}</div> : null}
    </div>
  );
}

function StatusPill({ label, tone }: { label: string; tone: string }) {
  const color =
    tone === "ok"
      ? "text-[var(--color-ok)] border-[var(--color-ok)]"
      : tone === "danger"
        ? "text-[var(--color-danger)] border-[var(--color-danger)]"
        : tone === "warn"
          ? "text-[var(--color-warn)] border-[var(--color-warn)]"
          : tone === "brand"
            ? "text-[var(--accent-brand)] border-[var(--accent-brand)]"
            : "text-[var(--muted)] border-[var(--line)]";
  return <span className={`inline-block rounded-full border px-2 py-0.5 text-[0.6875rem] ${color}`}>{label}</span>;
}

const th = "pb-2 pe-3 text-start font-medium text-[var(--muted)]";
const td = "border-t border-[var(--line)] py-2 pe-3 align-top";

// --- sections -----------------------------------------------------------------
function OverviewSection({ s }: { s: Section<Overview> }) {
  const d = s.data;
  return (
    <SectionShell title="סקירה" note="הרשמות, ניסיונות, מנויים והכנסות בטווח שנבחר" error={s.error} loading={s.loading}>
      {d ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card label="נרשמו" value={fmtN(d.signups)} sub={`${fmtN(d.onboarded)} השלימו הצטרפות בתקופה`} />
            <Card
              label="התחילו ניסיון (עם כרטיס)"
              value={fmtN(d.trials_started)}
              sub={`${fmtN(d.snapshot.trialing)} בניסיון עכשיו`}
            />
            <Card
              label="מנויים פעילים עכשיו"
              value={fmtN(d.snapshot.active)}
              sub={`${fmtN(d.snapshot.past_due)} בכשל חיוב · ${fmtN(d.cancellations.renewal_off_now)} ביטלו חידוש`}
            />
            <Card
              label="נכנס בתקופה"
              tone="money"
              value={fmtIls(d.billing.net_agorot)}
              sub={
                <>
                  {fmtN(d.billing.charges_count)} חיובים שעברו
                  {d.billing.refunds_agorot > 0 ? ` · אחרי ${fmtIls(d.billing.refunds_agorot)} זיכויים` : " · ללא זיכויים"}
                </>
              }
            />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card
              label="כשלי גבייה"
              value={d.billing.failures.window_complete ? fmtN(d.billing.failures.events) : "לא זמין"}
              sub={
                d.billing.failures.window_complete ? (
                  `אצל ${fmtN(d.billing.failures.customers)} לקוחות · מאירועי הספק`
                ) : (
                  <>אירועי הספק נשמרים כ־30 יום; בחלון הזמין: {fmtN(d.billing.failures.partial_events)}</>
                )
              }
            />
            <Card
              label="המרה בתקופה"
              value={fmtPct(d.conversion.ratio)}
              sub={`${fmtN(d.conversion.new_paying_workspaces)} שילמו לראשונה ÷ ${fmtN(
                d.conversion.trials_started,
              )} ניסיונות · מדד תקופתי, לא קוהורט`}
            />
            <Card
              label="ביטולי מנוי בתקופה"
              value={d.cancellations.window_complete ? fmtN(d.cancellations.deleted_events ?? 0) : "לא זמין"}
              sub={
                d.cancellations.window_complete
                  ? "מאירועי הספק (subscription.deleted)"
                  : "אירועי הספק נשמרים כ־30 יום בלבד"
              }
            />
            <Card
              label="סה״כ חשבונות"
              value={fmtN(d.snapshot.users_total)}
              sub={`${fmtN(d.snapshot.ever_paid_workspaces)} סביבות עבודה שילמו אי־פעם`}
            />
          </div>
          {d.billing.by_kind.length > 0 ? (
            <p className="mt-2 text-[0.75rem] text-[var(--faint)]">
              פירוק הכנסות:{" "}
              {d.billing.by_kind
                .map((k) => `${KIND[k.kind] ?? k.kind} ${fmtIls(k.amount_agorot)} (${fmtN(k.count)})`)
                .join(" · ")}
              {" · "}ברוטו כולל מע״מ, לפני עמלות הספק
            </p>
          ) : (
            <p className="mt-2 text-[0.75rem] text-[var(--faint)]">אין חיובים בתקופה. ספר החיובים כולל הצלחות בלבד.</p>
          )}
          {d.snapshot.auto_recharge_disabled > 0 ? (
            <p className="mt-1 text-[0.75rem] text-[var(--color-warn)]">
              אצל {fmtN(d.snapshot.auto_recharge_disabled)} סביבות עבודה הטעינה האוטומטית כובתה בעקבות כשל חיוב.
            </p>
          ) : null}
        </>
      ) : null}
    </SectionShell>
  );
}

const SOURCE_UNKNOWN = "לא ידוע (ללא UTM וללא מפנה)";

function SourcesSection({ s }: { s: Section<Sources> }) {
  const d = s.data;
  return (
    <SectionShell
      title="מקורות והמרה"
      note="מעקב first-party ללא עוגיות · מקור = utm_source, ואם אין — דומיין המפנה · ללא שניהם נספר כ״לא ידוע״"
      error={s.error}
      loading={s.loading}
    >
      {d && !d.available ? (
        <div className="surface p-4 text-[0.8125rem]">
          לא זמין עדיין — מיגרציית <span className="bdi">growth_events</span> טרם הורצה על בסיס הנתונים. עד אז
          האפליקציה עובדת כרגיל ופשוט לא נאסף מדד; שום דבר כאן אינו אפס.
        </div>
      ) : d && d.visits ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card
              label="כניסות לדפי הנחיתה"
              value={fmtN(d.visits.visitors)}
              sub={`ללא עוגייה — כל טעינת דף נספרת · ${fmtN(d.visits.unknown_visitors)} ממקור לא ידוע`}
            />
            <Card
              label="הרשמות עם מקור מתועד"
              value={fmtN(d.coverage?.signup_touches ?? 0)}
              sub={
                (d.coverage?.unmeasured ?? 0) > 0
                  ? `ועוד ${fmtN(d.coverage!.unmeasured)} חשבונות ללא מדידה (נרשמו לפני המעקב או בלי עוגייה)`
                  : "כל הנרשמים בטווח נמדדו"
              }
            />
            <Card
              label="פתחו דף תשלום"
              value={fmtN(d.checkout?.workspaces ?? 0)}
              sub={`מתוכם ${fmtN(d.checkout?.trialed ?? 0)} התחילו ניסיון · סביבות עבודה ייחודיות`}
            />
            <Card
              label="נטשו בדף התשלום"
              value={fmtN(Math.max(0, (d.checkout?.workspaces ?? 0) - (d.checkout?.trialed ?? 0)))}
              sub="פתחו ולא התחילו ניסיון עד כה"
            />
          </div>

          {(d.visits_by_source?.length ?? 0) > 0 ? (
            <div className="surface mt-3 overflow-x-auto p-4">
              <div className="mb-2 text-[0.8125rem] font-medium">כניסות לפי מקור</div>
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>מקור</th>
                    <th className={th}>כניסות</th>
                    <th className={th}>טעינות</th>
                  </tr>
                </thead>
                <tbody>
                  {d.visits_by_source!.map((r) => (
                    <tr key={r.key ?? "__unknown"}>
                      <td className={td}>
                        {r.key ? <span className="bdi">{r.key}</span> : <span className="text-[var(--faint)]">{SOURCE_UNKNOWN}</span>}
                      </td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>{fmtN(r.visitors)}</td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>{fmtN(r.events)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-3 text-[0.75rem] text-[var(--faint)]">אין כניסות מתועדות בטווח (המעקב נאסף רק מרגע פריסתו).</p>
          )}

          {(d.funnel_by_source?.length ?? 0) > 0 ? (
            <div className="surface mt-3 overflow-x-auto p-4">
              <div className="mb-1 text-[0.8125rem] font-medium">המרה לפי מקור ההרשמה</div>
              <p className="mb-2 text-[0.75rem] text-[var(--faint)]">
                קוהורט: מי שנרשמו בטווח, לפי מקור המגע הראשון · אבני הדרך נספרות גם אם קרו אחרי הטווח.
              </p>
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>מקור</th>
                    <th className={th}>נרשמו</th>
                    <th className={th}>חיברו יומן</th>
                    <th className={th}>פגישה ראשונה</th>
                    <th className={th}>התחילו ניסיון</th>
                    <th className={th}>שילמו</th>
                  </tr>
                </thead>
                <tbody>
                  {d.funnel_by_source!.map((r) => (
                    <tr key={r.key ?? "__unknown"}>
                      <td className={td}>
                        {r.key ? <span className="bdi">{r.key}</span> : <span className="text-[var(--faint)]">{SOURCE_UNKNOWN}</span>}
                      </td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>{fmtN(r.signups)}</td>
                      {[r.calendar, r.meeting, r.trial, r.paid].map((v, i) => (
                        <td key={i} className={td} style={{ fontVariantNumeric: "tabular-nums" }}>
                          {fmtN(v)} <span className="text-[var(--faint)]">({fmtPct(r.signups > 0 ? v / r.signups : null)})</span>
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </SectionShell>
  );
}

function OnboardingSection({ s }: { s: Section<Onboarding> }) {
  const d = s.data;
  const steps = d
    ? [
        { label: "נרשמו", count: d.funnel.signups },
        { label: "אימתו אימייל", count: d.funnel.verified },
        { label: "השלימו אונבורדינג", count: d.funnel.onboarded },
        { label: "בחרו מסלול", count: d.funnel.chose_plan },
      ]
    : [];
  const base = d?.funnel.signups ?? 0;
  const stuckTotal = d ? d.stuck_now.reduce((sum, r) => sum + r.count, 0) : 0;
  return (
    <SectionShell
      title="משפך הצטרפות"
      note="מי שנרשמו בטווח — וכמה מהם הגיעו לכל שלב, גם אם מאוחר יותר (קוהורט, לא מדד תקופתי)"
      error={s.error}
      loading={s.loading}
    >
      {d ? (
        <>
          <div className="surface p-4">
            {base > 0 ? (
              <div className="grid gap-2">
                {steps.map((step, i) => {
                  const dropped = i > 0 ? steps[i - 1].count - step.count : 0;
                  return (
                    <div key={step.label} className="grid grid-cols-[8.5rem_1fr] items-center gap-3">
                      <div className="text-[0.8125rem]">{step.label}</div>
                      <div>
                        <div className="h-5 overflow-hidden rounded-md bg-[var(--sunken)]">
                          <div
                            className="h-full rounded-md bg-[var(--accent-brand)]"
                            style={{ width: `${Math.max(step.count > 0 ? 2 : 0, (step.count / base) * 100)}%` }}
                          />
                        </div>
                        <div className="mt-0.5 text-[0.75rem] text-[var(--faint)]" style={{ fontVariantNumeric: "tabular-nums" }}>
                          {fmtN(step.count)} · {fmtPct(step.count / base)} מהנרשמים
                          {dropped > 0 ? ` · עזבו כאן: ${fmtN(dropped)}` : ""}
                        </div>
                      </div>
                    </div>
                  );
                })}
                <p className="mt-1 text-[0.75rem] text-[var(--faint)]">
                  בחירת המסלול: {fmtN(d.funnel.chose_trial)} ניסיון · {fmtN(d.funnel.chose_free)} חינם
                </p>
              </div>
            ) : (
              <p className="text-[0.75rem] text-[var(--faint)]">אין נרשמים בטווח שנבחר.</p>
            )}
          </div>

          <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3">
            <Card
              label="חיברו יומן"
              value={base > 0 ? fmtPct(d.milestones.calendar_connected / base) : "—"}
              sub={`${fmtN(d.milestones.calendar_connected)} מהקוהורט · Google או Microsoft`}
            />
            <Card
              label="קיימו פגישה ראשונה"
              value={base > 0 ? fmtPct(d.milestones.first_meeting / base) : "—"}
              sub={`${fmtN(d.milestones.first_meeting)} מהקוהורט`}
            />
            <Card
              label="התחילו ניסיון עם כרטיס"
              value={base > 0 ? fmtPct(d.milestones.card_trial / base) : "—"}
              sub={`${fmtN(d.milestones.card_trial)} מהקוהורט`}
            />
          </div>

          <div className="surface mt-3 overflow-x-auto p-4">
            <div className="mb-1 text-[0.8125rem] font-medium">תקועים באונבורדינג עכשיו · {fmtN(stuckTotal)} חשבונות</div>
            <p className="mb-2 text-[0.75rem] text-[var(--faint)]">
              כל החשבונות שטרם השלימו, לפי הצעד האחרון שנשמר — מצב עכשווי, סינון התאריכים לא חל כאן.
            </p>
            {d.stuck_now.length > 0 ? (
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>צעד</th>
                    <th className={th}>חשבונות</th>
                    <th className={th}>מעל 48 שעות</th>
                  </tr>
                </thead>
                <tbody>
                  {d.stuck_now.map((r) => (
                    <tr key={r.step}>
                      <td className={td}>{r.step === 0 ? "לא התחילו (אף צעד לא נשמר)" : `צעד ${fmtN(r.step)} מתוך 12`}</td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>{fmtN(r.count)}</td>
                      <td className={`${td} ${r.stale_48h > 0 ? "text-[var(--color-warn)]" : ""}`} style={{ fontVariantNumeric: "tabular-nums" }}>
                        {fmtN(r.stale_48h)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[0.75rem] text-[var(--faint)]">אין חשבונות באמצע אונבורדינג כרגע.</p>
            )}
          </div>

          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <AnswerBreakdown title="איך שמעו עלינו (בקוהורט)" rows={d.attribution} total={base} />
            <AnswerBreakdown title="מה התפקיד (בקוהורט)" rows={d.roles} total={base} />
          </div>
        </>
      ) : null}
    </SectionShell>
  );
}

function AnswerBreakdown({
  title,
  rows,
  total,
}: {
  title: string;
  rows: { answer: string | null; count: number }[];
  total: number;
}) {
  return (
    <div className="surface p-4">
      <div className="mb-2 text-[0.8125rem] font-medium">{title}</div>
      {total > 0 && rows.length > 0 ? (
        <ul className="grid gap-1 text-[0.75rem]">
          {rows.map((r) => (
            <li key={r.answer ?? "__none"} className="flex items-baseline justify-between gap-2">
              <span className={r.answer ? "" : "text-[var(--faint)]"}>{r.answer ?? "לא ענו (השאלה ניתנת לדילוג)"}</span>
              <span className="text-[var(--muted)]" style={{ fontVariantNumeric: "tabular-nums" }}>
                {fmtN(r.count)} · {fmtPct(r.count / total)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[0.75rem] text-[var(--faint)]">אין נתונים בטווח.</p>
      )}
    </div>
  );
}

function SeriesSection({ s }: { s: Section<{ data: SeriesDay[] }> }) {
  const days = s.data?.data ?? [];
  return (
    <SectionShell title="לפי יום" note="נרשמים, הכנסות ופגישות לכל יום בטווח · יום נוכחי חלקי" error={s.error} loading={s.loading}>
      {days.length > 0 ? (
        <div className="grid gap-3 md:grid-cols-3">
          <BarChart title="נרשמו ביום" days={days} value={(d) => d.signups} format={fmtN} />
          <BarChart title="הכנסות ביום" days={days} value={(d) => d.revenue_agorot} format={fmtIls} />
          <BarChart
            title="פגישות ביום"
            days={days}
            value={(d) => d.meetings}
            format={fmtN}
            sub={(d) => (d.meetings_failed > 0 ? `${fmtN(d.meetings_failed)} נכשלו` : null)}
          />
        </div>
      ) : null}
    </SectionShell>
  );
}

/** A small inline SVG bar chart, drawn right-to-left so the axis reads in RTL. */
function BarChart({
  title,
  days,
  value,
  format,
  sub,
}: {
  title: string;
  days: SeriesDay[];
  value: (d: SeriesDay) => number;
  format: (v: number) => string;
  sub?: (d: SeriesDay) => string | null;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 280;
  const H = 90;
  const max = Math.max(1, ...days.map(value));
  const bw = W / days.length;
  const peak = Math.max(...days.map(value));
  const hovered = hover !== null ? days[hover] : null;
  return (
    <div className="surface p-4">
      <div className="text-[0.8125rem] text-[var(--muted)]">{title}</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-2 w-full" role="img" aria-label={title} onMouseLeave={() => setHover(null)}>
        {days.map((d, i) => {
          const v = value(d);
          const h = v > 0 ? Math.max(2, (v / max) * (H - 8)) : 0;
          // Right-to-left: the first day is the rightmost bar.
          const x = W - (i + 1) * bw;
          return (
            <rect
              key={d.day}
              x={x + 1}
              y={H - h}
              width={Math.max(1, bw - 2)}
              height={h}
              rx={1.5}
              fill="var(--accent-brand)"
              opacity={hover === null || hover === i ? 0.9 : 0.35}
              onMouseEnter={() => setHover(i)}
            />
          );
        })}
      </svg>
      <div className="mt-1 text-[0.75rem] text-[var(--faint)]" style={{ fontVariantNumeric: "tabular-nums" }}>
        {hovered
          ? `${dayLabel(hovered.day)}: ${format(value(hovered))}${sub?.(hovered) ? ` · ${sub(hovered)}` : ""}`
          : `שיא ${format(peak)} ביום`}
      </div>
    </div>
  );
}

function MeetingsSection({ s }: { s: Section<Meetings> }) {
  const d = s.data;
  const concluded = d ? d.totals.ready + d.totals.failed : 0;
  return (
    <SectionShell
      title="פגישות והקלטות"
      note="לפי מועד יצירת הסשן בטווח · כשלים לפי מועד הכשל"
      error={s.error}
      loading={s.loading}
    >
      {d ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card
              label="פגישות בתקופה"
              value={fmtN(d.totals.created)}
              sub={`בוט ${fmtN(d.totals.by_source.bot)} · העלאה ${fmtN(d.totals.by_source.upload)} · דפדפן ${fmtN(
                d.totals.by_source.browser,
              )}`}
            />
            <Card
              label="הסתיימו בהצלחה"
              value={concluded > 0 ? fmtPct(d.totals.ready / concluded) : "—"}
              sub={`${fmtN(d.totals.ready)} מוכנות · ${fmtN(d.totals.failed)} נכשלו · ${fmtN(d.totals.in_flight)} בתהליך`}
            />
            <Card
              label="דיוק הצטרפות הבוט"
              value={fmtPct(d.punctuality.ratio)}
              sub={
                d.punctuality.measured > 0
                  ? `${fmtN(d.punctuality.on_time)} מתוך ${fmtN(d.punctuality.measured)} בתוך דקה מהמתוכנן · חציון איחור ${fmtN(
                      Math.round(d.punctuality.median_delay_seconds ?? 0),
                    )} שנ׳`
                  : "אין פגישות מתוזמנות שנמדדו בתקופה"
              }
            />
            <Card label="זמן חיוב" value={fmtHours(d.totals.billable_seconds)} sub="שניות לחיוב שנצברו בתקופה" />
          </div>

          {d.platforms.length > 0 ? (
            <p className="mt-2 text-[0.75rem] text-[var(--faint)]">
              לפי פלטפורמה: {d.platforms.map((p) => `${PLATFORM[p.platform ?? ""] ?? "ללא"} ${fmtN(p.count)}`).join(" · ")}
            </p>
          ) : null}

          {d.failures.length > 0 ? (
            <div className="surface mt-3 overflow-x-auto p-4">
              <div className="mb-2 text-[0.8125rem] font-medium">כשלים לפי סיבה</div>
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>שלב</th>
                    <th className={th}>סיבה</th>
                    <th className={th}>כמה</th>
                  </tr>
                </thead>
                <tbody>
                  {d.failures.map((f) => (
                    <tr key={f.failure_code}>
                      <td className={td}>{STAGE[f.stage] ?? f.stage}</td>
                      <td className={td}>
                        {FAILURE_HE[f.failure_code] ?? f.failure_code} <span className="bdi text-[var(--faint)]">({f.failure_code})</span>
                      </td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>
                        {fmtN(f.count)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-3 text-[0.75rem] text-[var(--faint)]">אין כשלים בתקופה שנבחרה.</p>
          )}

          {d.recent_failures.length > 0 ? (
            <div className="surface mt-3 overflow-x-auto p-4">
              <div className="mb-2 text-[0.8125rem] font-medium">כשלים אחרונים בתקופה (עד 20)</div>
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>מתי</th>
                    <th className={th}>מקור</th>
                    <th className={th}>פלטפורמה</th>
                    <th className={th}>סיבה</th>
                    <th className={th}>סביבת עבודה</th>
                  </tr>
                </thead>
                <tbody>
                  {d.recent_failures.map((f) => (
                    <tr key={f.id}>
                      <td className={td}>{fmtDateTime(f.created_at)}</td>
                      <td className={td}>{SOURCE[f.source] ?? f.source}</td>
                      <td className={td}>{PLATFORM[f.platform ?? ""] ?? "—"}</td>
                      <td className={td}>{FAILURE_HE[f.failure_code] ?? f.failure_code}</td>
                      <td className={td}>
                        {f.workspace_name ?? "—"}
                        {f.owner_email ? (
                          <>
                            {" "}
                            · <span className="bdi text-[var(--faint)]">{f.owner_email}</span>
                          </>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </SectionShell>
  );
}

function UsageSection({ s }: { s: Section<Usage> }) {
  const d = s.data;
  return (
    <SectionShell
      title="שימוש ומכסות"
      note="מתוך ספר המכסות (שניות) · המודל מודד דקות הקלטה, לא קרדיטים"
      error={s.error}
      loading={s.loading}
    >
      {d ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card label="זמן שנוצל בתקופה" value={fmtHours(d.in_range.consumed_seconds)} sub="רישומי consume בספר המכסות" />
            <Card label="פגישות שחויבו" value={fmtN(d.in_range.meetings)} sub="סשנים עם צריכה בתקופה" />
            <Card
              label="סביבות עבודה פעילות"
              value={fmtN(d.in_range.active_workspaces)}
              sub="עם צריכת מכסה כלשהי בתקופה"
            />
            <Card
              label="רכישות שעות"
              value={fmtN(d.in_range.topups)}
              sub={d.in_range.topup_seconds > 0 ? `${fmtHours(d.in_range.topup_seconds)} נוספו` : "ללא תוספות בתקופה"}
            />
          </div>
          <div className="surface mt-3 overflow-x-auto p-4">
            <div className="mb-2 text-[0.8125rem] font-medium">
              צרכני המכסה הגדולים · החודש הנוכחי ({d.current_period.period})
            </div>
            {d.current_period.top_workspaces.length > 0 ? (
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>סביבת עבודה</th>
                    <th className={th}>תוכנית</th>
                    <th className={th}>זכאות</th>
                    <th className={th}>נוצל</th>
                    <th className={th}>יתרה</th>
                  </tr>
                </thead>
                <tbody>
                  {d.current_period.top_workspaces.map((w) => (
                    <tr key={w.workspace_id}>
                      <td className={td}>{w.workspace_name}</td>
                      <td className={td}>
                        <span className="bdi">{w.plan_code}</span>
                      </td>
                      <td className={td}>{fmtHours(w.entitled_seconds)}</td>
                      <td className={td}>{fmtHours(w.consumed_seconds)}</td>
                      <td className={`${td} ${w.balance_seconds <= 0 ? "text-[var(--color-danger)]" : ""}`}>
                        {fmtHours(w.balance_seconds)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[0.75rem] text-[var(--faint)]">עוד אין רישומי מכסה החודש.</p>
            )}
          </div>
        </>
      ) : null}
    </SectionShell>
  );
}

function CalendarSection({ s }: { s: Section<CalendarHealth> }) {
  const d = s.data;
  const kinds = useMemo(() => {
    const map = new Map<string, { status: string; count: number }[]>();
    for (const row of d?.states ?? []) {
      const list = map.get(row.kind) ?? [];
      list.push(row);
      map.set(row.kind, list);
    }
    return [...map.entries()];
  }, [d]);
  return (
    <SectionShell title="חיבורים ויומנים" note="מצב עכשווי — סינון התאריכים לא חל כאן" error={s.error} loading={s.loading}>
      {d ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Card
              label="טוקנים שפגים בשבוע"
              value={fmtN(d.expiring_7d)}
              sub="חיבורים פעילים שתוקפם פג בתוך 7 ימים"
            />
            <Card label="סנכרון שקט ביממה" value={fmtN(d.stale_sync_24h)} sub="יומנים פעילים שלא סונכרנו 24 שעות" />
            <Card label="מעולם לא סונכרנו" value={fmtN(d.never_synced)} sub="יומנים פעילים ללא סנכרון ראשון" />
            <Card label="ניתוקים תקועים" value={fmtN(d.pending_revocations)} sub="ביטולי הרשאה שטרם הושלמו מול הספק" />
          </div>
          <div className="surface mt-3 overflow-x-auto p-4">
            {kinds.length > 0 ? (
              <table className="w-full text-[0.75rem]">
                <thead>
                  <tr>
                    <th className={th}>חיבור</th>
                    <th className={th}>מצב</th>
                  </tr>
                </thead>
                <tbody>
                  {kinds.map(([kind, rows]) => (
                    <tr key={kind}>
                      <td className={td}>{INTEGRATION[kind] ?? kind}</td>
                      <td className={`${td} space-x-1`}>
                        <span className="flex flex-wrap gap-1.5">
                          {rows.map((r) => (
                            <StatusPill
                              key={r.status}
                              label={`${INTEGRATION_STATUS[r.status]?.label ?? r.status} ${fmtN(r.count)}`}
                              tone={INTEGRATION_STATUS[r.status]?.tone ?? "neutral"}
                            />
                          ))}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[0.75rem] text-[var(--faint)]">אין חיבורים עדיין.</p>
            )}
          </div>
        </>
      ) : null}
    </SectionShell>
  );
}

function UsersSection() {
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [rows, setRows] = useState<AdminUser[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchPage = useCallback(async (query: string, after: string | null, replace: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (after) params.set("cursor", after);
      const res = await getJson<{ data: AdminUser[]; next_cursor: string | null }>(`admin/users?${params}`);
      setRows((prev) => (replace ? res.data : [...prev, ...res.data]));
      setCursor(res.next_cursor);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchPage(applied, null, true);
  }, [applied, fetchPage]);

  return (
    <SectionShell
      title="משתמשים"
      note="חיפוש בכל החשבונות לפי אימייל או שם · חדשים תחילה"
      error={null}
      loading={loading}
    >
      <form
        className="mb-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied(q.trim());
        }}
      >
        <input
          type="search"
          dir="ltr"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="אימייל או שם…"
          className="field-outline w-full max-w-xs rounded-md px-3 py-1.5 text-[0.8125rem]"
        />
        <button
          type="submit"
          className="rounded-md bg-[var(--accent-brand)] px-3 py-1.5 text-[0.8125rem] text-white"
        >
          חיפוש
        </button>
      </form>
      {error ? (
        <div className="surface border-[var(--color-danger)] p-4 text-[0.8125rem]">
          רשימת המשתמשים לא נטענה: <span className="bdi">{error}</span>
        </div>
      ) : (
        <div className="surface overflow-x-auto p-4">
          {rows.length > 0 ? (
            <table className="w-full text-[0.75rem]">
              <thead>
                <tr>
                  <th className={th}>חשבון</th>
                  <th className={th}>נרשמו</th>
                  <th className={th}>תוכנית</th>
                  <th className={th}>מנוי</th>
                  <th className={th}>פגישות</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((u) => {
                  const st = u.sub_status ? SUB_STATUS[u.sub_status] ?? { label: u.sub_status, tone: "neutral" } : null;
                  return (
                    <tr key={u.id} className={u.deleted_at ? "opacity-50" : ""}>
                      <td className={td}>
                        <span className="bdi">{u.email}</span>
                        {u.display_name ? <span className="text-[var(--faint)]"> · {u.display_name}</span> : null}
                        {u.deleted_at ? <span className="text-[var(--color-danger)]"> · נמחק</span> : null}
                        {!u.onboarding_done_at && !u.deleted_at ? (
                          <span className="text-[var(--faint)]"> · לא השלימו הצטרפות</span>
                        ) : null}
                      </td>
                      <td className={td}>{fmtDate(u.created_at)}</td>
                      <td className={td}>
                        <span className="bdi">{u.plan_code ?? "—"}</span>
                      </td>
                      <td className={td}>
                        {st ? <StatusPill label={st.label} tone={st.tone} /> : <span className="text-[var(--faint)]">ללא מנוי</span>}
                        {u.cancel_at_period_end ? <span className="ms-1 text-[var(--faint)]">החידוש בוטל</span> : null}
                        {u.sub_status === "trialing" && u.trial_end ? (
                          <span className="ms-1 text-[var(--faint)]">עד {fmtDate(u.trial_end)}</span>
                        ) : null}
                      </td>
                      <td className={td} style={{ fontVariantNumeric: "tabular-nums" }}>
                        {fmtN(u.sessions_total)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : loading ? (
            <p className="text-[0.75rem] text-[var(--faint)]">טוען…</p>
          ) : (
            <p className="text-[0.75rem] text-[var(--faint)]">
              {applied ? "לא נמצאו חשבונות תואמים." : "אין חשבונות עדיין."}
            </p>
          )}
          {cursor ? (
            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchPage(applied, cursor, false)}
              className="mt-3 rounded-md border border-[var(--line)] px-3 py-1.5 text-[0.8125rem] text-[var(--muted)] hover:border-[var(--line-strong)]"
            >
              {loading ? "טוען…" : "טעינת עוד"}
            </button>
          ) : null}
        </div>
      )}
    </SectionShell>
  );
}
