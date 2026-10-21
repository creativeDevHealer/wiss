/**
 * Plan PRESENTATION copy, keyed by plan code. Nothing else.
 *
 * Prices, hours, meeting counts, seat counts, session lengths and which
 * features a plan includes are NOT here: they live in app.plans and reach the
 * client through usePlans() (C6). The benchmark kept two hand-maintained lists
 * and they disagreed — three seats on the pricing page, five in team settings
 * (FR-TEA-009, FR-SET-004). A number written here would be a second list.
 *
 * What remains is what the database has no business holding: a tagline, the
 * card's accent colour, the call to action, and the pricing card's lines
 * (screenshots 40/41). The words live in the platform dictionary (C22); a line
 * that states a number carries a placeholder that planHighlights() fills from
 * the live plan row.
 */

import { INTL_LOCALE, type Locale } from "./i18n/config";
import { translate } from "./i18n/translate";
import { formatAgorot, formatHours, formatSessionLength, hasFeature, type LivePlan } from "./usePlans";

export type FeatureKey =
  | "transcript"
  | "summary"
  | "chat"
  | "keyword_search"
  | "delivery"
  | "auto_join"
  | "cross_meeting"
  | "assistant"
  | "live_interim"
  | "knowledge_base"
  | "video"
  | "custom_vocab"
  | "workspace";

const FEATURE_KEYS: FeatureKey[] = [
  "transcript",
  "summary",
  "chat",
  "keyword_search",
  "delivery",
  "auto_join",
  "cross_meeting",
  "assistant",
  "live_interim",
  "knowledge_base",
  "video",
  "custom_vocab",
  "workspace",
];

/** The label for a feature key. Whether a plan has one is answered by usePlans().hasFeature. */
export function featureLabel(key: FeatureKey, locale: Locale = "he"): string {
  return translate(locale, `plat.plans.features.${key}`);
}

/** Hebrew labels, kept for existing imports. Prefer featureLabel(key, locale). */
export const FEATURE_LABEL: Record<FeatureKey, string> = Object.fromEntries(
  FEATURE_KEYS.map((key) => [key, featureLabel(key, "he")]),
) as Record<FeatureKey, string>;

/**
 * On every plan, the trial included: transcript, summary, single-meeting chat
 * and keyword search. A statement about the product, not an entitlement row —
 * the rows still come from usePlans().
 */
export const ALWAYS_INCLUDED: FeatureKey[] = ["transcript", "summary", "chat", "keyword_search"];

export type PlanAccent = "slate" | "sky" | "brand" | "amber";

type PlanCode = "trial" | "basic" | "pro" | "business";

export interface PlanCopy {
  code: PlanCode;
  /** Who the plan is for, in one line. */
  tagline: string;
  accent: PlanAccent;
  popular?: boolean;
  /** The annual saving stated as whole months free ("חודשיים חינם") rather than in shekels. */
  savingAsMonths?: boolean;
  /** Call to action on the pricing card when the plan is not the current one. */
  cta: string;
}

/** What is not words: the card's colour, the "popular" flag, how its saving is phrased. */
const PLAN_STYLE: Record<PlanCode, Pick<PlanCopy, "accent" | "popular" | "savingAsMonths">> = {
  trial: { accent: "slate" },
  basic: { accent: "sky" },
  pro: { accent: "brand", popular: true },
  business: { accent: "amber", savingAsMonths: true },
};

/** How many card lines each plan has: plat.plans.copy.<code>.highlights.h1 … hN. */
const HIGHLIGHT_COUNT: Record<PlanCode, number> = { trial: 0, basic: 7, pro: 7, business: 8 };

function isPlanCode(code: string | null | undefined): code is PlanCode {
  return !!code && code in PLAN_STYLE;
}

export function planCopy(code: string | null | undefined, locale: Locale = "he"): PlanCopy | null {
  if (!isPlanCode(code)) return null;
  const key = `plat.plans.copy.${code}`;
  return {
    code,
    tagline: translate(locale, `${key}.tagline`),
    ...PLAN_STYLE[code],
    cta: translate(locale, `${key}.cta`),
  };
}

