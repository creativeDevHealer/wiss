"use client";

import { zoomAccountConnectionEnabled } from "@/lib/integration-visibility";

import { DashboardSkeleton, RecentMeetingsSkeleton } from "@/components/skeletons";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Close,
  Crown,
  Mic,
  RotateCw,
  Send,
  TriangleAlert,
} from "@/components/icons";
import { PaywallModal } from "@/components/modals";
import { ConnectCalendarModal, ConnectMicrosoftModal, ConnectZoomModal } from "@/components/modals/connect";
import { ButtonLink } from "@/components/ui/Button";
import { IconBadge } from "@/components/ui/primitives";
import { GCalMark, OutlookMark, ZoomMark } from "@/components/icons/brands";
import { MeetingRow } from "@/components/meetings/MeetingRow";
import { CalendarMeetingRow } from "@/components/meetings/CalendarMeetingRow";
import {
  groupRecent,
  mergeRecent,
  pastCalendarMeetings,
  pastMeetingsRange,
  type CalendarEventRow,
  type PastCalendarMeeting,
} from "@/components/meetings/recentMeetings";
import { brand } from "@/lib/brand";
import { formatDayHeading, formatNumber } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, useStore } from "@/lib/store";
import { normalisePlanCode, usePlans } from "@/lib/usePlans";
import { useViewerZone } from "@/lib/useViewerZone";
import { AskAnswer } from "@/components/ask/AskAnswer";
import { Spinner } from "@/components/ui/Spinner";
import { askErrorKey, askMeetings, type AskResult } from "@/lib/ask";
import { useDictation } from "@/lib/useDictation";
import { InvitationsBanner } from "@/components/team/InvitationsBanner";
import { PlanChoicePrompt } from "@/components/onboarding/PlanChoicePrompt";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";

/**
 * FR-AUTH-002: nothing is processed for an unverified address
 * (requireVerifiedEmail), so the dashboard — where every capture starts — says
 * so before the user tries, with the way to fix it.
 */
function UnverifiedEmailNotice() {
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api<{ user: { email: string; email_verified?: boolean } }>("/me")
      .then((me) => !cancelled && setEmail(me.user.email_verified === false ? me.user.email : null))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  if (!email) return null;
  return (
    <div className="px-5 pt-5">
      <VerifyEmailBanner email={email} onVerified={() => setEmail(null)} />
    </div>
  );
}

/** Starter questions; each is sent as it reads, in the interface language. */
/** Starter questions (FR-ASK-004). Three show at a time; ↻ turns to the next three. */
const SUGGESTIONS: TKey[] = [
  "mtg.dashboard.suggestion1",
  "mtg.dashboard.suggestion2",
  "mtg.dashboard.suggestion3",
  "mtg.dashboard.suggestion4",
  "mtg.dashboard.suggestion5",
  "mtg.dashboard.suggestion6",
  "mtg.dashboard.suggestion7",
  "mtg.dashboard.suggestion8",
  "mtg.dashboard.suggestion9",
];
const SUGGESTIONS_SHOWN = 3;

/** The calendar prompts name the product by its short name ("Wiss"), as the reference screen does. */
const SHORT_BRAND = brand.name.replace(/\s+AI$/i, "");

/** How many meetings the "Recent meetings" card lists. */
const RECENT_ROWS = 4;

/** Past the calendar, not yet settled: the list re-reads while any meeting is here. */
const IN_PROGRESS = ["dispatching", "joining", "waiting_room", "capturing", "captured", "transcribing", "transcribed", "summarising"];

// The shell is in layout.tsx, so it persists across loading and navigation.
export default function DashboardPage() {
  return <DashboardBody />;
}

/**
 * The calendar ask shows until a calendar and Zoom are connected and
 * cannot be dismissed (the owner's decision, as in the existing app), so
 * nothing is stored for it. `wiss.dismissed.calendar_connect` stays in
 * lib/consent.ts only so a withdrawal still clears what earlier versions wrote.
 */

interface Quota {
  entitled_seconds: number;
  consumed_seconds: number;
  remaining_seconds: number;
}

