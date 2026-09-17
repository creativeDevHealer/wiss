"use client";

import { useState } from "react";
import { LoadingRegion, Skeleton } from "@/components/ui/Skeleton";
import { featureLabel, planCopy, planHighlights, planName, type FeatureKey } from "@/lib/plans";
import { formatAgorot, hasFeature, planPrice, usePlans, type Cycle, type LivePlan } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { CheckMark, CtaLink } from "./Shared";

/**
 * The plans, drawn the way the reference draws them — a pill toggle over plain
 * cards, the price large, the list ticked, one button at the foot — and laid
 * out as the launch schedule sells them: Free, Pro, Business, Enterprise.
 *
 * Every figure a customer can buy comes from the live plan rows (usePlans), the
 * same numbers enforcement reads, so the landing cannot drift from what is
 * charged (C6; lib/plans.ts explains why a price written here would be a second
 * list). Free is the trial row — the tier every workspace starts on. The one
 * figure written below is Enterprise's, and ENTERPRISE_YEARLY_PER_MONTH says
 * why that is not a second list.
 *
 * A yearly price is never shown as though it were a monthly commitment: its
 * card names it "a month, billed yearly" and states the year's actual charge.
 *
 * The plans page keeps the application's own PlanCards — richer, and signed-in
 * aware. These are the same rows in the landing's clothes.
 */

/**
 * Enterprise is sold by conversation, not by checkout: it has no plan row and
 * nothing enforces or charges it. This is the owner's sales quote (17 September
 * 2026, annual only), shown so the ladder reads end to end. If Enterprise ever
 * becomes a plan a customer can buy, it belongs in app.plans and this goes.
 */
const ENTERPRISE_YEARLY_PER_MONTH = 11_900;

/** What the Free card lists, in reading order, wherever the row grants it. */
const FREE_FEATURES: FeatureKey[] = ["transcript", "summary", "chat", "auto_join", "cross_meeting"];

interface CardView {
  key: string;
  name: string;
  /** The large figure; null when a plan's price did not resolve. */
  price: string | null;
  /** Beside the figure: "/ חודש", or "לחודש בחיוב שנתי". */
  period: string | null;
  /** Under the figure: the year's real charge, or a plan's condition. */
  note: string | null;
  lines: string[];
  cta: { label: string; href: string };
  featured: boolean;
}

/**
 * The billing switch, to the reference's measurements: a 250x48 track on a
 * 4px inset, two 121x40 halves, monthly first. The white half is a single pill
 * that slides between them rather than two backgrounds swapping, so the change
 * reads as one movement.
 */
function Toggle({ cycle, onChange }: { cycle: Cycle; onChange: (c: Cycle) => void }) {
  const t = useT();
  const order = ["monthly", "annual"] as const;

  return (
    <div
      role="radiogroup"
      aria-label={t("plat.cycle.label")}
      className="relative mx-auto flex h-12 w-[250px] rounded-full bg-[var(--sunken)]/75 p-1"
    >
      {/* Moved with a transform, not an inset: logical inset properties do not
          interpolate here, so the pill jumped instead of travelling. Its width
          is exactly the distance it has to cover, so 100% lands it flush. */}
      <span
        aria-hidden
        className={`absolute inset-y-1 start-1 w-[calc(50%-4px)] rounded-full bg-[var(--surface)] shadow-[0_1px_2px_rgba(13,13,18,0.04),0_2px_6px_rgba(13,13,18,0.06)] transition-transform duration-300 ease-out motion-reduce:transition-none ${
          cycle === "monthly" ? "translate-x-0" : "translate-x-full rtl:-translate-x-full"
        }`}
      />
      {order.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={cycle === c}
          onClick={() => onChange(c)}
          className={`relative z-10 flex-1 rounded-full text-[1rem] transition-colors duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#4d6df2] ${
            cycle === c ? "text-[var(--landing-ink)]" : "text-[var(--muted)]"
          }`}
        >
          {t(c === "annual" ? "plat.cycle.annual" : "plat.cycle.monthly")}
        </button>
      ))}
    </div>
  );
}

