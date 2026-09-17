"use client";

import { useEffect, useId, useState } from "react";
import { Briefcase, Check, FileText, TriangleAlert, Zap } from "@/components/icons";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { planCopy, planHighlights, type PlanAccent } from "@/lib/plans";
import {
  annualSaving,
  bestAnnualSaving,
  formatAgorot,
  hasFeature,
  planPrice,
  usePlans,
  type Cycle,
  type LivePlan,
} from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";

/**
 * The plan cards and billing-cycle toggle of screenshots 40 (annual) and 41
 * (monthly). FR-BIL-010, FR-BIL-011, FR-BIL-016.
 *
 * One component for /pricing and the upgrade dialog, so the two cannot drift
 * apart. Basic, Pro and Business, each rendered from GET /plans through
 * usePlans(): the price, the struck-out monthly price and the annual saving,
 * the hours, session length, seats and over-quota rate on each card are the
 * plan row's — the row enforcement reads. A plan whose price did not resolve
 * renders an explicit error and its checkout is blocked; if the plan table
 * cannot be read, that is said instead and no cards are shown at all.
 *
 * The trial ("התנסות") is where a workspace starts and where it returns when a
 * subscription ends. It is never offered as a card: it is free, and checkout
 * refuses a free plan.
 */

type CardAccent = Exclude<PlanAccent, "slate">;

/**
 * Per-plan accent, as in 40.jpg: a coloured top edge, a tint across the whole
 * card, the glyph in a soft badge, matching checks and saving line — Basic sky,
 * Pro brand blue with a full ring, Business warm. `color-mix` keeps the tints
 * derived from the accent so they follow the theme instead of being written twice.
 */
const ACCENTS: Record<
  CardAccent,
  { card: string; badge: string; icon: React.ReactNode; check: string; saving: string; cta: "sky" | "primary" | "amber" }
> = {
  sky: {
    card: "border-[var(--line)] border-t-[#7fc4f0] bg-[color-mix(in_oklab,#7fc4f0_7%,var(--sunken))]",
    badge: "bg-[color-mix(in_oklab,#7fc4f0_22%,var(--surface))] text-[var(--muted)]",
    icon: <FileText size={13} variant="Bold" />,
    check: "text-[color-mix(in_oklab,#3d8fd0_38%,var(--surface))]",
    saving: "text-[var(--accent-brand)]",
    cta: "sky",
  },
  brand: {
    card: "border-[var(--color-brand-400)] border-t-[var(--color-brand-500)] bg-[color-mix(in_oklab,var(--color-brand-500)_4%,var(--sunken))] shadow-[0_0_0_3px_var(--tint-brand-strong)]",
    badge: "bg-[color-mix(in_oklab,var(--color-brand-500)_18%,var(--surface))] text-[var(--accent-brand)]",
    icon: <Zap size={13} variant="Bold" />,
    check: "text-[color-mix(in_oklab,var(--color-brand-500)_45%,var(--surface))]",
    saving: "text-[var(--accent-brand)]",
    cta: "primary",
  },
  amber: {
    card: "border-[color-mix(in_oklab,var(--color-amber-cta)_45%,transparent)] border-t-[var(--color-amber-cta)] bg-[color-mix(in_oklab,var(--color-amber-cta)_5%,var(--sunken))]",
    badge: "bg-[color-mix(in_oklab,var(--color-amber-cta)_22%,var(--surface))] text-[var(--color-amber-cta)]",
    icon: <Briefcase size={13} variant="Bold" />,
    check: "text-[color-mix(in_oklab,var(--color-amber-cta)_45%,var(--surface))]",
    saving: "text-[var(--color-amber-cta)]",
    cta: "amber",
  },
};

interface SubscriptionInfo {
  trial_eligible: boolean;
  subscription: { status: string } | null;
}

/**
 * Whether the workspace can still start the card-gated trial (FR-BIL-016), and
 * whether it already pays. Read from GET /billing/subscription while `enabled`
 * — the dialog passes its `open`, so a closed dialog asks nothing. Signed out,
 * the trial is on offer: registering is how one gets it.
 */
export function usePlanOffer(enabled: boolean): { trialEligible: boolean; hasLiveSubscription: boolean } {
  const { signedIn, ready } = useStore();
  const [sub, setSub] = useState<SubscriptionInfo | null>(null);

  useEffect(() => {
    if (!enabled || !signedIn) return;
    let live = true;
    api<SubscriptionInfo>("/billing/subscription")
      .then((r) => live && setSub(r))
      .catch(() => live && setSub(null));
    return () => {
      live = false;
    };
  }, [enabled, signedIn]);

  return {
    trialEligible: signedIn && ready ? (sub ? sub.trial_eligible : false) : !signedIn,
    hasLiveSubscription: !!sub?.subscription && ["active", "trialing", "past_due"].includes(sub.subscription.status),
  };
}