function DashboardBody() {
  const t = useT();
  const { user, sessions, integrations, ready, refreshSessions } = useStore();
  const { byCode } = usePlans();
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<AskResult | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [connectModal, setConnectModal] = useState<"gcal" | "microsoft" | "zoom" | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  // FR-ASK-005: the question box can narrow by date and participant before
  // retrieval. The controls are hidden on this screen (the existing app has
  // none), so these stay empty and a question covers every meeting.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [participant, setParticipant] = useState("");

  // FR-ASK-004: speak the question, in the interface language. Interim words
  // fill the box as they are heard; the final result submits it.
  const dictation = useDictation((text, final) => {
    setQuestion(text);
    if (final) void ask(text);
  });

  useEffect(() => {
    let cancelled = false;
    api<Quota>("/billing/quota")
      .then((q) => !cancelled && setQuota(q))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // The store's sessions were read when the app loaded, so a meeting that was
  // still recording then was missing here for good (the list shows only
  // meetings already held). Read them again on arriving, and every 20 s while
  // one is still in progress, so it appears — and its status settles — alone.
  const inProgress = sessions.some((s) => IN_PROGRESS.includes(s.status));
  useEffect(() => {
    if (ready) void refreshSessions();
  }, [ready, refreshSessions]);
  useEffect(() => {
    if (!ready || !inProgress) return;
    const timer = window.setInterval(() => void refreshSessions(), 20_000);
    return () => window.clearInterval(timer);
  }, [ready, inProgress, refreshSessions]);

  // Past calendar meetings the bot never joined — null until the first answer.
  // Read again whenever the sessions are, so both halves of the list stay in
  // step. A failed read, or no calendar at all, leaves just the sessions.
  const [pastMeetings, setPastMeetings] = useState<PastCalendarMeeting[] | null>(null);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const now = new Date();
    const { from, to } = pastMeetingsRange(now);
    api<{ data: CalendarEventRow[] }>(`/calendar/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
      .then((res) => !cancelled && setPastMeetings(pastCalendarMeetings(res.data, now)))
      .catch(() => !cancelled && setPastMeetings((prev) => prev ?? []));
    return () => {
      cancelled = true;
    };
  }, [ready, sessions]);

  const today = useMemo(() => new Date(), []);
  // The heading and the recency headings below follow the viewer's own clock
  // once this is their machine; Jerusalem on the server, so the first client
  // render is the markup the server sent (lib/useViewerZone.ts).
  const zone = useViewerZone();
  const dateLabel = formatDayHeading(today, t.locale, zone);
  // "Forward" points to the inline-end in either direction.
  const Forward = t.dir === "rtl" ? ChevronLeft : ChevronRight;

  const gcalConnected = integrations.google_calendar.connected;
  const microsoftConnected = integrations.microsoft.connected;
  const zoomConnected = integrations.zoom.connected;
  const calendarConnected = gcalConnected || microsoftConnected;
  // The calendar ask shows in two places: the banner, until Google Calendar,
  // Microsoft and Zoom are all connected (each button goes once its own
  // service is), and the strip atop the question box, until any calendar is. It cannot be dismissed (the
  // owner's decision). Held until /me has loaded, so a connected user never
  // sees it flash.
  const calendarAsk = ready && !(gcalConnected && microsoftConnected && (!zoomAccountConnectionEnabled || zoomConnected));
  // The sidebar's plan pod rule: every plan but the top one has an upgrade.
  const planCode = normalisePlanCode(user.plan);
  const upgradeable = planCode !== "business";
  const showBanner = ready && (calendarAsk || upgradeable);
  const exhausted = !!quota && quota.entitled_seconds > 0 && quota.remaining_seconds <= 0;
  const low = !!quota && !exhausted && quota.entitled_seconds > 0 && quota.remaining_seconds < quota.entitled_seconds * 0.2;
  // Which three starter questions show; ↻ turns to the next three.
  const [suggestionPage, setSuggestionPage] = useState(0);
  const pageCount = Math.ceil(SUGGESTIONS.length / SUGGESTIONS_SHOWN);
  const shownSuggestions = SUGGESTIONS.slice(
    (suggestionPage % pageCount) * SUGGESTIONS_SHOWN,
    (suggestionPage % pageCount) * SUGGESTIONS_SHOWN + SUGGESTIONS_SHOWN,
  );
  // "Recent meetings" are meetings you already had — finished or failed — never
  // ones not yet held or still running, and never cancelled ones.
  const recent = sessions.filter(
    (s) => !["scheduled", "dispatching", "joining", "waiting_room", "capturing", "cancelled", "deleted"].includes(s.status),
  );
  // With them, the past calendar meetings the bot never joined, newest first.
  const rows = mergeRecent(recent, pastMeetings ?? [], RECENT_ROWS);

  async function ask(q: string) {
    const text = q.trim();
    if (!text || asking) return;
    setQuestion(text);
    setAsking(true);
    setAskError(null);
    try {
      // The server searches every meeting this user can read — within the
      // filters — answers only from what was said, and cites the lines
      // (FR-ASK-001/002/005).
      setResult(
        await askMeetings(text, {
          ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
          ...(to ? { to: new Date(`${to}T23:59:59.999`).toISOString() } : {}),
          ...(participant.trim() ? { participant: participant.trim() } : {}),
        }),
      );
    } catch (err) {
      setResult(null);
      setAskError(t(askErrorKey(err, "dashboard")));
    } finally {
      setAsking(false);
    }
  }

  // Until the first load completes, the empty state below would announce "no
  // meetings yet" to an account that has them. The skeleton tells the truth.
  if (!ready) return <DashboardSkeleton />;

  return (
    <div className="pb-16">
      <InvitationsBanner />
      <UnverifiedEmailNotice />
      {/* C10, FR-ONB-012/013: Free or the trial, with equal weight, once the
          first summary exists. It decides for itself whether to show. */}
      <PlanChoicePrompt />

      {/* FR-NOT-005 / FR-BIL-006: when the month's hours run out, say exactly
          what stopped, what still works, and how to get more. */}
      {exhausted ? (
        <div className="px-5 pt-5">
          <div role="alert" className="rounded-2xl border border-[color-mix(in_oklab,var(--color-danger)_30%,transparent)] bg-[var(--color-danger-soft)] px-5 py-4">
            <p className="flex items-center gap-2 text-[0.9375rem] font-bold text-[var(--color-danger)]">
              <TriangleAlert size={16} /> {t("mtg.dashboard.exhaustedTitle")}
            </p>
            <p className="mt-1.5 text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("mtg.dashboard.exhaustedBody")}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <ButtonLink href="/settings?tab=billing" size="sm">
                {t("mtg.dashboard.addHours")}
              </ButtonLink>
              <button
                type="button"
                onClick={() => setPaywallOpen(true)}
                className="inline-flex h-8 items-center rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-3 text-[0.75rem] text-[var(--ink)]"
              >
                {t("mtg.dashboard.upgrade")}
              </button>
            </div>
          </div>
        </div>
      ) : low ? (
        <div className="px-5 pt-5">
          <div role="status" className="flex flex-wrap items-center gap-3 rounded-2xl bg-[var(--color-warn-soft)] px-5 py-3 text-[0.8125rem] text-[var(--ink-2)]">
            <TriangleAlert size={15} className="text-[var(--color-warn)]" />
            <span>
              {t.rich("mtg.dashboard.low", {
                hours: <bdi>{formatNumber(Math.max(0, Math.round(quota!.remaining_seconds / 360) / 10), t.locale)}</bdi>,
              })}
            </span>
            <Link href="/settings?tab=billing" className="font-bold text-[var(--accent-brand-strong)] hover:underline">
              {t("mtg.dashboard.addHours")}
            </Link>
          </div>
        </div>
      ) : null}

      {/* Hero: the calendar ask on the start side until a calendar
          and Zoom are connected — each button leaves once its own service is —
          and the upgrade on the end side while there is one. */}
      {showBanner ? (
        <div className="px-5 pt-5">
          <div className="bg-clouds flex flex-wrap items-end justify-between gap-3 overflow-hidden rounded-2xl border border-[var(--line)] px-3.5 py-3">
            {calendarAsk ? (
              <div>
                <p className="text-[0.875rem] font-medium text-[var(--ink)]">
                  {t.rich("mtg.dashboard.calendarPrompt", { brand: <bdi>{SHORT_BRAND}</bdi> })}
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {/* Each button goes once its own service is connected: Google
                      connected still offers Teams, whose meetings it does not see. */}
                  {!gcalConnected ? (
                    <HeroConnect icon={<GCalMark size={17} />} label={t("mtg.dashboard.connectGcal")} onClick={() => setConnectModal("gcal")} />
                  ) : null}
                  {!microsoftConnected ? (
                    <HeroConnect icon={<OutlookMark size={17} />} label={t("mtg.dashboard.connectOutlook")} onClick={() => setConnectModal("microsoft")} />
                  ) : null}
                  {zoomAccountConnectionEnabled && !zoomConnected ? (
                    <HeroConnect icon={<ZoomMark size={17} />} label={t("mtg.dashboard.connectZoom")} onClick={() => setConnectModal("zoom")} />
                  ) : null}
                </div>
              </div>
            ) : null}
            {upgradeable ? (
              <button
                type="button"
                onClick={() => setPaywallOpen(true)}
                className="ms-auto inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--color-brand-600)] px-3.5 text-[0.875rem] font-medium text-white shadow-[var(--shadow-lift)] transition hover:bg-[var(--color-brand-700)]"
              >
                <Crown size={14} variant="Bold" />
                {planCode === "pro"
                  ? t("mtg.dashboard.upgrade")
                  : t.rich("mtg.dashboard.upgradeTo", { plan: <bdi>{byCode("pro")?.display_name ?? "Pro"}</bdi> })}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="mx-auto max-w-[42rem] px-5">
        <header className={`pb-6 text-start ${showBanner ? "pt-3" : "pt-8"}`}>
          <h1 className="text-[1.75rem] font-extrabold leading-9 tracking-tight text-[var(--ink)]">
            {t.rich("mtg.dashboard.greeting", { name: <bdi>{user.displayName}</bdi> })}
          </h1>
          <p className="mt-1 text-[0.9375rem] text-[var(--muted)]">{dateLabel}</p>
        </header>

        {/* Cross-meeting question box (FR-ASK-001) */}
        <section data-tour="ask" className="surface overflow-hidden">
          {/* The question box's own calendar row goes as soon as a calendar is
              connected (the banner above waits for Zoom too). */}
          {ready && !calendarConnected ? (
            <div className="flex items-center gap-2.5 border-b border-[var(--line)] bg-[var(--tint-brand)] px-4 py-2.5">
              <GCalMark size={17} />
              <p className="min-w-0 flex-1 truncate text-[0.8125rem] text-[var(--accent-brand-strong)]">
                {t.rich("mtg.dashboard.askCalendarPrompt", { brand: <bdi>{SHORT_BRAND}</bdi> })}
              </p>
              {/* As in the existing app: the connections live in Settings → Integrations. */}
              <Link
                href="/settings?tab=integrations"
                className="inline-flex shrink-0 items-center gap-0.5 text-[0.8125rem] font-bold text-[var(--accent-brand-strong)] hover:underline"
              >
                {t("mtg.dashboard.connect")}
                <Forward size={14} />
              </Link>
            </div>
          ) : null}

          <form
            className="flex items-center gap-2 px-4 py-3"
            onSubmit={(e) => {
              e.preventDefault();
              void ask(question);
            }}
          >
            <button
              type="button"
              onClick={() => (dictation.listening ? dictation.stop() : dictation.start())}
              disabled={!dictation.supported}
              aria-pressed={dictation.listening}
              aria-label={dictation.listening ? t("mtg.dashboard.stopDictation") : t("mtg.dashboard.dictate")}
              title={dictation.supported ? undefined : t("mtg.dashboard.noDictation")}
              className={`grid size-8 shrink-0 place-items-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                dictation.listening
                  ? "animate-pulse bg-[var(--color-danger-solid)] text-white"
                  : "bg-[var(--tint-brand)] text-[var(--accent-brand)] hover:bg-[var(--tint-brand-strong)]"
              }`}
            >
              <Mic size={15} />
            </button>
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={t("mtg.dashboard.askPlaceholder")}
              aria-label={t("mtg.dashboard.askLabel")}
              className="min-w-0 flex-1 bg-transparent text-[0.9375rem] text-[var(--ink)] outline-none placeholder:text-[var(--faint)]"
            />
            <button
              type="submit"
              aria-label={t("mtg.common.send")}
              className="grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--tint-brand)] text-[var(--accent-brand)] transition hover:bg-[var(--tint-brand-strong)]"
            >
              <Send size={15} className="rtl:-scale-x-100" />
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-2 px-4 pb-3.5">
            {/* ↻ brings the next three starter questions, and clears the last answer. */}
            <button
              type="button"
              onClick={() => {
                setSuggestionPage((p) => p + 1);
                setResult(null);
                setAskError(null);
              }}
              aria-label={t("mtg.dashboard.moreSuggestions")}
              title={t("mtg.dashboard.moreSuggestions")}
              className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
            >
              {/* One full turn per press (the reduced-motion override stills it). */}
              <span
                className="grid transition-transform duration-500 ease-out"
                style={{ transform: `rotate(${suggestionPage * 360}deg)` }}
              >
                <RotateCw size={14} />
              </span>
            </button>
            {shownSuggestions.map((key, i) => (
              <button
                // Keyed by the page, so each new three mount and fade up in turn.
                key={`${suggestionPage}-${key}`}
                type="button"
                onClick={() => void ask(t(key))}
                style={{ animationDelay: `${i * 70}ms`, animationFillMode: "both" }}
                className="animate-fade-up rounded-full border border-[var(--line)] bg-[var(--sunken)] px-2 py-0.5 text-[0.6875rem] leading-4 text-[var(--ink-2)] transition hover:bg-[var(--tint-brand)] hover:text-[var(--accent-brand-strong)]"
              >
                {t(key)}
              </button>
            ))}
          </div>

          {asking || result || askError ? (
            <div aria-live="polite" className="border-t border-[var(--line)] bg-[var(--tint-brand)] px-4 py-3 animate-fade-up">
              {asking ? (
                <span className="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
                  <Spinner />
                  {t("mtg.common.searchingMeetings")}
                </span>
              ) : (
                <AskAnswer result={result} error={askError} />
              )}
            </div>
          ) : null}
        </section>

        <section className="surface mt-6 overflow-hidden">
          {/* The divider under the heading is inset, like the reference card's. */}
          <header className="mx-3 flex items-center gap-3 border-b border-[var(--line)] py-2.5">
            <IconBadge>
              <CalendarDays size={18} />
            </IconBadge>
            <h2 className="flex-1 text-[0.9375rem] font-bold text-[var(--ink)]">{t("mtg.dashboard.recent")}</h2>
            {sessions.length > 0 ? (
              <Link href="/meetings" className="px-2 text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline">
                {t("mtg.dashboard.allMeetings")}
              </Link>
            ) : null}
          </header>

          {pastMeetings === null ? (
            // Until the calendar has answered as well, so its meetings never pop
            // in under the sessions, and an account whose only past meetings are
            // on the calendar never sees "no meetings" flash.
            <RecentMeetingsSkeleton rows={RECENT_ROWS} />
          ) : rows.length === 0 ? (
            <div className="flex flex-col items-center px-6 py-[7.5rem] text-center">
              <span className="grid size-14 place-items-center rounded-2xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
                <CalendarDays size={22} />
              </span>
              <h3 className="mt-4 text-[1rem] font-bold text-[var(--ink)]">{t("mtg.common.noMeetingsTitle")}</h3>
              <p className="mt-1.5 max-w-[15.5rem] text-[0.875rem] leading-5 text-[var(--muted)]">{t("mtg.dashboard.emptyBody")}</p>
              <ButtonLink href="/record" icon={<Mic size={15} />} className="mt-5">
                {t("mtg.dashboard.newRecording")}
              </ButtonLink>
            </div>
          ) : (
            // Under recency headings, as the existing app lists them: today,
            // yesterday, this week, this month, earlier — in the viewer's days.
            <div className="px-1 pb-2">
              {groupRecent(rows, today, zone).map(({ group, items }) => (
                <section key={group} aria-labelledby={`recent-${group}`}>
                  <h3 id={`recent-${group}`} className="px-3 pb-1 pt-3 text-[0.75rem] font-medium text-[var(--muted)]">
                    {t(
                      (
                        {
                          today: "mtg.dashboard.recentToday",
                          yesterday: "mtg.dashboard.recentYesterday",
                          week: "mtg.dashboard.recentWeek",
                          month: "mtg.dashboard.recentMonth",
                          earlier: "mtg.dashboard.recentEarlier",
                        } as const
                      )[group],
                    )}
                  </h3>
                  <ul>
                    {items.map((row) =>
                      row.kind === "session" ? (
                        <MeetingRow key={row.key} session={row.session} />
                      ) : (
                        <CalendarMeetingRow
                          key={row.key}
                          meeting={row.meeting}
                          onDeleted={(id) => setPastMeetings((prev) => prev?.filter((m) => m.id !== id) ?? null)}
                        />
                      ),
                    )}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </section>
      </div>
      <PaywallModal open={paywallOpen} onClose={() => setPaywallOpen(false)} />
      {/* The same OAuth start as settings and the rail (C18), returning here. */}
      <ConnectCalendarModal open={connectModal === "gcal"} onClose={() => setConnectModal(null)} returnTo="/dashboard" />
      <ConnectMicrosoftModal open={connectModal === "microsoft"} onClose={() => setConnectModal(null)} returnTo="/dashboard" />
      <ConnectZoomModal open={connectModal === "zoom"} onClose={() => setConnectModal(null)} returnTo="/dashboard" />
    </div>
  );
}

function HeroConnect({ icon, label, onClick }: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-9 items-center gap-2 rounded-xl border border-[var(--on-clouds-chip-line)] bg-[var(--on-clouds-chip)] px-3 text-[0.875rem] font-medium text-[var(--ink)] backdrop-blur transition hover:bg-[var(--on-clouds-chip-hover)]"
    >
      {icon}
      {label}
    </button>
  );
}
