"use client";

import { Skeleton } from "@/components/ui/Skeleton";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ChevronLeft,
  ChevronRight,
  Crown,
  Expand,
  Link2,
  Settings,
  Sparkles,
  UserPlus,
} from "@/components/icons";
import { GCalMark, WhatsAppMark, ZoomMark } from "@/components/icons/brands";
import { fmtEventWhen, monthName, weekdayHeaders } from "@/components/capture/intlFormat";
import { MonthDialog } from "./MonthDialog";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";
import { usePlans } from "@/lib/usePlans";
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
  onOpen: (modal: "zoom" | "gcal" | "whatsapp" | "account" | "summary" | "join" | "pricing") => void;
}) {
  const t = useT();
  const { integrations, calendarEvents, hydrated, user } = useStore();
  const upcoming = useUpcomingEvents();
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
    modal: "zoom" | "gcal" | "whatsapp";
  }[] = [
    { kind: "zoom", label: t("cap.rail.zoom"), icon: <ZoomMark size={20} />, modal: "zoom" },
    { kind: "google_calendar", label: t("cap.rail.gcal"), icon: <GCalMark size={20} />, modal: "gcal" },
    { kind: "whatsapp", label: t("cap.rail.whatsapp"), icon: <WhatsAppMark size={20} />, modal: "whatsapp" },
  ];

  const eventDates = upcoming.events ? upcoming.events.map((e) => e.starts_at) : calendarEvents.map((e) => e.startsAt);

  return (
    <div className="space-y-6 p-3">
      <section data-tour="integrations">
        <RailHeading>{t("settings.tabs.integrations")}</RailHeading>
        <div className="space-y-1.5">
          {rows.map((r) => {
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
        {/* The plan badge is the point of the row: inviting needs a plan with
            more than one seat, so the whole card leads to the plan picker. */}
        <button
          type="button"
          onClick={() => onOpen("pricing")}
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
        {/* The month view only, as in the existing app: upcoming meetings are
            dots on their days, not a list. */}
        <MonthCalendar eventDates={eventDates} />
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

interface RailEvent {
  id: string;
  title: string | null;
  starts_at: string;
  platform: string | null;
  is_all_day: boolean;
  /** Effective intent: the event's own, with the per-meeting skip applied (server-side). */
  join_intent: boolean;
  join_cancelled_at: string | null;
  skip_reason: "quota" | "plan" | null;
  missed_at: string | null;
  dispatched_session_id: string | null;
  session_status: string | null;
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
                <span className="text-[0.6875rem] text-[var(--muted)]">{fmtEventWhen(e.starts_at, t.locale)}</span>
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

export function MonthCalendar({ eventDates = [] as string[] }) {
  const t = useT();
  const today = useMemo(() => new Date(), []);
  const [cursor, setCursor] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [monthOpen, setMonthOpen] = useState(false);
  const weekdays = useMemo(() => weekdayHeaders(t.locale), [t.locale]);

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const first = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const lead = first.getDay(); // 0 = Sunday

  const isToday = (d: number) => d === today.getDate() && month === today.getMonth() && year === today.getFullYear();

  const marked = new Set(
    eventDates
      .map((iso) => new Date(iso))
      .filter((d) => d.getMonth() === month && d.getFullYear() === year)
      .map((d) => d.getDate()),
  );

  const cells: (number | null)[] = [...Array<null>(lead).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
  while (cells.length % 7 !== 0) cells.push(null);

  const shift = (delta: number) => setCursor(new Date(year, month + delta, 1));
  // Back points to the inline-start, forward to the inline-end, in either direction.
  const Back = t.dir === "rtl" ? ChevronRight : ChevronLeft;
  const Forward = t.dir === "rtl" ? ChevronLeft : ChevronRight;

  const controls = (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        onClick={() => shift(-1)}
        aria-label={t("cap.rail.prevMonth")}
        className="grid size-6 place-items-center rounded-md text-[var(--faint)] hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
      >
        <Back size={14} />
      </button>
      <button
        type="button"
        onClick={() => shift(1)}
        aria-label={t("cap.rail.nextMonth")}
        className="grid size-6 place-items-center rounded-md text-[var(--faint)] hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
      >
        <Forward size={14} />
      </button>
      <button
        type="button"
        onClick={() => setMonthOpen(true)}
        aria-label={t("cap.rail.expand")}
        className="grid size-6 place-items-center rounded-md text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
      >
        <Expand size={15} />
      </button>
    </div>
  );

  return (
    <>
      {/* The heading and its controls sit outside the card, exactly like the
          other rail sections — RailHeading places the label at the inline-start
          and the controls at the inline-end. */}
      <RailHeading action={controls}>{t("cap.nav.meetings")}</RailHeading>

      <MonthDialog
        open={monthOpen}
        onClose={() => setMonthOpen(false)}
        cursor={cursor}
        onShift={shift}
        today={today}
        eventDates={eventDates}
      />

      <div className="surface-flat overflow-hidden px-3 pb-3 pt-1">
        <div className="py-2 text-center text-[0.8125rem] font-bold text-[var(--ink)]">
          {monthName(month, t.locale)} <bdi>{year}</bdi>
        </div>

        <div className="grid grid-cols-7 gap-y-1 text-center">
          {weekdays.map((d) => (
            <div key={d} className="pb-1 text-[0.6875rem] font-medium text-[var(--faint)]">
              {d}
            </div>
          ))}
          {cells.map((d, i) => (
            <div key={i} className="grid place-items-center">
              {d === null ? (
                <span className="size-7" />
              ) : (
                <span
                  className={`relative grid size-7 place-items-center rounded-lg text-[0.75rem] font-medium transition ${
                    isToday(d) ? "bg-[var(--color-brand-600)] font-bold text-white" : "text-[var(--ink-2)] hover:bg-[var(--sunken)]"
                  }`}
                >
                  <bdi>{d}</bdi>
                  {marked.has(d) && !isToday(d) ? (
                    <span className="absolute bottom-0.5 size-1 rounded-full bg-[var(--color-brand-500)]" />
                  ) : null}
                </span>
              )}
            </div>
          ))}
        </div>

        <div className="mt-2 flex items-center justify-center gap-1.5 border-t border-[var(--line)] pt-2 text-[0.6875rem] text-[var(--muted)]">
          <span className="size-1.5 rounded-full bg-[var(--color-brand-500)]" aria-hidden />
          {t("cap.rail.hasMeeting")}
          <span className="ms-3 inline-block size-3 rounded-[0.25rem] bg-[var(--color-brand-600)]" aria-hidden />
          {t("cap.rail.today")}
        </div>
      </div>
    </>
  );
}
