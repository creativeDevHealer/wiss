"use client";

import { Skeleton } from "@/components/ui/Skeleton";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  FileText,
  Home,
  LogOut,
  Moon,
  Settings,
  Sparkles,
  Sun,
  TriangleAlert,
  Zap,
} from "@/components/icons";
import { BrandLockup } from "@/lib/brand";
import { canStore } from "@/lib/consent";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { planName } from "@/lib/plans";
import { useStore } from "@/lib/store";
import { WorkspaceSwitcher } from "@/components/team/WorkspaceSwitcher";
import { PlanDetailsDialog } from "@/components/billing/PlanDetailsDialog";
import { usePlanOffer } from "@/components/billing/PlanCards";
import { DEFAULT_BILLING_CYCLE } from "@/lib/billing-cycle";
import {
  formatHours,
  formatIsraelDate,
  usePlans,
  useQuotaStatus,
  type QuotaStatus,
} from "@/lib/usePlans";

const NAV: { href: string; label: TKey; icon: typeof Home; tour?: string }[] = [
  { href: "/dashboard", label: "cap.nav.dashboard", icon: Home },
  { href: "/meetings", label: "cap.nav.meetings", icon: FileText },
  // FR-SUM-013: open action items across every meeting.
  // The label carries the brand name ({brand}, filled by useT()).
  { href: "/assistant", label: "cap.nav.assistant", icon: Sparkles, tour: "assistant-nav" },
  { href: "/upload", label: "cap.nav.upload", icon: CloudUpload },
  { href: "/settings", label: "settings.title", icon: Settings },
];