/**
 * The pricing card's lines for a live plan, in order, with its numbers — hours,
 * session length, seats and the extra-seat price — read from the row.
 */
/** Display conversion only: metering and entitlements remain in seconds. */
export const CREDITS_PER_MINUTE = 10;

function creditAllowance(plan: LivePlan, locale: Locale): string {
  const credits = (plan.quota_seconds / 60) * CREDITS_PER_MINUTE;
  return translate(locale, plan.code === "business"
    ? "landing.pricing.sharedCreditsPerMonth"
    : "landing.pricing.creditsPerMonth", {
    credits: credits.toLocaleString(INTL_LOCALE[locale], { maximumFractionDigits: 2 }),
  });
}

export function planHighlights(plan: LivePlan, locale: Locale = "he", unit: "hours" | "credits" = "hours"): string[] {
  if (!isPlanCode(plan.code)) return [];
  const code = plan.code;
  const vars = {
    hours: formatHours(plan.quota_seconds, locale),
    length: unit === "credits"
      ? translate(locale, "plat.format.minutes", { n: plan.max_session_seconds / 60 })
      : formatSessionLength(plan.max_session_seconds, locale),
    seats: plan.seats_included,
    seatPrice: formatAgorot(plan.extra_seat_cents, locale) ?? "",
  };
  return Array.from({ length: HIGHLIGHT_COUNT[code] }, (_, i) =>
    i === 0 && unit === "credits"
      ? creditAllowance(plan, locale)
      : translate(locale, `plat.plans.copy.${code}.highlights.h${i + 1}`, vars),
  );
}

/**
 * Enterprise is sold by conversation, not by checkout: it has no plan row and
 * nothing enforces or charges it. This is the owner's sales quote (17 September
 * 2026, annual only), shown so the ladder reads end to end on the landing page,
 * /pricing and the upgrade dialog alike. If Enterprise ever becomes a plan a
 * customer can buy, it belongs in app.plans and this goes.
 */
export const ENTERPRISE_YEARLY_PER_MONTH = 11_900;

/** What the Free card lists after its meeting allowance, wherever the row grants it. */
const FREE_CARD_FEATURES: FeatureKey[] = ["transcript", "summary", "chat", "auto_join", "cross_meeting"];

/**
 * The Free card's lines — the trial row, the tier every workspace starts on.
 * It has no written highlights: its allowance and features are read off the row.
 */
export function freePlanLines(plan: LivePlan, locale: Locale = "he", unit: "hours" | "credits" = "hours"): string[] {
  return [
    ...(unit === "credits" ? [creditAllowance(plan, locale)] : []),
    ...(plan.quota_meetings ? [translate(locale, "plat.plans.meetingsPerMonth", { n: plan.quota_meetings })] : []),
    ...FREE_CARD_FEATURES.filter((f) => hasFeature(plan, f)).map((f) => featureLabel(f, locale)),
  ];
}

/**
 * The plan's name in the interface. The trial row is the free tier, so it is
 * "Free" wherever a customer reads it — the billing tab included: its raw
 * display_name ("Trial") read as a running trial and contradicted /pricing.
 */
export function planName(
  code: string | null | undefined,
  displayName: string | null | undefined,
  locale: Locale = "he",
): string | null {
  if (code === "trial") return translate(locale, "plat.plans.trialName");
  // app.plans.display_name is the operator's label — one string for every
  // language. A plan the dictionary carries copy for is named there instead, so
  // the card follows the interface language (C22); anything else falls back to
  // the row, which is better than rendering a key.
  if (isPlanCode(code)) return translate(locale, `plat.plans.copy.${code}.name`);
  return displayName ?? null;
}

/** Renders a price or returns null for the caller's error branch — never zero-fills. */
export function formatPrice(agorot: number | null | undefined, locale: Locale = "he"): string | null {
  if (agorot === null || agorot === undefined || !Number.isFinite(agorot)) return null;
  const shekels = agorot / 100;
  const text = `${Number.isInteger(shekels) ? shekels : shekels.toFixed(2)}`;
  return locale === "he" ? `${text}₪` : `₪${text}`;
}
