"use client";

import { DashboardSkeleton } from "@/components/skeletons";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Close,
  Crown,
  Filter,
  Mic,
  RotateCw,
  Send,
  TriangleAlert,
} from "@/components/icons";
import { PaywallModal } from "@/components/modals";
import { ConnectCalendarModal, ConnectZoomModal } from "@/components/modals/connect";
import { ButtonLink } from "@/components/ui/Button";
import { IconBadge } from "@/components/ui/primitives";
import { GCalMark, ZoomMark } from "@/components/icons/brands";
import { MeetingRow } from "@/components/meetings/MeetingRow";
import { brand } from "@/lib/brand";
import { canStore } from "@/lib/consent";
import { formatDayHeading, formatNumber } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, useStore } from "@/lib/store";
import { normalisePlanCode, usePlans } from "@/lib/usePlans";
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
const SUGGESTIONS: TKey[] = ["mtg.dashboard.suggestion1", "mtg.dashboard.suggestion2", "mtg.dashboard.suggestion3"];

/** The calendar prompts name the product by its short name ("Wiss"), as the reference screen does. */
const SHORT_BRAND = brand.name.replace(/\s+AI$/i, "");

// The shell is in layout.tsx, so it persists across loading and navigation.
export default function DashboardPage() {
  return <DashboardBody />;
}

/**
 * FR-ONB-014: the calendar is asked for at most twice — once in onboarding,
 * and once here, as one persistent prompt the user can dismiss for good. The
 * dismissal is stored with the account (C9, `dismissed_prompts`), and — with
 * storage consent (NFR-044) — in this browser too, so it holds even where the
 * account setting cannot be written.
 */
const CALENDAR_PROMPT = "calendar_connect";
const LOCAL_DISMISSED = "wiss.dismissed.calendar_connect";

function useDismissedPrompt(id: string) {
  const [dismissed, setDismissed] = useState<boolean | null>(null);

  useEffect(() => {
    let local = false;
    try {
      local = window.localStorage.getItem(LOCAL_DISMISSED) === "1";
    } catch {
      /* private mode: the account setting decides */
    }
    if (local) {
      setDismissed(true);
      return;
    }
    let cancelled = false;
    api<{ preferences: { dismissed_prompts?: string[] | null } | null }>("/me")
      .then((me) => !cancelled && setDismissed(!!me.preferences?.dismissed_prompts?.includes(id)))
      .catch(() => !cancelled && setDismissed(false));
    return () => {
      cancelled = true;
    };
  }, [id]);

  const dismiss = useCallback(async () => {
    setDismissed(true);
    try {
      // NFR-044: this browser's copy only with consent (lib/consent.ts); the account setting below applies regardless.
      if (canStore("preferences")) window.localStorage.setItem(LOCAL_DISMISSED, "1");
    } catch {
      /* the account setting below still applies */
    }
    await api("/preferences", { method: "PATCH", json: { dismissed_prompts: [id] } }).catch(() => {});
  }, [id]);

  return { dismissed, dismiss };
}

interface Quota {
  entitled_seconds: number;
  consumed_seconds: number;
  remaining_seconds: number;
}

