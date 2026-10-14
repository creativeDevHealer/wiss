"use client";

import { useEffect, useId, useState } from "react";
import { Briefcase, Check, Crown, FileText, TriangleAlert, Zap } from "@/components/icons";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import {
  ENTERPRISE_YEARLY_PER_MONTH,
  freePlanLines,
  planCopy,
  planHighlights,
  planName,
  type PlanAccent,
} from "@/lib/plans";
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
import { checkoutTarget, openCheckout } from "@/lib/checkout";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";

/**
 * The plan cards and billing-cycle toggle of screenshots 40 (annual) and 41
 * (monthly). FR-BIL-010, FR-BIL-011, FR-BIL-016.
 *
 * One component for /pricing and the upgrade dialog, so the two cannot drift
 * apart — and the same four plans the landing page sells: Free, Pro, Business
 * and Enterprise. Free is the trial row, the tier every workspace starts on and
 * returns to when a subscription ends; it is never checked out (checkout refuses
 * a free plan), so its card offers registration or says it is the current plan.
 * Pro and Business are rendered from GET /plans through usePlans(): the price,
 * the struck-out monthly price and the annual saving, the hours, session length,
 * seats and over-quota rate on each card are the plan row's — the row
 * enforcement reads. A plan whose price did not resolve renders an explicit
 * error and its checkout is blocked; if the plan table cannot be read, that is
 * said instead and no cards are shown at all. Enterprise has no row: it is a
 * sales conversation, quoted once in lib/plans.ts.
 */

/**
 * Per-plan accent, as in 40.jpg: a coloured top edge, a tint across the whole
 * card, the glyph in a soft badge, matching checks and saving line — Free sky,
 * Pro brand blue with a full ring, Business warm, Enterprise ink. `color-mix`
 * keeps the tints derived from the accent so they follow the theme instead of
 * being written twice.
 */
const ACCENTS: Record<
  PlanAccent,
  {
    card: string;
    badge: string;
    icon: React.ReactNode;
    check: string;
    saving: string;
    cta: "sky" | "primary" | "amber" | "secondary";
  }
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
  slate: {
    card: "border-[var(--line-strong)] border-t-[var(--ink-2)] bg-[var(--sunken)]",
    badge: "bg-[color-mix(in_oklab,var(--ink)_10%,var(--surface))] text-[var(--ink-2)]",
    icon: <Crown size={13} variant="Bold" />,
    check: "text-[color-mix(in_oklab,var(--ink)_35%,var(--surface))]",
    saving: "text-[var(--muted)]",
    cta: "secondary",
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
   * Without it the call to action is a link — or, signed in, a plan's button
   * opens the payment dialog over this screen. With it, a button that hands
   * the same URL over — the upgrade dialog closes itself before it goes.
   */
  onChoose?: (href: string) => void;
}

/**
 * The grid sizes itself to the space it is given rather than to the window —
 * four across where the page or dialog is wide enough, two by two where it is
 * not — so the upgrade dialog and /pricing lay out alike. The row gap clears
 * Pro's "הכי פופולרי" tab, which sits above its card.
 */
const GRID = "grid gap-x-5 gap-y-9 @2xl:grid-cols-2 @5xl:grid-cols-4";

/**
 * Free, the paid plans from usePlans(), and Enterprise; or the
 * plans-unavailable error, or their skeleton. `className` places the block (its
 * top margin also clears Pro's tab).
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

  if (loading || !plans) {
    return (
      <div className={`@container ${className}`}>
        <div className={GRID} aria-busy="true" aria-label={t("plat.plans.loading")}>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="surface space-y-3 p-6">
              <Skeleton w="40%" h={20} />
              <Skeleton w="60%" h={12} />
              <Skeleton w="50%" h={30} />
              <Skeleton w="100%" h={150} r={10} />
              <Skeleton w="100%" h={48} r={12} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  // The trial row is Free. The hidden legacy rows (Basic, the old Free) are not
  // public and never reach this list.
  const free = plans.find((p) => p.code === "trial") ?? null;
  const paid = plans.filter((p) => !p.is_free);

  return (
    <div className={`@container ${className}`}>
      <div className={GRID}>
        {free ? <PlanCard plan={free} current={current === free.code} signedIn={current !== null} {...options} /> : null}
        {paid.map((p) => (
          <PlanCard key={p.code} plan={p} current={current === p.code} signedIn={current !== null} {...options} />
        ))}
        <EnterpriseCard headingLevel={options.headingLevel} onChoose={options.onChoose} />
      </div>
    </div>
  );
}

/**
 * The call to action as a link, or as a button handing its URL to onChoose.
 * A plan bought in place (`inPlace`, signed in) opens the payment dialog over
 * this screen instead of going to /checkout, which stays as the deep link.
 */
