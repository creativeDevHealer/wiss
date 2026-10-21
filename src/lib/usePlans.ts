"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/store";
import { INTL_LOCALE, type Locale } from "./i18n/config";
import { translate } from "./i18n/translate";

/**
 * Live plan data — the client half of the one entitlement source. C6, §14.4.
 *
 * Every surface that states a price, an hour count, a seat count or whether a
 * feature is included reads it from here, and "here" is GET /plans, which reads
 * app.plans — the same row requireFeature() and readPlan() enforce against. The
 * benchmark advertised three seats on its pricing page and five in its team
 * settings because it kept two hand-written lists (FR-TEA-009, FR-SET-004);
 * with one table and one hook there is nothing for the numbers to drift from.
 *
 * FR-BIL-011: a plan whose price did not resolve arrives with
 * `price_unavailable: true` and no numeric price field at all, so a surface
 * that forgets to check renders `undefined`, never ₪0. `planPrice()` returns
 * null for it and every caller renders an explicit error and blocks checkout.
 *
 * lib/plans.ts keeps presentation copy only (taglines, accents) — no prices,
 * hours, seats or entitlements.
 *
 * C22: the formatters and the fixed sentences take an optional trailing
 * locale (client callers pass useT().locale). Without one they render Hebrew,
 * exactly as before, so callers not yet passing a locale keep compiling.
 */

/** The feature keys app.plans carries. C6. */
export type PlanFeature =
  | "transcript"
  | "summary"
  | "chat"
  | "keyword_search"
  | "delivery"
  | "auto_join"
  | "custom_vocab"
  | "cross_meeting"
  | "assistant"
  | "live_interim"
  | "kb"
  | "video"
  | "workspace";

export interface LivePlan {
  code: string;
  display_name: string;
  currency: string;
  quota_seconds: number;
  /** Lifetime meetings for the free trial; monthly for other meeting-metered plans; null = hours only. */
  quota_meetings: number | null;
  seats_included: number;
  /** Agorot per extra seat per month; null = extra seats are not sold on this plan. */
  extra_seat_cents: number | null;
  /** Agorot per purchased top-up hour on this plan. */
  overage_cents_hour: number;
  max_session_seconds: number;
  features: Record<string, boolean>;
  /** Card-gated free trial length in days, or null when the plan has none. */
  trial_days: number | null;
  /** A plan that is genuinely free (both prices resolved to exactly 0). */
  is_free: boolean;
  sort_order: number;
  /** Per-month agorot, VAT included. Absent when price_unavailable. */
  monthly_price_cents?: number;
  /** Per-month agorot when billed annually, VAT included. Absent when price_unavailable. */
  annual_price_cents?: number;
  price_unavailable: boolean;
}

export type Cycle = "monthly" | "annual";

// One fetch per page load, shared by every mounted consumer. The sidebar, the
// billing tab and a paywall open at the same time must not issue three requests
// — nor, worse, disagree because one of them resolved before a price change.
let cached: LivePlan[] | null = null;
let inflight: Promise<LivePlan[]> | null = null;
const subscribers = new Set<(plans: LivePlan[] | null, error: string | null) => void>();