function DashboardBody() {
  const t = useT();
  const { user, sessions, integrations, ready } = useStore();
  const { byCode } = usePlans();
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<AskResult | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [connectModal, setConnectModal] = useState<"gcal" | "zoom" | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  // FR-ASK-005: the question box narrows by date and participant before retrieval.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [participant, setParticipant] = useState("");
  const calendarPrompt = useDismissedPrompt(CALENDAR_PROMPT);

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

  const today = useMemo(() => new Date(), []);
  const dateLabel = formatDayHeading(today, t.locale);
  // "Forward" points to the inline-end in either direction.
  const Forward = t.dir === "rtl" ? ChevronLeft : ChevronRight;

  const anyCalendar = integrations.google_calendar.connected || integrations.zoom.connected;
  // The one calendar ask (FR-ONB-014) shows in two places — the banner and the
  // strip atop the question box. Connecting either provider, or dismissing it
  // once, ends both.
  const calendarAsk = !anyCalendar && calendarPrompt.dismissed === false;
  // The sidebar's plan pod rule: every plan but the top one has an upgrade.
  const planCode = normalisePlanCode(user.plan);
  const upgradeable = planCode !== "business";
  // Held until the dismissal is known, so the banner doesn't open as
  // upgrade-only and then grow a connect ask under the reader.
  const showBanner = (anyCalendar || calendarPrompt.dismissed !== null) && (calendarAsk || upgradeable);
  const exhausted = !!quota && quota.entitled_seconds > 0 && quota.remaining_seconds <= 0;
  const low = !!quota && !exhausted && quota.entitled_seconds > 0 && quota.remaining_seconds < quota.entitled_seconds * 0.2;
  const activeFilters = (from ? 1 : 0) + (to ? 1 : 0) + (participant.trim() ? 1 : 0);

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

      {/* Hero: the calendar ask on the start side (persistent until connected
          or dismissed), the upgrade on the end side while there is one. */}
      {showBanner ? (
        <div className="px-5 pt-5">
          <div className="bg-clouds flex flex-wrap items-end justify-between gap-3 overflow-hidden rounded-2xl border border-[var(--line)] px-3.5 py-3">
            {calendarAsk ? (
              <div>
                <p className="text-[0.875rem] font-medium text-[var(--ink)]">
                  {t.rich("mtg.dashboard.calendarPrompt", { brand: <bdi>{SHORT_BRAND}</bdi> })}
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <HeroConnect icon={<GCalMark size={17} />} label={t("mtg.dashboard.connectGcal")} onClick={() => setConnectModal("gcal")} />
                  <HeroConnect icon={<ZoomMark size={17} />} label={t("mtg.dashboard.connectZoom")} onClick={() => setConnectModal("zoom")} />
                  {/* FR-ONB-014: dismisses the connect ask for good. Kept quiet,
                      beside the asks rather than in the banner's corner, since
                      the upgrade stays. */}
                  <button
                    type="button"
                    onClick={() => void calendarPrompt.dismiss()}
                    aria-label={t("mtg.dashboard.dismissPrompt")}
                    title={t("mtg.dashboard.dismissTitle")}
                    className="grid size-7 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--on-clouds-chip)] hover:text-[var(--ink)]"
                  >
                    <Close size={14} />
                  </button>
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
          {calendarAsk ? (
            <div className="flex items-center gap-2.5 border-b border-[var(--line)] bg-[var(--tint-brand)] px-4 py-2.5">
              <GCalMark size={17} />
              <p className="min-w-0 flex-1 truncate text-[0.8125rem] text-[var(--accent-brand-strong)]">
                {t.rich("mtg.dashboard.askCalendarPrompt", { brand: <bdi>{SHORT_BRAND}</bdi> })}
              </p>
              <button
                type="button"
                onClick={() => setConnectModal("gcal")}
                className="inline-flex shrink-0 items-center gap-0.5 text-[0.8125rem] font-bold text-[var(--accent-brand-strong)] hover:underline"
              >
                {t("mtg.dashboard.connect")}
                <Forward size={14} />
              </button>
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
            <button
              type="button"
              onClick={() => {
                setResult(null);
                setAskError(null);
              }}
              aria-label={t("mtg.dashboard.clearAnswer")}
              className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
            >
              <RotateCw size={14} />
            </button>
            {SUGGESTIONS.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => void ask(t(key))}
                className="rounded-full border border-[var(--line)] bg-[var(--sunken)] px-2.5 py-1 text-[0.75rem] text-[var(--ink-2)] transition hover:bg-[var(--tint-brand)] hover:text-[var(--accent-brand-strong)]"
              >
                {t(key)}
              </button>
            ))}
            {/* FR-ASK-005's filters, kept one quiet icon away; the count shows
                while any is set, so a narrowed question never looks unfiltered. */}
            <button
              type="button"
              onClick={() => setFiltersOpen((v) => !v)}
              aria-expanded={filtersOpen}
              aria-controls="ask-filters"
              aria-label={activeFilters ? `${t("mtg.dashboard.filtersLabel")} (${activeFilters})` : t("mtg.dashboard.filtersLabel")}
              title={t("mtg.dashboard.filtersLabel")}
              className={`relative ms-auto grid size-7 shrink-0 place-items-center rounded-lg transition ${
                activeFilters || filtersOpen
                  ? "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                  : "text-[var(--faint)] hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
              }`}
            >
              <Filter size={14} />
              {activeFilters ? (
                <span
                  aria-hidden
                  className="absolute -end-1 -top-1 grid size-4 place-items-center rounded-full bg-[var(--color-brand-600)] text-[0.625rem] font-bold text-white"
                >
                  {activeFilters}
                </span>
              ) : null}
            </button>
          </div>

          {filtersOpen ? (
            <div id="ask-filters" className="flex flex-wrap items-end gap-3 border-t border-[var(--line)] px-4 py-3 text-[0.75rem] text-[var(--muted)]">
              <label className="flex flex-col gap-1">
                {t("mtg.dashboard.fromDate")}
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="field h-8 w-auto text-[0.75rem]" />
              </label>
              <label className="flex flex-col gap-1">
                {t("mtg.dashboard.toDate")}
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="field h-8 w-auto text-[0.75rem]" />
              </label>
              <label className="flex min-w-[10rem] flex-1 flex-col gap-1">
                {t("mtg.common.participant")}
                <input
                  value={participant}
                  onChange={(e) => setParticipant(e.target.value)}
                  placeholder={t("mtg.common.participantPlaceholder")}
                  className="field h-8 text-[0.75rem]"
                />
              </label>
              {activeFilters ? (
                <button
                  type="button"
                  onClick={() => {
                    setFrom("");
                    setTo("");
                    setParticipant("");
                  }}
                  className="h-8 text-[var(--accent-brand)] hover:underline"
                >
                  {t("mtg.dashboard.clear")}
                </button>
              ) : null}
              <p className="basis-full">{t("mtg.dashboard.scope")}</p>
            </div>
          ) : null}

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

          {sessions.length === 0 ? (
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
            <ul className="divide-y divide-[var(--line)]">
              {sessions.slice(0, 4).map((s) => (
                <MeetingRow key={s.id} session={s} />
              ))}
            </ul>
          )}
        </section>
      </div>
      <PaywallModal open={paywallOpen} onClose={() => setPaywallOpen(false)} />
      {/* The same OAuth start as settings and the rail (C18), returning here. */}
      <ConnectCalendarModal open={connectModal === "gcal"} onClose={() => setConnectModal(null)} returnTo="/dashboard" />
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