/**
 * "שנתי · עד N% הנחה" and "חודשי", as in 40/41: the chosen cycle filled brand
 * blue. The saving is the best one the live plans actually give (FR-BIL-010) —
 * it was a fixed "חודשיים חינם", which no price schedule had made true.
 */
export function CycleToggle({
  cycle,
  onChange,
  className = "",
}: {
  cycle: Cycle;
  onChange: (cycle: Cycle) => void;
  className?: string;
}) {
  const t = useT();
  const { plans } = usePlans();
  const best = plans ? bestAnnualSaving(plans.filter((p) => !p.is_free)) : null;
  return (
    <div role="radiogroup" aria-label={t("plat.cycle.label")} className={`flex items-center justify-center gap-2 ${className}`}>
      <CycleButton active={cycle === "annual"} onClick={() => onChange("annual")}>
        {t("plat.cycle.annual")}
        {best ? (
          <span className="text-[0.75rem] font-medium opacity-80">
            {t("plat.pricing.cycleSavingUpTo", { percent: best })}
          </span>
        ) : null}
      </CycleButton>
      <CycleButton active={cycle === "monthly"} onClick={() => onChange("monthly")}>
        {t("plat.cycle.monthly")}
      </CycleButton>
    </div>
  );
}

function CycleButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onClick}
      className={`inline-flex h-10 items-center gap-1.5 rounded-xl border px-4 text-[0.875rem] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] ${
        active
          ? "border-[var(--color-brand-600)] bg-[var(--color-brand-600)] text-white"
          : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
      }`}
    >
      {children}
    </button>
  );
}

interface PlanCardOptions {
  cycle: Cycle;
  trialEligible: boolean;
  hasLiveSubscription: boolean;
  /** The card titles' level: 2 under a page's h1, 3 under a dialog's h2. */
  headingLevel?: 2 | 3;
  /**
   * Without it the call to action is a link to checkout. With it, a button that
   * hands the same checkout URL over — the dialog closes itself before it goes.
   */
  onChoose?: (href: string) => void;
}

/**
 * The paid plans from usePlans(), or the plans-unavailable error, or their
 * skeleton. `className` places the block (its top margin also clears Pro's
 * "הכי פופולרי" tab, which sits above the card).
 */
