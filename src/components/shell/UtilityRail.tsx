"use client";

import { showIntegration } from "@/lib/integration-visibility";
import { LoadingRegion, Skeleton } from "@/components/ui/Skeleton";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronLeft,
  ChevronRight,
  Crown,
  Expand,
  Link2,
  Settings,
  Sparkles,
  Sync,
  UserPlus,
} from "@/components/icons";
import { GCalMark, OutlookMark, WhatsAppMark, ZoomMark } from "@/components/icons/brands";
import { fmtEventWhen, monthName, weekdayHeaders } from "@/components/capture/intlFormat";
import { MonthDialog } from "./MonthDialog";
import { DayPanel, MeetingDialog, type DayEvent } from "./CalendarDayPanel";
import { dayDate, dayKey, dayKeyOf, monthCells, monthOf, monthRange } from "@/lib/calendar";
import { formatDayHeading } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";
import { usePlans } from "@/lib/usePlans";
import { useViewerZone } from "@/lib/useViewerZone";
import type { IntegrationKind } from "@/lib/types";

function RailHeading({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between px-1">
      <h2 className="text-[0.75rem] font-medium text-[var(--muted)]">{children}</h2>
      {action}
    </div>
  );
}

export function UtilityRail({
  onOpen,
}: {
  onOpen: (modal: "zoom" | "gcal" | "microsoft" | "whatsapp" | "account" | "summary" | "join" | "pricing" | "invite") => void;
}) {
  const t = useT();
  const { integrations, hydrated, user } = useStore();
  // C6: the cheapest plan that lets a workspace invite anyone, from the live
  // plan table — not a hard-coded name. Invitations are limited by seats (the
  // invite endpoint refuses only when every seat is taken), not by the
  // "workspace" feature, so that is the plan that actually unlocks them: more
  // than one seat. No badge when the current plan already has that.
  const { plans, byCode } = usePlans();
  const canInvite = (byCode(user.plan)?.seats_included ?? 1) > 1;
  const invitePlan = plans?.find((p) => p.seats_included > 1) ?? null;

  const rows: {
    kind: IntegrationKind;
    label: string;
    icon: React.ReactNode;
    modal: "zoom" | "gcal" | "microsoft" | "whatsapp";
  }[] = [
    { kind: "zoom", label: t("cap.rail.zoom"), icon: <ZoomMark size={20} />, modal: "zoom" },
    { kind: "google_calendar", label: t("cap.rail.gcal"), icon: <GCalMark size={20} />, modal: "gcal" },
    { kind: "microsoft", label: t("cap.rail.outlook"), icon: <OutlookMark size={20} />, modal: "microsoft" },
    { kind: "whatsapp", label: t("cap.rail.whatsapp"), icon: <WhatsAppMark size={20} />, modal: "whatsapp" },
  ];

  return (
    <div className="space-y-6 p-3">
      <section data-tour="integrations">
        <RailHeading>{t("settings.tabs.integrations")}</RailHeading>
        <div className="space-y-1.5">
          {rows.filter((r) => showIntegration(r.kind, integrations[r.kind].connected)).map((r) => {
            const connected = integrations[r.kind].connected;
            return (
              // The action is plain text, not a padded button: its own padding
              // was setting the row height and made every row 6px too tall.
              <div key={r.kind} className="surface-flat flex items-center gap-2.5 rounded-xl px-3 py-2.5">
                {r.icon}
                <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-[var(--ink)]">{r.label}</span>
                {/* As in the existing app: "connect" in the brand blue, and a
                    connected service as a green dot with "connected" — a status,
                    not a control (connections are managed in Settings →
                    Integrations). Before /me resolves, "connect" would claim a
                    disconnect that may not be true, so neither shows. */}
                {hydrated ? (
                  connected ? (
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.75rem] font-medium text-[var(--color-ok)]">
                      <span aria-hidden className="size-1.5 rounded-full bg-[var(--color-ok)]" />
                      {t("cap.common.connected")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onOpen(r.modal)}
                      className="shrink-0 text-[0.75rem] font-medium text-[var(--accent-brand)] transition hover:underline"
                    >
                      {t("cap.common.connect")}
                    </button>
                  )
                ) : (
                  <Skeleton w={34} h={10} />
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <RailHeading>{t("settings.tabs.team")}</RailHeading>
        {/* On a plan with seats to share the card invites, in a dialog; on one
            without, the plan badge is the point of the row and the card leads
            to the plan picker. */}
        <button
          type="button"
          onClick={() => onOpen(canInvite ? "invite" : "pricing")}
          className="surface-flat flex w-full items-center gap-2.5 px-3 py-3 text-start transition hover:border-[var(--color-brand-200)]"
        >
          <UserPlus size={17} className="text-[var(--faint)]" />
          <span className="min-w-0 flex-1">
            <span className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("cap.rail.invite")}</span>
            <span className="block text-[0.6875rem] text-[var(--muted)]">{t("cap.rail.inviteHint")}</span>
          </span>
          {!canInvite && invitePlan ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[0.6875rem] font-medium text-[var(--color-amber-cta)]">
              {/* Icon first: at the inline start, the right side under RTL. */}
              <Crown size={12} variant="Bold" />
              <bdi>{invitePlan.display_name}</bdi>
            </span>
          ) : null}
        </button>
      </section>

      <section>
        <RailHeading>{t("cap.rail.quick")}</RailHeading>
        <div className="space-y-1">
          <RailAction icon={<Settings size={15} variant="Bold" />} label={t("cap.rail.account")} onClick={() => onOpen("account")} />
          <RailAction icon={<Sparkles size={15} variant="Bold" />} label={t("cap.rail.summary")} onClick={() => onOpen("summary")} />
          <RailAction icon={<Link2 size={15} />} label={t("cap.rail.join")} onClick={() => onOpen("join")} />
        </div>
      </section>

      <section data-tour="calendar">
        {/* The month view only, as in the existing app: meetings are dots on
            their days, and a day opens its own panel. */}
        <MonthCalendar />
      </section>
    </div>
  );
}

function RailAction({ icon, label, onClick }: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start transition hover:bg-[var(--sunken)]"
    >
      <span className="text-[var(--faint)]">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-[var(--ink-2)]">{label}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Upcoming meetings and the bot's plan for each. FR-CAP-003, FR-CAP-004, FR-CAP-012
// ---------------------------------------------------------------------------

interface RailEvent extends DayEvent {
  is_all_day: boolean;
  /** Effective intent: the event's own, with the per-meeting skip applied (server-side). */
  join_intent: boolean;
  join_cancelled_at: string | null;
  skip_reason: "quota" | "plan" | null;
  missed_at: string | null;
  dispatched_session_id: string | null;
  session_status: string | null;
  /** Still capturing, but the bot has left and the recording is being saved. */
  session_saving?: boolean;
}

type Upcoming = ReturnType<typeof useUpcomingEvents>;

/**
 * The widget reads the server's effective intent (join intent *and* no skip),
 * so a meeting skipped here stays skipped after a reload — the widget used to
 * read the raw intent and show "the bot will join" again. It refreshes every
 * minute and after every change, so a dispatched bot's progress shows too.
 */
function useUpcomingEvents() {
  const [events, setEvents] = useState<RailEvent[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const from = new Date(Date.now() - 2 * 3600_000).toISOString();
      const res = await api<{ data: RailEvent[] }>(`/calendar/events?from=${encodeURIComponent(from)}`);
      setEvents(res.data);
      setFailed(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  return { events, failed, reload: load, setEvents };
}

const LIVE = new Set(["scheduled", "dispatching", "joining", "waiting_room"]);

/** The chip for an event: a cap.rail.chip.* key, its tone, and what pressing it does. */
function describe(e: RailEvent): { label: TKey; tone: string; action: "toggle" | "cancel" | "open" | null } {
  const tones = {
    brand: "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]",
    neutral: "bg-[var(--sunken)] text-[var(--muted)]",
    warn: "bg-[var(--color-warn-soft)] text-[var(--ink)]",
    danger: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
    ok: "bg-[var(--color-ok-soft)] text-[var(--color-ok)]",
  };
  switch (e.session_status) {
    case "scheduled":
    case "dispatching":
      return { label: "cap.rail.chip.onTheWay", tone: tones.brand, action: "cancel" };
    case "joining":
      return { label: "cap.rail.chip.joining", tone: tones.brand, action: "cancel" };
    case "waiting_room":
      return { label: "cap.rail.chip.waiting", tone: tones.warn, action: "cancel" };
    case "capturing":
      if (e.session_saving) return { label: "cap.rail.chip.processing", tone: tones.brand, action: "open" };
      return { label: "cap.rail.chip.recording", tone: tones.danger, action: "open" };
    case "captured":
    case "transcribing":
    case "transcribed":
    case "summarising":
      return { label: "cap.rail.chip.processing", tone: tones.brand, action: "open" };
    case "ready":
      return { label: "cap.rail.chip.ready", tone: tones.ok, action: "open" };
    case "failed":
      return { label: "cap.rail.chip.failed", tone: tones.danger, action: "open" };
    default:
      break;
  }
  if (e.missed_at) return { label: "cap.rail.chip.missed", tone: tones.danger, action: null };
  if (e.skip_reason === "plan") return { label: "cap.rail.chip.notInPlan", tone: tones.neutral, action: null };
  if (e.skip_reason === "quota") return { label: "cap.rail.chip.quota", tone: tones.warn, action: null };
  if (e.is_all_day) return { label: "cap.rail.chip.allDay", tone: tones.neutral, action: null };
  if (!e.platform || e.platform === "other") return { label: "cap.rail.chip.noLink", tone: tones.neutral, action: null };
  return e.join_intent
    ? { label: "cap.rail.chip.willJoin", tone: tones.brand, action: "toggle" }
    : { label: "cap.rail.chip.noBot", tone: tones.neutral, action: "toggle" };
}

function UpcomingMeetings({ upcoming, connected }: { upcoming: Upcoming; connected: boolean }) {
  const t = useT();
  // Display only: the times are read on the viewer's clock, while the bot is
  // still dispatched on the server's Jerusalem schedule (§18.3).
  const zone = useViewerZone();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();
  const list = (upcoming.events ?? [])
    .filter((e) => new Date(e.starts_at).getTime() >= now - 5 * 60_000 || (e.session_status && LIVE.has(e.session_status)))
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at))
    .slice(0, 5);

  // With no calendar connected there is nothing to list, and the month view
  // ends the rail, as on the reference screen. The dashboard banner is the ask.
  if (!connected && list.length === 0) return null;

  async function change(e: RailEvent, join: boolean) {
    setPending(e.id);
    setError(null);
    // Optimistic: the chip changes at once; the reload confirms it.
    upcoming.setEvents((events) =>
      events ? events.map((x) => (x.id === e.id ? { ...x, join_intent: join, session_status: join ? x.session_status : x.session_status && LIVE.has(x.session_status) ? "cancelled" : x.session_status } : x)) : events,
    );
    try {
      await api(`/calendar/events/${e.id}/${join ? "join" : "skip"}`, { method: "POST", json: {} });
    } catch {
      setError(t("cap.common.changeFailed"));
    } finally {
      await upcoming.reload();
      setPending(null);
    }
  }

  if (upcoming.events === null) {
    return upcoming.failed ? (
      <p className="mt-3 text-[0.75rem] text-[var(--muted)]" role="status">
        {t("cap.rail.loadFailed")}
      </p>
    ) : (
      <div className="mt-3 space-y-1.5" aria-busy="true" aria-label={t("cap.rail.loadingAria")}>
        <Skeleton w={200} h={34} />
        <Skeleton w={200} h={34} />
      </div>
    );
  }

  if (list.length === 0) {
    return <p className="mt-3 px-1 text-[0.75rem] text-[var(--muted)]">{t("cap.rail.empty")}</p>;
  }

  return (
    <>
      {error ? (
        <p role="alert" className="mt-3 px-1 text-[0.75rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
      <ul className="mt-3 space-y-1.5" aria-label={t("cap.rail.listAria")}>
        {list.map((e) => {
          const state = describe(e);
          const title = e.title || t("cap.rail.untitled");
          return (
            <li key={e.id} className="rounded-lg border border-[var(--line)] px-2.5 py-2">
              <div className="truncate text-[0.75rem] font-semibold text-[var(--ink)]" dir="auto">
                {title}
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <span className="text-[0.6875rem] text-[var(--muted)]">{fmtEventWhen(e.starts_at, t.locale, zone)}</span>
                {state.action === "toggle" ? (
                  <button
                    type="button"
                    disabled={pending === e.id}
                    onClick={() => void change(e, !e.join_intent)}
                    aria-pressed={e.join_intent}
                    aria-label={e.join_intent ? t("cap.rail.toggleOn", { title }) : t("cap.rail.toggleOff", { title })}
                    className={`ms-auto rounded-full px-2 py-0.5 text-[0.6875rem] font-medium transition disabled:opacity-60 ${state.tone}`}
                  >
                    {t(state.label)}
                  </button>
                ) : (
                  <span className={`ms-auto rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${state.tone}`}>
                    {t(state.label)}
                  </span>
                )}
              </div>
              {state.action === "cancel" ? (
                <button
                  type="button"
                  disabled={pending === e.id}
                  onClick={() => void change(e, false)}
                  className="mt-1 text-[0.6875rem] font-medium text-[var(--color-danger)] hover:underline disabled:opacity-60"
                >
                  {pending === e.id ? t("cap.rail.cancelling") : t("cap.rail.cancelBot")}
                </button>
              ) : state.action === "open" && e.dispatched_session_id ? (
                <Link
                  href={`/meetings/${e.dispatched_session_id}`}
                  className="mt-1 inline-block text-[0.6875rem] font-medium text-[var(--accent-brand)] hover:underline"
                >
                  {t("cap.rail.open")}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}

// ---------------------------------------------------------------------------
// The month view, its day panel, and "sync now". FR-CAP-001, FR-INT-002
// ---------------------------------------------------------------------------

/** A day either side of the window asked for — see the range below. */
const EDGE_MS = 86_400_000;

/**
 * Every meeting of one Jerusalem month — past and upcoming, synced and added
 * in Wiss — read every minute and after every change. A reply for a month the
 * view has since left is dropped.
 *
 * The window is the server's own (monthRange, Jerusalem), never rebuilt in the
 * viewer's zone, with one day of margin at each end: the grid draws the
 * viewer's days, and a zone west or east of Jerusalem can move a meeting near
 * a month's edge onto the day before or after. Without that margin such a
 * meeting would be in neither month's window — a meeting on no day at all —
 * and the day panel reads the very same grouping as the dots, so whatever the
 * grid shows a dot for, its panel lists.
 */
function useMonthEvents(year: number, month: number) {
  const key = `${year}-${month}`;
  const [state, setState] = useState<{ key: string; events: RailEvent[] | null; failed?: boolean }>({
    key: "",
    events: null,
  });
  const current = useRef(key);
  current.current = key;

  const load = useCallback(async () => {
    const range = monthRange(year, month);
    const from = new Date(Date.parse(range.from) - EDGE_MS).toISOString();
    const to = new Date(Date.parse(range.to) + EDGE_MS).toISOString();
    try {
      const res = await api<{ data: RailEvent[] }>(
        `/calendar/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      );
      if (current.current === key) setState({ key, events: res.data });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      // The dots stay as they were; the next minute tries again. A month never
      // read shows its days without dots, not a skeleton that never ends.
      if (current.current === key) setState((s) => (s.key === key && s.events ? s : { key, events: null, failed: true }));
    }
  }, [year, month, key]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const mine = state.key === key;
  return { events: mine ? state.events : null, loading: !mine || (state.events === null && !state.failed), reload: load };
}

/**
 * "Sync now". POST /calendar/sync enqueues the sync job for the caller's own
 * calendars, and the worker runs it on its next tick — within a minute
 * (vercel.json). The icon turns until every calendar's last_sync_at passes the
 * request, or for ninety seconds at most, and the month is read again either way.
 */
function useCalendarSync(onDone: () => Promise<void>) {
  const [state, setState] = useState<"idle" | "running" | "done" | "failed">("idle");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async () => {
    setState("running");
    let finished = false;
    try {
      const res = await api<{ kinds: string[]; requested_at: string }>("/calendar/sync", { method: "POST", json: {} });
      const since = Date.parse(res.requested_at) - 1000;
      const deadline = Date.now() + 90_000;
      while (alive.current && Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 2500));
        const list = await api<{ data: { kind: string; status: string; last_sync_at: string | null }[] }>(
          "/integrations",
        ).catch(() => null);
        if (!list) continue;
        const synced = list.data
          .filter((r) => res.kinds.includes(r.kind) && r.status === "active")
          .every((r) => r.last_sync_at !== null && Date.parse(r.last_sync_at) >= since);
        if (synced) {
          finished = true;
          break;
        }
      }
    } catch {
      // Refused (rate limit, nothing connected) or offline: said below.
    }
    if (!alive.current) return;
    await onDone();
    setState(finished ? "done" : "failed");
  }, [onDone]);

  return { state, run };
}

/** A month still loading is announced once, and its placeholders fade in late (components/ui/Skeleton). */
function DaysRegion({ loading, children }: { loading: boolean; children: React.ReactNode }) {
  return loading ? <LoadingRegion labelKey="plat.skeletons.meetings">{children}</LoadingRegion> : <>{children}</>;
}

/**
 * The rail's month: a dot on each day with a meeting — on today's blue square
 * too, in white — and a press on a day opens that day's panel. The heading
 * counts the month's meetings, and with Google Calendar or Zoom connected it
 * syncs them now.
 *
 * The days drawn are the viewer's own, once this is their machine: the window
 * the server is asked for stays Jerusalem's (useMonthEvents), and the dots, the
 * day panel and the editor all read one grouping, so a meeting is never on a
 * day whose panel cannot show it.
 */
export function MonthCalendar() {
  const t = useT();
  const { integrations } = useStore();
  const [today] = useState(() => new Date());
  const zone = useViewerZone();
  const todayKey = useMemo(() => dayKey(today, zone), [today, zone]);
  const [cursor, setCursor] = useState(() => monthOf(today));
  // The month that holds the viewer's today, once their zone is known — which
  // is on mount, before anyone can have paged away from it.
  useEffect(() => {
    const m = monthOf(today, zone);
    setCursor((c) => (c.year === m.year && c.month === m.month ? c : m));
  }, [today, zone]);
  const { year, month } = cursor;
  const { events, loading, reload } = useMonthEvents(year, month);
  const sync = useCalendarSync(reload);
  const [monthOpen, setMonthOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ day: string; event: DayEvent | null } | null>(null);
  const dayButtons = useRef(new Map<string, HTMLButtonElement>());
  const weekdays = useMemo(() => weekdayHeaders(t.locale), [t.locale]);
  const cells = useMemo(() => monthCells(year, month), [year, month]);
  const canSync =
    integrations.google_calendar.connected || integrations.microsoft.connected || integrations.zoom.connected;

  // The month's meetings by the viewer's day. The window reaches a day past
  // each end of the month, so those days are dropped here — the grid has no
  // cell for them, and the next month over draws them.
  const byDay = useMemo(() => {
    const prefix = dayKeyOf(year, month, 1).slice(0, 8);
    const map = new Map<string, RailEvent[]>();
    for (const e of events ?? []) {
      const key = dayKey(e.starts_at, zone);
      if (key.startsWith(prefix)) map.set(key, [...(map.get(key) ?? []), e]);
    }
    return map;
  }, [events, year, month, zone]);
  const monthCount = useMemo(() => [...byDay.values()].reduce((n, list) => n + list.length, 0), [byDay]);
  const eventDates = useMemo(() => (events ?? []).map((e) => e.starts_at), [events]);

  const shift = (delta: number) => {
    setSelected(null);
    setCursor((c) => {
      const m = c.month + delta;
      return { year: c.year + Math.floor(m / 12), month: ((m % 12) + 12) % 12 };
    });
  };

  const closeDay = (restore: boolean) => {
    const key = selected;
    setSelected(null);
    if (restore && key) dayButtons.current.get(key)?.focus();
  };

  // Back points to the inline-start, forward to the inline-end, in either direction.
  const Back = t.dir === "rtl" ? ChevronRight : ChevronLeft;
  const Forward = t.dir === "rtl" ? ChevronLeft : ChevronRight;
  const control =
    "grid size-6 place-items-center rounded-md text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]";

  const controls = (
    <div className="flex items-center gap-0.5">
      {canSync ? (
        <button
          type="button"
          onClick={() => void sync.run()}
          disabled={sync.state === "running"}
          aria-label={t("cap.rail.sync")}
          aria-busy={sync.state === "running"}
          className={`${control} disabled:cursor-wait`}
        >
          <Sync size={14} className={sync.state === "running" ? "animate-spin motion-reduce:animate-none" : ""} />
        </button>
      ) : null}
      <button type="button" onClick={() => shift(-1)} aria-label={t("cap.rail.prevMonth")} className={control}>
        <Back size={14} />
      </button>
      <button type="button" onClick={() => shift(1)} aria-label={t("cap.rail.nextMonth")} className={control}>
        <Forward size={14} />
      </button>
      <button type="button" onClick={() => setMonthOpen(true)} aria-label={t("cap.rail.expand")} className={control}>
        <Expand size={15} />
      </button>
    </div>
  );

  return (
    <>
      {/* The heading and its controls sit outside the card, exactly like the
          other rail sections — RailHeading places the label at the inline-start
          and the controls at the inline-end. */}
      <RailHeading action={controls}>
        <span className="inline-flex items-center gap-1.5">
          {t("cap.nav.meetings")}
          {events ? (
            <span className="rounded-full bg-[var(--tint-brand)] px-1.5 text-[0.6875rem] font-bold leading-[1.125rem] text-[var(--accent-brand-strong)]">
              <bdi aria-hidden>{monthCount}</bdi>
              <span className="sr-only">{t("cap.rail.monthBadge", { n: monthCount })}</span>
            </span>
          ) : loading ? (
            <Skeleton w={20} h={18} circle />
          ) : null}
        </span>
      </RailHeading>
      <p className="sr-only" role="status" aria-live="polite">
        {sync.state === "running" ? t("cap.rail.syncing") : sync.state === "done" ? t("cap.rail.synced") : ""}
      </p>
      {sync.state === "failed" ? (
        <p className="mb-2 px-1 text-[0.6875rem] text-[var(--muted)]">{t("cap.rail.syncFailed")}</p>
      ) : null}

      <MonthDialog
        open={monthOpen}
        onClose={() => setMonthOpen(false)}
        cursor={new Date(year, month, 1)}
        onShift={shift}
        today={today}
        eventDates={eventDates}
      />

      <div className="relative">
        <div className="surface-flat overflow-hidden px-3 pb-3 pt-1">
          <div className="py-2 text-center text-[0.8125rem] font-bold text-[var(--ink)]">
            {monthName(month, t.locale)} <bdi>{year}</bdi>
          </div>

          <DaysRegion loading={loading}>
          <div className="grid grid-cols-7 gap-y-1 text-center">
            {weekdays.map((d) => (
              <div key={d} className="pb-1 text-[0.6875rem] font-medium text-[var(--faint)]">
                {d}
              </div>
            ))}
            {cells.map((d, i) => {
              if (d === null) {
                return (
                  <div key={`pad-${i}`} className="grid place-items-center">
                    <span className="size-7" />
                  </div>
                );
              }
              const key = dayKeyOf(year, month, d);
              // Until the month's meetings are in, each day is a placeholder of
              // the same size, so the dots never pop in on a bare grid.
              if (loading) {
                return (
                  <div key={key} className="grid place-items-center">
                    <Skeleton w={24} h={24} r={8} />
                  </div>
                );
              }
              const count = byDay.get(key)?.length ?? 0;
              const isToday = key === todayKey;
              const open = selected === key;
              // The key is already the viewer's day: named in UTC from its own
              // noon, so no zone can move the date the label reads.
              const date = formatDayHeading(dayDate(key), t.locale, "UTC");
              return (
                <div key={key} className="grid place-items-center">
                  <button
                    type="button"
                    data-calendar-day
                    ref={(el) => {
                      if (el) dayButtons.current.set(key, el);
                      else dayButtons.current.delete(key);
                    }}
                    onClick={() => setSelected(open ? null : key)}
                    aria-label={count ? t("cap.rail.dayMeetings", { date, n: count }) : date}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    aria-current={isToday ? "date" : undefined}
                    className={`relative grid size-7 place-items-center rounded-lg text-[0.75rem] font-medium transition ${
                      isToday
                        ? "bg-[var(--color-brand-600)] font-bold text-white"
                        : open
                          ? "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                          : "text-[var(--ink-2)] hover:bg-[var(--sunken)]"
                    }`}
                  >
                    <bdi>{d}</bdi>
                    {/* Today's square shows its meeting too: the dot in white. */}
                    {count > 0 ? (
                      <span
                        aria-hidden
                        className={`absolute bottom-0.5 size-1 rounded-full ${isToday ? "bg-white" : "bg-[var(--color-brand-500)]"}`}
                      />
                    ) : null}
                  </button>
                </div>
              );
            })}
          </div>
          </DaysRegion>

          <div className="mt-2 flex items-center justify-center gap-1.5 border-t border-[var(--line)] pt-2 text-[0.6875rem] text-[var(--muted)]">
            <span className="size-1.5 rounded-full bg-[var(--color-brand-500)]" aria-hidden />
            {t("cap.rail.hasMeeting")}
            <span className="ms-3 inline-block size-3 rounded-[0.25rem] bg-[var(--color-brand-600)]" aria-hidden />
            {t("cap.rail.today")}
          </div>
        </div>

        {selected ? (
          <DayPanel
            key={selected}
            day={selected}
            events={byDay.get(selected) ?? []}
            loading={loading}
            suspended={editing !== null}
            onClose={closeDay}
            onAdd={() => setEditing({ day: selected, event: null })}
            onEdit={(event) => setEditing({ day: selected, event })}
            onChanged={() => void reload()}
          />
        ) : null}
      </div>

      {editing ? (
        <MeetingDialog
          day={editing.day}
          event={editing.event}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      ) : null}
    </>
  );
}
