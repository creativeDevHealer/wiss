/**
 * Plan PRESENTATION copy, keyed by plan code. Nothing else.
 *
 * Prices, hours, seat counts, session lengths and which features a plan
 * includes are NOT here: they live in app.plans and reach the client through
 * usePlans() (C6). The benchmark kept two hand-maintained lists and they
 * disagreed — three seats on the pricing page, five in team settings
 * (FR-TEA-009, FR-SET-004). A number written here would be a second list.
 *
 * What remains is what the database has no business holding: a tagline, the
 * card's accent colour, the call to action, and a few sentences about what a
 * plan is for. The words themselves live in the platform dictionary (C22):
 * `planCopy(code, locale)` and `featureLabel(key, locale)` render them in the
 * interface language; the constants below stay Hebrew for existing imports.
 */

import type { Locale } from "./i18n/config";
import { translate } from "./i18n/translate";
import { cachedPlan } from "./usePlans";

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
 * On every plan, Free included (§13.1): transcript, summary, single-meeting
 * chat and keyword search. A statement about the product, not an entitlement
 * row — the rows still come from usePlans().
 */
export const ALWAYS_INCLUDED: FeatureKey[] = ["transcript", "summary", "chat", "keyword_search"];

/** @deprecated The trial is a card-gated trial of Pro, not a plan. Use ALWAYS_INCLUDED. */
export const TRIAL_FEATURES: FeatureKey[] = ALWAYS_INCLUDED;

export type PlanAccent = "slate" | "sky" | "brand" | "amber";

export interface PlanCopy {
  code: "free" | "basic" | "pro" | "business";
  /** Who the plan is for, in one line. */
  tagline: string;
  /** Qualitative points only — numbers are rendered from live plan data. */
  highlights: string[];
  accent: PlanAccent;
  popular?: boolean;
  /** Call to action on the pricing card when the plan is not the current one. */
  cta: string;
}

type PlanCode = PlanCopy["code"];

/** What is not words: the card's colour and the "popular" flag. */
const PLAN_STYLE: Record<PlanCode, Pick<PlanCopy, "accent" | "popular">> = {
  free: { accent: "slate" },
  basic: { accent: "sky" },
  pro: { accent: "brand", popular: true },
  business: { accent: "amber" },
};

function buildCopy(code: PlanCode, locale: Locale): PlanCopy {
  const key = `plat.plans.copy.${code}`;
  return {
    code,
    tagline: translate(locale, `${key}.tagline`),
    highlights: [translate(locale, `${key}.highlight1`), translate(locale, `${key}.highlight2`)],
    ...PLAN_STYLE[code],
    cta: translate(locale, `${key}.cta`),
  };
}

/** Hebrew copy, kept for existing imports. Prefer planCopy(code, locale). */
export const PLAN_COPY: Record<PlanCode, PlanCopy> = {
  free: buildCopy("free", "he"),
  basic: buildCopy("basic", "he"),
  pro: buildCopy("pro", "he"),
  business: buildCopy("business", "he"),
};

export function planCopy(code: string | null | undefined, locale: Locale = "he"): PlanCopy | null {
  if (!code) return null;
  const key = (code === "trial" ? "free" : code) as PlanCode;
  return key in PLAN_STYLE ? buildCopy(key, locale) : null;
}

/** @deprecated Presentation copy only; use usePlans() for anything numeric. */
export type Plan = PlanCopy & {
  /** @deprecated Read `usePlans().byCode(code)?.seats_included`. Bridged to the live plan cache, never a literal. */
  readonly seatsIncluded?: number;
};

/**
 * @deprecated Presentation copy only; use usePlans() for anything numeric.
 *
 * `seatsIncluded` survives on these entries for callers not yet moved to
 * usePlans(): it is a getter over the live /plans cache, so it states the
 * plan table's number (or nothing, before the table has loaded) — never a
 * second copy of it.
 */
export const PLANS: Plan[] = Object.values(PLAN_COPY).map((copy) =>
  Object.defineProperty({ ...copy }, "seatsIncluded", {
    get: () => cachedPlan(copy.code)?.seats_included,
    enumerable: false,
  }),
);
/** @deprecated Use planCopy(). */
export const planByCode = planCopy;

/** Renders a price or returns null for the caller's error branch — never zero-fills. */
export function formatPrice(agorot: number | null | undefined, locale: Locale = "he"): string | null {
  if (agorot === null || agorot === undefined || !Number.isFinite(agorot)) return null;
  const shekels = agorot / 100;
  const text = `${Number.isInteger(shekels) ? shekels : shekels.toFixed(2)}`;
  return locale === "he" ? `${text}₪` : `₪${text}`;
}