function Card({ view }: { view: CardView }) {
  const t = useT();
  return (
    <li
      className={`flex flex-col rounded-[20px] p-6 sm:p-7 ${
        view.featured
          ? "bg-[var(--surface)] shadow-[0_24px_60px_-40px_rgba(15,23,42,0.5)]"
          : "bg-[color-mix(in_oklab,#cfe0f7_38%,var(--surface))]"
      }`}
    >
      <h3 className="text-[1.5rem] text-[var(--landing-ink)]">
        <bdi>{view.name}</bdi>
      </h3>

      <div className="mt-6 min-h-[4.5rem]">
        {view.price ? (
          /* The figure leads and the period trails it, so in Hebrew the price
             sits at the reading edge and the period falls to its left. */
          <p className="flex flex-wrap items-baseline justify-start gap-x-2">
            <span className="text-[2.5rem] leading-none text-[var(--landing-ink)]">
              <bdi>{view.price}</bdi>
            </span>
            {view.period ? <span className="text-[0.9375rem] text-[var(--landing-quiet)]">{view.period}</span> : null}
          </p>
        ) : (
          /* A plan whose price did not resolve says so rather than showing a zero. */
          <p className="text-[0.9375rem] text-[var(--landing-quiet)]">{t("plat.plans.unavailable")}</p>
        )}
        {view.note ? <p className="mt-2 text-[0.875rem] text-[var(--landing-quiet)]">{view.note}</p> : null}
      </div>

      <ul className="mt-6 flex flex-1 flex-col gap-3.5 border-t border-[var(--line)] pt-6">
        {view.lines.map((line) => (
          <li key={line} className="flex items-start gap-2.5 text-[0.9375rem] leading-6 text-[var(--landing-quiet)]">
            <CheckMark className="mt-0.5" />
            {line}
          </li>
        ))}
      </ul>

      <CtaLink href={view.cta.href} variant={view.featured ? "outline" : "solid"} className="mt-8 w-full">
        {view.cta.label}
      </CtaLink>
    </li>
  );
}

/** Free, then the plans a workspace can buy, then Enterprise. */
function useCardViews(plans: LivePlan[], cycle: Cycle): CardView[] {
  const t = useT();
  const money = (agorot: number | null) => formatAgorot(agorot, t.locale);
  const views: CardView[] = [];

  const free = plans.find((p) => p.code === "trial");
  if (free) {
    views.push({
      key: "free",
      name: t("landing.pricing.free.name"),
      price: money(0),
      period: null,
      note: t("landing.pricing.free.noCard"),
      lines: [
        ...(free.quota_meetings ? [t("plat.plans.meetingsPerMonth", { n: free.quota_meetings })] : []),
        ...FREE_FEATURES.filter((f) => hasFeature(free, f)).map((f) => featureLabel(f, t.locale)),
      ],
      cta: { label: t("landing.pricing.cta"), href: "/register" },
      featured: false,
    });
  }

  for (const plan of plans.filter((p) => !p.is_free)) {
    const perMonth = planPrice(plan, cycle);
    const yearly = cycle === "annual" && perMonth !== null;
    views.push({
      key: plan.code,
      name: planName(plan.code, plan.display_name, t.locale) ?? plan.code,
      price: money(perMonth),
      period: yearly ? t("landing.pricing.perMonthYearly") : t("plat.pricing.perMonth"),
      // Billed yearly means charged once for the year: say what that charge is.
      note: yearly ? t("landing.pricing.yearTotal", { total: money(perMonth * 12) ?? "" }) : null,
      lines: planHighlights(plan, t.locale),
      cta: { label: t("landing.pricing.cta"), href: "/register" },
      featured: planCopy(plan.code, t.locale)?.accent === "brand",
    });
  }

  views.push({
    key: "enterprise",
    name: t("landing.pricing.enterprise.name"),
    price: money(ENTERPRISE_YEARLY_PER_MONTH),
    // Annual only, whichever cycle the toggle shows.
    period: t("landing.pricing.perMonthYearly"),
    note: `${t("landing.pricing.yearTotal", { total: money(ENTERPRISE_YEARLY_PER_MONTH * 12) ?? "" })} · ${t(
      "landing.pricing.annualOnly",
    )}`,
    lines: [
      t("landing.pricing.enterprise.everythingIn", { plan: planName("business", null, t.locale) ?? "Business" }),
      t("landing.pricing.enterprise.tailored"),
    ],
    cta: { label: t("landing.pricing.enterprise.cta"), href: "/support" },
    featured: false,
  });

  return views;
}

function Cards({ plans, cycle }: { plans: LivePlan[]; cycle: Cycle }) {
  const views = useCardViews(plans, cycle);
  return (
    <ul className="mt-10 grid items-stretch gap-5 sm:grid-cols-2 lg:grid-cols-4">
      {views.map((view) => (
        <Card key={view.key} view={view} />
      ))}
    </ul>
  );
}

export function LandingPlans({ className = "" }: { className?: string }) {
  const t = useT();
  const [cycle, setCycle] = useState<Cycle>("monthly");
  const { plans, loading, error } = usePlans();

  return (
    <div className={className}>
      <Toggle cycle={cycle} onChange={setCycle} />

      {error ? (
        <p role="alert" className="mt-8 text-center text-[0.9375rem] text-[var(--color-danger)]">
          {t("plat.plans.unavailable")}
        </p>
      ) : loading || !plans ? (
        /* Card-shaped, card-sized, and inside a LoadingRegion — which fades in
           only after 150ms, so a fast answer never shows grey at all, and the
           wait is announced once rather than four times. */
        <LoadingRegion labelKey="plat.plans.loading" className="mt-10">
          <ul className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <li key={i}>
                <Skeleton h={560} r={20} />
              </li>
            ))}
          </ul>
        </LoadingRegion>
      ) : (
        <Cards plans={plans} cycle={cycle} />
      )}
    </div>
  );
}