function CardAction({
  href,
  label,
  variant,
  onChoose,
  inPlace = false,
  switching = false,
}: {
  href: string;
  label: string;
  variant: "sky" | "primary" | "amber" | "secondary";
  onChoose?: (href: string) => void;
  inPlace?: boolean;
  /** The workspace already pays: the dialog opens on the plan switch. */
  switching?: boolean;
}) {
  const target = inPlace ? checkoutTarget(href) : null;
  return onChoose || target ? (
    <Button
      block
      size="lg"
      variant={variant}
      onClick={() => (onChoose ? onChoose(href) : target && openCheckout({ kind: "plan", ...target, switching }))}
    >
      {label}
    </Button>
  ) : (
    <ButtonLink block size="lg" variant={variant} href={href}>
      {label}
    </ButtonLink>
  );
}

/** One card's frame: accent, heading, price block, lines, footnote and action. */
function CardFrame({
  accent,
  popular = false,
  headingLevel = 2,
  name,
  tagline,
  price,
  lines,
  footnote,
  action,
  actionNote,
}: {
  accent: PlanAccent;
  popular?: boolean;
  headingLevel?: 2 | 3;
  name: string;
  tagline: string | null;
  price: React.ReactNode;
  lines: string[];
  footnote?: React.ReactNode;
  action: React.ReactNode;
  actionNote?: string | null;
}) {
  const t = useT();
  // /pricing and the dialog can be on screen together; ids must not collide.
  const headingId = useId();
  const Heading = headingLevel === 3 ? "h3" : "h2";
  const a = ACCENTS[accent];

  return (
    <section aria-labelledby={headingId} className={`relative flex flex-col rounded-xl border border-t-4 ${a.card}`}>
      {popular ? (
        <span className="absolute bottom-[calc(100%-4px)] start-4 rounded-t-md bg-[var(--color-brand-600)] px-2.5 py-0.5 text-[0.6875rem] font-bold text-white">
          {t("plat.pricing.popular")}
        </span>
      ) : null}

      <div className="flex flex-1 flex-col px-6 pb-6 pt-6">
        <div className="flex items-center gap-2">
          <span className={`grid size-6 shrink-0 place-items-center rounded-full ${a.badge}`}>{a.icon}</span>
          <Heading id={headingId} className="text-[1.25rem] font-extrabold text-[var(--ink)]">
            <bdi>{name}</bdi>
          </Heading>
        </div>
        {tagline ? <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">{tagline}</p> : null}

        <div className="mt-6">{price}</div>

        <ul className="mt-5 space-y-2" aria-label={t("plat.pricing.includedIn", { plan: name })}>
          {lines.map((line) => (
            <li key={line} className="flex items-start gap-2 text-[0.875rem] leading-5 text-[var(--ink)]">
              <Check size={15} variant="Bold" className={`mt-0.5 shrink-0 ${a.check}`} />
              {line}
            </li>
          ))}
        </ul>

        {footnote ? <p className="mt-3 text-[0.75rem] text-[var(--muted)]">{footnote}</p> : null}

        {action ? (
          <div className="mt-auto pt-7">
            {action}
            {actionNote ? <p className="mt-2 text-center text-[0.75rem] text-[var(--muted)]">{actionNote}</p> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** The figure and what it is per; under it, an optional smaller line. */
function PriceBlock({ figure, period, children }: { figure: string; period: string; children?: React.ReactNode }) {
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-[2rem] font-extrabold leading-none text-[var(--ink)]">
          <bdi>{figure}</bdi>
        </span>
        <span className="text-[0.875rem] text-[var(--muted)]">{period}</span>
      </div>
      {children}
    </>
  );
}

function PlanCard({
  plan,
  cycle,
  current,
  signedIn,
  trialEligible,
  hasLiveSubscription,
  headingLevel = 2,
  onChoose,
}: PlanCardOptions & {
  plan: LivePlan;
  current: boolean;
  signedIn: boolean;
}) {
  const t = useT();
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const copy = planCopy(plan.code, t.locale);
  // Free (the trial row) wears the sky accent; its "slate" is the sidebar's.
  const accent: PlanAccent = plan.is_free ? "sky" : copy && copy.accent !== "slate" ? copy.accent : "sky";
  const a = ACCENTS[accent];
  const name = planName(plan.code, plan.display_name, t.locale) ?? plan.display_name;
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

  let action: React.ReactNode = null;
  if (current) {
    action = (
      <Button block size="lg" variant="secondary" disabled>
        {t("plat.pricing.yourCurrentPlan")}
      </Button>
    );
  } else if (plan.is_free) {
    // Free is not bought. Signed out, it is where registering starts; a
    // workspace on a paid plan returns to it when the subscription ends, so
    // there is nothing to press.
    action = signedIn ? null : (
      <CardAction href="/register" label={copy?.cta ?? name} variant={a.cta} onChoose={onChoose} />
    );
  } else if (perMonth === null) {
    action = (
      <Button block size="lg" disabled>
        {t("plat.pricing.cantBuy")}
      </Button>
    );
  } else {
    const label = trialDays
      ? trialDays === 7
        ? t("plat.pricing.startWeekFree")
        : t("plat.pricing.startTrial", { days: trialDays })
      : (copy?.cta ?? name);
    action = (
      <CardAction
        href={`/checkout?plan=${encodeURIComponent(plan.code)}&interval=${cycle}`}
        label={label}
        variant={a.cta}
        onChoose={onChoose}
        inPlace={signedIn}
        switching={hasLiveSubscription}
      />
    );
  }

  return (
    <CardFrame
      accent={accent}
      popular={copy?.popular}
      headingLevel={headingLevel}
      name={name}
      tagline={copy?.tagline ?? null}
      price={
        /* FR-BIL-011: a missing price renders an error and blocks checkout.
           It must never fall back to 0, a dash, or a hidden card. */
        perMonth === null ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2.5 text-[0.8125rem] leading-5 text-[var(--color-danger)]"
          >
            <TriangleAlert size={15} className="mt-0.5 shrink-0" />
            {t("plat.pricing.priceError")}
          </div>
        ) : (
          <PriceBlock
            figure={money(perMonth) ?? ""}
            period={t(pooled ? "plat.pricing.perMonthTeam" : "plat.pricing.perMonth")}
          >
            {savingText && monthly !== null ? (
              <p className="mt-2 flex flex-wrap items-baseline gap-x-2 text-[0.75rem] leading-5">
                <span className="text-[var(--muted)] line-through">
                  <bdi>{t("plat.pricing.struckMonthly", { price: money(monthly) ?? "" })}</bdi>
                </span>
                <span className={a.saving}>{savingText}</span>
              </p>
            ) : null}
          </PriceBlock>
        )
      }
      lines={plan.is_free ? freePlanLines(plan, t.locale) : planHighlights(plan, t.locale)}
      footnote={
        plan.overage_cents_hour > 0
          ? t.rich("plat.pricing.overage", { price: <bdi>{money(plan.overage_cents_hour)}</bdi> })
          : null
      }
      action={action}
      actionNote={
        trialDays && !current && perMonth !== null
          ? trialDays === 7
            ? t("plat.pricing.weekFreeNote")
            : t("plat.pricing.trialNote", { days: trialDays })
          : null
      }
    />
  );
}

/** Enterprise: annual only, whichever cycle is shown, and bought by talking to us. */
function EnterpriseCard({ headingLevel, onChoose }: Pick<PlanCardOptions, "headingLevel" | "onChoose">) {
  const t = useT();
  const money = (agorot: number) => formatAgorot(agorot, t.locale) ?? "";
  return (
    <CardFrame
      accent="slate"
      headingLevel={headingLevel}
      name={t("plat.plans.enterprise.name")}
      tagline={t("plat.plans.enterprise.tagline")}
      price={
        <PriceBlock figure={money(ENTERPRISE_YEARLY_PER_MONTH)} period={t("plat.pricing.perMonthYearly")}>
          <p className="mt-2 text-[0.75rem] leading-5 text-[var(--muted)]">
            <bdi>{t("plat.pricing.yearTotal", { total: money(ENTERPRISE_YEARLY_PER_MONTH * 12) })}</bdi>
            {" · "}
            {t("plat.pricing.annualOnly")}
          </p>
        </PriceBlock>
      }
      lines={[
        t("plat.plans.enterprise.everythingIn", { plan: planName("business", null, t.locale) ?? "Business" }),
        t("plat.plans.enterprise.tailored"),
      ]}
      action={
        <CardAction
          href="/support"
          label={t("plat.plans.enterprise.cta")}
          variant={ACCENTS.slate.cta}
          onChoose={onChoose}
        />
      }
    />
  );
}