export function PlanCards({
  current,
  className = "",
  ...options
}: PlanCardOptions & {
  /** The workspace's plan code, or null when signed out. */
  current: string | null;
  className?: string;
}) {
  const t = useT();
  const { plans, loading, error, reload } = usePlans();
  // The trial (and the hidden legacy Free) are not cards: they are not bought.
  const cards = plans?.filter((p) => !p.is_free) ?? null;

  if (error) {
    return (
      <div
        role="alert"
        className={`mx-auto flex max-w-xl flex-col items-center gap-3 rounded-xl bg-[var(--color-danger-soft)] px-5 py-4 text-center text-[0.875rem] leading-6 text-[var(--color-danger)] ${className}`}
      >
        <TriangleAlert size={18} />
        {t("plat.plans.unavailable")}
        <Button size="sm" variant="secondary" onClick={reload}>
          {t("plat.common.tryAgain")}
        </Button>
      </div>
    );
  }

  if (loading || !cards) {
    return (
      <div className={`grid gap-5 md:grid-cols-3 ${className}`} aria-busy="true" aria-label={t("plat.plans.loading")}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="surface space-y-3 p-6">
            <Skeleton w="40%" h={20} />
            <Skeleton w="60%" h={12} />
            <Skeleton w="50%" h={30} />
            <Skeleton w="100%" h={150} r={10} />
            <Skeleton w="100%" h={48} r={12} />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className={`grid gap-5 md:grid-cols-3 ${className}`}>
      {cards.map((p) => (
        <PlanCard key={p.code} plan={p} current={current === p.code} {...options} />
      ))}
    </div>
  );
}

function PlanCard({
  plan,
  cycle,
  current,
  trialEligible,
  hasLiveSubscription,
  headingLevel = 2,
  onChoose,
}: PlanCardOptions & {
  plan: LivePlan;
  current: boolean;
}) {
  const t = useT();
  // /pricing and the dialog can be on screen together; ids must not collide.
  const headingId = useId();
  const Heading = headingLevel === 3 ? "h3" : "h2";
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const copy = planCopy(plan.code, t.locale);
  const accentKey: CardAccent = copy && copy.accent !== "slate" ? copy.accent : "sky";
  const a = ACCENTS[accentKey];
  const perMonth = planPrice(plan, cycle);
  const monthly = planPrice(plan, "monthly");
  // FR-BIL-010: the annual saving from the live prices, never a fixed label.
  const saving = cycle === "annual" ? annualSaving(plan) : null;
  const monthsFree = saving && monthly ? Math.floor(saving.agorotPerYear / monthly) : 0;
  // A card-gated trial only where the workspace can still have one (FR-BIL-016).
  const trialDays = plan.trial_days && trialEligible && !hasLiveSubscription ? plan.trial_days : null;
  const pooled = hasFeature(plan, "workspace");

  let savingText: string | null = null;
  if (saving) {
    savingText =
      copy?.savingAsMonths && monthsFree >= 1
        ? monthsFree === 1
          ? t("plat.pricing.oneMonthFree")
          : monthsFree === 2
            ? t("plat.pricing.twoMonthsFree")
            : t("plat.pricing.monthsFree", { n: monthsFree })
        : t("plat.pricing.savingYear", { saving: money(saving.agorotPerYear) ?? "" });
  }

  let action: React.ReactNode;
  if (current) {
    action = (
      <Button block size="lg" variant="secondary" disabled>
        {t("plat.pricing.yourCurrentPlan")}
      </Button>
    );
  } else if (perMonth === null) {
    action = (
      <Button block size="lg" disabled>
        {t("plat.pricing.cantBuy")}
      </Button>
    );
  } else {
    const href = `/checkout?plan=${encodeURIComponent(plan.code)}&interval=${cycle}`;
    const label = trialDays
      ? trialDays === 7
        ? t("plat.pricing.startWeekFree")
        : t("plat.pricing.startTrial", { days: trialDays })
      : (copy?.cta ?? plan.display_name);
    action = onChoose ? (
      <Button block size="lg" variant={a.cta} onClick={() => onChoose(href)}>
        {label}
      </Button>
    ) : (
      <ButtonLink block size="lg" variant={a.cta} href={href}>
        {label}
      </ButtonLink>
    );
  }

  return (
    <section aria-labelledby={headingId} className={`relative flex flex-col rounded-xl border border-t-4 ${a.card}`}>
      {copy?.popular ? (
        <span className="absolute bottom-[calc(100%-4px)] start-4 rounded-t-md bg-[var(--color-brand-600)] px-2.5 py-0.5 text-[0.6875rem] font-bold text-white">
          {t("plat.pricing.popular")}
        </span>
      ) : null}

      <div className="flex flex-1 flex-col px-6 pb-6 pt-6">
        <div className="flex items-center gap-2">
          <span className={`grid size-6 shrink-0 place-items-center rounded-full ${a.badge}`}>{a.icon}</span>
          <Heading id={headingId} className="text-[1.25rem] font-extrabold text-[var(--ink)]">
            <bdi>{plan.display_name}</bdi>
          </Heading>
        </div>
        {copy ? <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">{copy.tagline}</p> : null}

        <div className="mt-6">
          {/* FR-BIL-011: a missing price renders an error and blocks checkout.
              It must never fall back to 0, a dash, or a hidden card. */}
          {perMonth === null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2.5 text-[0.8125rem] leading-5 text-[var(--color-danger)]"
            >
              <TriangleAlert size={15} className="mt-0.5 shrink-0" />
              {t("plat.pricing.priceError")}
            </div>
          ) : (
            <>
              <div className="flex items-baseline gap-1.5">
                <span className="text-[2rem] font-extrabold leading-none text-[var(--ink)]">
                  <bdi>{money(perMonth)}</bdi>
                </span>
                <span className="text-[0.875rem] text-[var(--muted)]">
                  {t(pooled ? "plat.pricing.perMonthTeam" : "plat.pricing.perMonth")}
                </span>
              </div>
              {savingText && monthly !== null ? (
                <p className="mt-2 flex flex-wrap items-baseline gap-x-2 text-[0.75rem] leading-5">
                  <span className="text-[var(--muted)] line-through">
                    <bdi>{t("plat.pricing.struckMonthly", { price: money(monthly) ?? "" })}</bdi>
                  </span>
                  <span className={a.saving}>{savingText}</span>
                </p>
              ) : null}
            </>
          )}
        </div>

        <ul className="mt-5 space-y-2" aria-label={t("plat.pricing.includedIn", { plan: plan.display_name })}>
          {planHighlights(plan, t.locale).map((line) => (
            <li key={line} className="flex items-start gap-2 text-[0.875rem] leading-5 text-[var(--ink)]">
              <Check size={15} variant="Bold" className={`mt-0.5 shrink-0 ${a.check}`} />
              {line}
            </li>
          ))}
        </ul>

        {plan.overage_cents_hour > 0 ? (
          <p className="mt-3 text-[0.75rem] text-[var(--muted)]">
            {t.rich("plat.pricing.overage", { price: <bdi>{money(plan.overage_cents_hour)}</bdi> })}
          </p>
        ) : null}

        <div className="mt-auto pt-7">
          {action}
          {trialDays && !current && perMonth !== null ? (
            <p className="mt-2 text-center text-[0.75rem] text-[var(--muted)]">
              {trialDays === 7
                ? t("plat.pricing.weekFreeNote")
                : t("plat.pricing.trialNote", { days: trialDays })}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