function fetchPlans(force: boolean): Promise<LivePlan[]> {
  if (!force && cached) return Promise.resolve(cached);
  if (!force && inflight) return inflight;
  inflight = api<{ data: LivePlan[] }>("/plans")
    .then((r) => {
      cached = [...r.data].sort((a, b) => a.sort_order - b.sort_order);
      for (const notify of subscribers) notify(cached, null);
      return cached;
    })
    .catch((err: unknown) => {
      const code = err instanceof ApiError ? err.code : "network";
      for (const notify of subscribers) notify(null, code);
      throw err;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** The sentence every surface shows when the plan table could not be read. */
export function plansUnavailableText(locale: Locale = "he"): string {
  return translate(locale, "plat.plans.unavailable");
}

/** The Hebrew sentence, kept for existing imports. Prefer plansUnavailableText(locale). */
export const PLANS_UNAVAILABLE_TEXT = plansUnavailableText("he");

export function usePlans(): {
  plans: LivePlan[] | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  byCode: (code: string | null | undefined) => LivePlan | null;
} {
  const [plans, setPlans] = useState<LivePlan[] | null>(cached);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(cached === null);

  useEffect(() => {
    const onChange = (next: LivePlan[] | null, err: string | null) => {
      if (next) setPlans(next);
      setError(err);
      setLoading(false);
    };
    subscribers.add(onChange);
    if (!cached) {
      fetchPlans(false).catch(() => {
        /* reported through the subscriber */
      });
    }
    return () => {
      subscribers.delete(onChange);
    };
  }, []);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchPlans(true).catch(() => {
      /* reported through the subscriber */
    });
  }, []);

  const byCode = useCallback(
    (code: string | null | undefined) => {
      if (!plans || !code) return null;
      return plans.find((p) => p.code === code) ?? null;
    },
    [plans],
  );

  return { plans, loading, error, reload, byCode };
}

/**
 * The live plan from the shared cache, without subscribing — null until some
 * mounted component has loaded /plans (the sidebar always has). For
 * non-component code only; components use usePlans().
 */
export function cachedPlan(code: string): LivePlan | null {
  return cached?.find((p) => p.code === code) ?? null;
}

/**
 * @deprecated Plan codes are used as they are. "trial" is the entry plan again
 * (0043) and no code is aliased to another any more; kept only so callers not
 * yet updated keep compiling.
 */
export function normalisePlanCode(code: string): string {
  return code;
}

/** Per-month agorot for the cycle, or null — never 0 for an unresolved price. */
export function planPrice(plan: LivePlan, cycle: Cycle): number | null {
  if (plan.price_unavailable) return null;
  const value = cycle === "annual" ? plan.annual_price_cents : plan.monthly_price_cents;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * FR-BIL-010: the annual discount as both a percentage and an absolute figure,
 * computed from the live prices — never a hard-coded "two months free" label.
 */
export function annualSaving(plan: LivePlan): { percent: number; agorotPerYear: number } | null {
  const monthly = planPrice(plan, "monthly");
  const annual = planPrice(plan, "annual");
  if (monthly === null || annual === null || monthly <= 0 || annual >= monthly) return null;
  return {
    percent: Math.round((1 - annual / monthly) * 100),
    agorotPerYear: (monthly - annual) * 12,
  };
}

/** The largest annual saving across the plans, for the cycle toggle's label. */
export function bestAnnualSaving(plans: LivePlan[]): number | null {
  const percents = plans.map(annualSaving).filter((s): s is NonNullable<typeof s> => s !== null);
  return percents.length ? Math.max(...percents.map((s) => s.percent)) : null;
}

/** Whether a plan includes a feature. "knowledge_base" is the older spelling of "kb". */
export function hasFeature(plan: LivePlan | null, feature: string): boolean {
  if (!plan) return false;
  const f = plan.features ?? {};
  if (feature === "kb" || feature === "knowledge_base") return !!(f.kb || f.knowledge_base);
  return !!f[feature];
}

/**
 * "99₪" / "99.90₪" in Hebrew, "₪99" / "₪99.90" in English. null in, null out —
 * never "0₪".
 */
export function formatAgorot(agorot: number | null | undefined, locale: Locale = "he"): string | null {
  if (agorot === null || agorot === undefined || !Number.isFinite(agorot)) return null;
  const shekels = agorot / 100;
  const tag = INTL_LOCALE[locale];
  const text = Number.isInteger(shekels)
    ? shekels.toLocaleString(tag)
    : shekels.toLocaleString(tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return locale === "he" ? `${text}₪` : `₪${text}`;
}

/** Hours with at most one decimal: 2, 12, 1.5. FR-BIL-001 — paid plans are metered in hours. */
export function formatHours(seconds: number, locale: Locale = "he"): string {
  const hours = Math.round((seconds / 3600) * 10) / 10;
  return hours.toLocaleString(INTL_LOCALE[locale]);
}

/** A maximum session length: "45 דקות", "שעה", "שעתיים", "3 שעות" — or "45 minutes", "1 hour"… */
export function formatSessionLength(seconds: number, locale: Locale = "he"): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return translate(locale, "plat.format.minutes", { n: minutes });
  if (minutes === 60) return translate(locale, "plat.format.hour");
  if (minutes === 120) return translate(locale, "plat.format.twoHours");
  if (minutes % 60 === 0) return translate(locale, "plat.format.hours", { n: minutes / 60 });
  return translate(locale, "plat.format.minutes", { n: minutes });
}

/** The date on the Israeli calendar day — the day a reset or a charge actually falls on. */
export function formatIsraelDate(iso: string | Date, locale: Locale = "he"): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    timeZone: "Asia/Jerusalem",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(typeof iso === "string" ? new Date(iso) : iso);
}

/** The last day purchased hours count: the day before the next reset. FR-BIL-003 */
export function lastValidDay(resetsAtIso: string, locale: Locale = "he"): string {
  return formatIsraelDate(new Date(new Date(resetsAtIso).getTime() - 1000), locale);
}

/** FR-BIL-002: the one sentence, shown wherever a quota is. */
export function quotaResetText(locale: Locale = "he"): string {
  return translate(locale, "plat.plans.quotaReset");
}

/** FR-BIL-003: stated before any top-up purchase. */
export function topupExpiryText(locale: Locale = "he"): string {
  return translate(locale, "plat.plans.topupExpiry");
}

/** The Hebrew sentences, kept for existing imports. Prefer the functions above. */
export const QUOTA_RESET_TEXT = quotaResetText("he");
export const TOPUP_EXPIRY_TEXT = topupExpiryText("he");

// ---------------------------------------------------------------------------
// Quota status, for the persistent display of FR-BIL-005.
// ---------------------------------------------------------------------------

export interface QuotaStatus {
  period: string;
  entitled_seconds: number;
  consumed_seconds: number;
  held_seconds: number;
  remaining_seconds: number;
  topup_seconds: number;
  plan_code: string;
  max_session_seconds: number;
  /** 'warning' from 80% consumed, 'exhausted' when nothing remains. FR-BIL-005 */
  warning: "none" | "warning" | "exhausted";
  /** ISO instant of the next reset — 00:00 on the 1st, Asia/Jerusalem. */
  resets_at: string;
  auto_recharge_enabled: boolean;
  /**
   * This month's meetings, for a plan metered in meetings (the trial); null for
   * a plan metered in hours. Its warning is already folded into `warning`.
   */
  meetings?: QuotaMeetings | null;
}

export interface QuotaMeetings {
  used: number;
  limit: number;
  remaining: number;
  warning: "none" | "warning" | "exhausted";
}

let quotaCache: QuotaStatus | null = null;
const quotaSubscribers = new Set<(q: QuotaStatus | null, failed: boolean) => void>();
let quotaInflight: Promise<void> | null = null;

function fetchQuota(): Promise<void> {
  if (quotaInflight) return quotaInflight;
  quotaInflight = api<QuotaStatus>("/billing/quota")
    .then((q) => {
      quotaCache = q;
      for (const s of quotaSubscribers) s(q, false);
    })
    .catch(() => {
      for (const s of quotaSubscribers) s(quotaCache, true);
    })
    .finally(() => {
      quotaInflight = null;
    });
  return quotaInflight;
}

/** Asks every mounted quota display to re-read — after a purchase, say. */
export function refreshQuotaStatus(): void {
  void fetchQuota();
}

/**
 * The workspace's quota, kept fresh: read on mount, when the tab regains focus,
 * and once a minute while visible. A warning that only appears after a reload
 * is not "displayed persistently".
 */
export function useQuotaStatus(pollMs = 60_000): {
  quota: QuotaStatus | null;
  failed: boolean;
  refresh: () => void;
} {
  const [quota, setQuota] = useState<QuotaStatus | null>(quotaCache);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const onChange = (q: QuotaStatus | null, f: boolean) => {
      setQuota(q);
      setFailed(f);
    };
    quotaSubscribers.add(onChange);
    void fetchQuota();
    const onFocus = () => {
      if (document.visibilityState === "visible") void fetchQuota();
    };
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void fetchQuota();
    }, pollMs);
    return () => {
      quotaSubscribers.delete(onChange);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [pollMs]);

  return { quota, failed, refresh: refreshQuotaStatus };
}