export function NavSidebar({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const pathname = usePathname();
  const { user, theme, set, signOut, hydrated } = useStore();
  const [leaving, setLeaving] = useState(false);
  const nextTheme = theme === "dark" ? "light" : "dark";

  return (
    <div className="flex h-full flex-col bg-[var(--page)]">
      <div className="px-5 pb-4 pt-5">
        <Link href="/dashboard" onClick={onNavigate} className="inline-flex">
          <BrandLockup size={48} priority />
        </Link>
      </div>

      <WorkspaceSwitcher />

      {/* Tour step 1 spotlights the destinations and the space under them —
          not the logo or the plan card (screenshot 10). It also takes the
          spare height, which keeps the plan card at the bottom. */}
      <div data-tour="nav-list" className="flex-1">
        <nav aria-label={t("cap.nav.mainNav")} className="px-3">
          <ul className="space-y-1">
            {NAV.map(({ href, label, icon: Icon, tour }) => {
              const active = pathname === href || pathname.startsWith(`${href}/`);
              return (
                <li key={href}>
                  <Link
                    href={href}
                    onClick={onNavigate}
                    data-tour={tour}
                    aria-current={active ? "page" : undefined}
                    className={`group flex items-center gap-3 rounded-xl px-3 py-2.5 text-[0.8125rem] font-medium transition ${
                      active
                        ? "bg-[var(--nav-active)] text-[var(--ink)]"
                        : "text-[var(--muted)] hover:bg-[var(--sunken)]"
                    }`}
                  >
                    <Icon size={17} variant="Bold" className="text-[var(--faint)]" />
                    <span className="min-w-0 flex-1 truncate">{t(label)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>

      <div className="p-3">
        <QuotaPod onNavigate={onNavigate} />
      </div>

      <div className="flex items-center gap-2 border-t border-[var(--line)] px-4 py-3">
        {hydrated ? (
          // The profile lives on the General tab.
          <Link
            href="/settings?tab=general"
            onClick={onNavigate}
            title={t("cap.nav.profile")}
            className="-m-1 flex min-w-0 flex-1 items-center gap-2 rounded-lg p-1 transition hover:bg-[var(--sunken)]"
          >
            <Avatar name={user.displayName} url={user.avatarUrl} />
            <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold text-[var(--ink)]">
              <bdi>{user.displayName}</bdi>
            </span>
            <span className="sr-only">{t("cap.nav.profile")}</span>
          </Link>
        ) : (
          <>
            <Skeleton w={30} h={30} circle />
            <span className="min-w-0 flex-1">
              <Skeleton w="55%" h={12} />
            </span>
          </>
        )}
        <button
          type="button"
          onClick={() => set("theme", nextTheme)}
          aria-label={nextTheme === "dark" ? t("cap.nav.toDark") : t("cap.nav.toLight")}
          className="grid size-7 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
        >
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
        {/* Must call signOut, not link to /login: the middleware bounces a
            signed-in visitor off /login straight back to /dashboard, so a bare
            link left the session intact and looked like nothing happened. */}
        <button
          type="button"
          onClick={() => {
            if (leaving) return;
            setLeaving(true);
            void signOut().catch(() => setLeaving(false));
          }}
          disabled={leaving}
          aria-label={t("common.signOut")}
          className="grid size-7 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] disabled:opacity-50"
        >
          <LogOut size={17} />
        </button>
      </div>
    </div>
  );
}

const TONE = {
  none: { bar: "bg-[var(--color-brand-500)]", text: "text-[var(--muted)]" },
  warning: { bar: "bg-[var(--color-warn)]", text: "text-[var(--color-warn)]" },
  exhausted: { bar: "bg-[var(--color-danger)]", text: "text-[var(--color-danger)]" },
} as const;

/**
 * The always-visible quota (screenshot 10). FR-BIL-005, FR-BIL-002, FR-BIL-001.
 *
 * In the plan's own unit — meetings for the trial ("0 / 5 פגישות ניסיון"),
 * minutes for a paid plan — never both. The plan's name from live plan data, the
 * warning state at 80% and at exhaustion held on screen for as long as it is
 * true — not a notification that scrolls away. "Details" opens the plan
 * dialog, which states the reset rule (FR-BIL-002) under the same figures.
 */
function QuotaPod({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const { user, hydrated, ready } = useStore();
  const { byCode } = usePlans();
  const { quota, failed, refresh } = useQuotaStatus();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  const code = user.plan;
  const plan = byCode(code);
  // "Forward" points to the inline-end in either direction.
  const Forward = t.dir === "rtl" ? ChevronLeft : ChevronRight;

  return (
    <div className="rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-3.5">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-[0.8125rem] font-bold text-[var(--ink)]">
          <span className="text-[var(--color-amber-cta)]" aria-hidden>
            ◆
          </span>
          {hydrated && plan ? (
            <bdi>{planName(code, plan.display_name, t.locale)}</bdi>
          ) : (
            <Skeleton strong w={48} h={11} />
          )}
        </span>
        <button
          type="button"
          onClick={() => setDetailsOpen(true)}
          aria-haspopup="dialog"
          className="inline-flex items-center gap-0.5 rounded text-[0.75rem] text-[var(--muted)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
        >
          {t("cap.nav.quota.details")}
          <Forward size={13} />
        </button>
      </div>
      <PlanDetailsDialog
        open={detailsOpen}
        onClose={closeDetails}
        onNavigate={onNavigate}
        quota={quota}
        failed={failed}
        onRetry={refresh}
      />

      {quota ? (
        <QuotaFigures quota={quota} onNavigate={onNavigate} />
      ) : failed && ready ? (
        <p className="mt-2.5 text-[0.75rem] leading-5 text-[var(--muted)]" role="status">
          {t("cap.nav.quota.loadFailed")}{" "}
          <button type="button" onClick={refresh} className="font-bold text-[var(--accent-brand)] hover:underline">
            {t("cap.nav.quota.retry")}
          </button>
        </p>
      ) : (
        // A default "0 / 5" is a claim about the account, not a placeholder.
        // Until the quota loads, show neither number nor bar.
        <>
          <Skeleton strong h={6} circle className="mt-2.5" />
          <Skeleton strong w="58%" h={10} className="mt-2.5" />
        </>
      )}

      {code !== "business" ? (
        <Link
          href="/pricing"
          onClick={onNavigate}
          className="mt-3 flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--color-brand-600)] text-[0.75rem] font-medium text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
        >
          <Zap size={13} variant="Bold" />
          {code === "pro" ? t("cap.nav.quota.allPlans") : t("cap.nav.quota.upgrade")}
        </Link>
      ) : null}
    </div>
  );
}

function QuotaFigures({ quota, onNavigate }: { quota: QuotaStatus; onNavigate?: () => void }) {
  const t = useT();
  const tone = TONE[quota.warning];
  const meetings = quota.meetings ?? null;

  if (meetings) {
    const pct = meetings.limit > 0 ? Math.min(100, (meetings.used / meetings.limit) * 100) : 100;
    return (
      <>
        <div
          className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-[var(--line-strong)]"
          role="progressbar"
          aria-valuenow={meetings.used}
          aria-valuemin={0}
          aria-valuemax={meetings.limit}
          aria-valuetext={t("cap.nav.quota.valueTextMeetings", { used: meetings.used, total: meetings.limit })}
          aria-label={t("cap.nav.quota.ariaMeetings")}
        >
          <div className={`h-full rounded-full transition-[width] ${tone.bar}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">
          {t.rich("cap.nav.quota.meetingsLine", {
            usage: (
              <bdi dir="ltr">
                {meetings.used} / {meetings.limit}
              </bdi>
            ),
          })}
        </p>
        <div role="status" aria-live="polite">
          {quota.warning === "exhausted" ? (
            <p className={`mt-1.5 flex items-start gap-1 text-[0.75rem] font-semibold leading-5 ${tone.text}`}>
              <TriangleAlert size={13} className="mt-0.5 shrink-0" />
              <span>{t("cap.nav.quota.exhaustedMeetings")}</span>
            </p>
          ) : null}
        </div>
      </>
    );
  }

  const total = quota.entitled_seconds;
  const used = quota.consumed_seconds;
  const minutes = (seconds: number) => (seconds / 60).toLocaleString(t.intl, { maximumFractionDigits: 1 });
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : quota.warning === "exhausted" ? 100 : 0;

  return (
    <>
      <div
        className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-[var(--line-strong)]"
        role="progressbar"
        aria-valuenow={Math.round(used / 6) / 10}
        aria-valuemin={0}
        aria-valuemax={Math.round(total / 6) / 10}
        aria-valuetext={t("cap.nav.quota.valueTextMinutes", {
          used: minutes(used),
          total: minutes(total),
        })}
        aria-label={t("cap.nav.quota.ariaMinutes")}
      >
        <div className={`h-full rounded-full transition-[width] ${tone.bar}`} style={{ width: `${pct}%` }} />
      </div>
      {/* Convert the seconds directly so fractional hours do not lose precision. */}
      <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">
        {t.rich("cap.nav.quota.minutesLine", {
          usage: (
            <bdi dir="ltr">
              {minutes(used)} / {minutes(total)}
            </bdi>
          ),
          remaining: <bdi>{minutes(quota.remaining_seconds)}</bdi>,
        })}
      </p>

      <div role="status" aria-live="polite">
        {quota.warning !== "none" ? (
          <p className={`mt-1.5 flex items-start gap-1 text-[0.75rem] font-semibold leading-5 ${tone.text}`}>
            <TriangleAlert size={13} className="mt-0.5 shrink-0" />
            <span>
              {quota.warning === "exhausted" ? t("cap.nav.quota.exhausted") : t("cap.nav.quota.warning")}{" "}
              <Link
                href="/settings?tab=billing#topup"
                onClick={onNavigate}
                className="whitespace-nowrap underline underline-offset-2"
              >
                {t("cap.common.addHours")}
              </Link>
            </span>
          </p>
        ) : null}
      </div>
    </>
  );
}

const BANNER_KEY = "wiss.quotaBanner.dismissed";
/**
 * This visit's dismissal, shared by every mounted banner. Without consent to
 * keep preferences (NFR-044) it is the only record, so the banner stays closed
 * until the page is reloaded rather than across visits.
 */
let dismissedThisVisit: string | null = null;

/**
 * The quota warning as a banner across the top of the content. FR-BIL-005.
 *
 * The 80% warning can be dismissed for the rest of the month; exhaustion
 * cannot, because it is true until hours are added or the month resets and
 * every capture action fails meanwhile. Mount it at the top of the app's main
 * column; the billing tab mounts it too.
 */
export function QuotaBanner() {
  const t = useT();
  const { quota } = useQuotaStatus();
  const trialOfferVisible = !!quota?.meetings && quota.warning === "exhausted";
  const { trialEligible, hasLiveSubscription } = usePlanOffer(trialOfferVisible);
  const { plans } = usePlans();
  const offerTrial = trialOfferVisible && trialEligible && !hasLiveSubscription && plans?.some((p) => p.code === "pro" && p.trial_days === 7);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(BANNER_KEY);
    } catch {
      /* private mode: only this visit's dismissal counts */
    }
    setDismissed(dismissedThisVisit ?? stored);
  }, []);

  if (!quota || quota.warning === "none") return null;
  const key = `${quota.period}:${quota.warning}`;
  if (quota.warning === "warning" && dismissed === key) return null;
  const exhausted = quota.warning === "exhausted";
  // The trial is metered in meetings: hours cannot be bought for it, so its
  // way forward is a plan, not a top-up.
  const meetings = quota.meetings ?? null;

  return (
    <div
      role={exhausted ? "alert" : "status"}
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border px-4 py-2.5 text-[0.8125rem] leading-5 ${
        exhausted
          ? "border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
          : "border-[color-mix(in_oklab,var(--color-warn)_35%,transparent)] bg-[var(--color-warn-soft)] text-[var(--color-warn)]"
      }`}
    >
      <TriangleAlert size={16} className="shrink-0" />
      <span className="min-w-0 flex-1 font-semibold">
        {meetings
          ? exhausted
            ? t("cap.nav.banner.exhaustedMeetings")
            : t("cap.nav.banner.warningMeetings", { used: meetings.used, total: meetings.limit, n: meetings.remaining })
          : exhausted
            ? t("cap.nav.banner.exhausted")
            : t("cap.nav.banner.warning", { hours: formatHours(quota.remaining_seconds, t.locale) })}{" "}
        {!meetings ? <span className="font-normal">
          {t.rich("cap.nav.banner.resets", { date: <bdi>{formatIsraelDate(quota.resets_at, t.locale)}</bdi> })}
        </span> : null}
        {offerTrial ? <span className="mt-1 block font-normal">{t("cap.nav.banner.proTrialBody")}</span> : null}
      </span>
      {meetings ? (
        <Link href={offerTrial ? `/checkout?plan=pro&interval=${DEFAULT_BILLING_CYCLE}` : "/pricing"} className="font-bold underline underline-offset-2">
          {offerTrial ? t("cap.nav.banner.proTrialCta") : t("cap.nav.quota.upgrade")}
        </Link>
      ) : (
        <Link href="/settings?tab=billing#topup" className="font-bold underline underline-offset-2">
          {t("cap.common.addHours")}
        </Link>
      )}
      {!exhausted ? (
        <button
          type="button"
          onClick={() => {
            setDismissed(key);
            dismissedThisVisit = key;
            try {
              // NFR-044: kept across visits only with consent (lib/consent.ts); without it, for this visit.
              if (canStore("preferences")) window.localStorage.setItem(BANNER_KEY, key);
            } catch {
              /* dismissal lasts for this visit only */
            }
          }}
          aria-label={t("cap.nav.banner.dismiss")}
          className="grid size-6 place-items-center rounded-md hover:bg-[color-mix(in_oklab,currentColor_12%,transparent)] focus-visible:outline-2 focus-visible:outline-current"
        >
          <span aria-hidden className="text-[1rem] leading-none">
            ×
          </span>
        </button>
      ) : null}
    </div>
  );
}

export function Avatar({
  name,
  url,
  size = 30,
}: {
  name: string;
  url?: string | null;
  size?: number;
}) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();

  if (url) {
    // eslint-disable-next-line @next/next/no-img-element
    return (
      <img
        src={url}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-full icon-surface font-semibold"
      style={{ width: size, height: size, fontSize: size * 0.38 }}
    >
      {initials || "?"}
    </span>
  );
}
