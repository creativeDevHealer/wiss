"use client";

import { useState } from "react";
import { LoadingRegion, Skeleton } from "@/components/ui/Skeleton";
import { planCopy, planHighlights, planName } from "@/lib/plans";
import { formatAgorot, planPrice, usePlans, type Cycle, type LivePlan } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { CheckMark, CtaLink } from "./Shared";

/**
 * The plans, drawn the way the reference draws them — a pill toggle over plain
 * cards, the price large, the list ticked, one button at the foot.
 *
 * What it does NOT do is write a price. The cards are the live plan rows
 * (usePlans), the same numbers enforcement reads, so the landing cannot drift
 * from what a customer is actually charged (C6, and see lib/plans.ts on why a
 * number written here would be a second list). The reference shows two plans;
 * this shows whatever the table holds, in the table's own order.
 *
 * The plans page keeps the application's own PlanCards — richer, and signed-in
 * aware. These are the same rows in the landing's clothes.
 */

/**
 * The billing switch, to the reference's measurements: a 250x48 track on a
 * 4px inset, two 121x40 halves, monthly first. The white half is a single pill
 * that slides between them rather than two backgrounds swapping, so the change
 * reads as one movement; `inset-inline-start` carries it, which puts it on the
 * correct side in either script.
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

function Card({ plan, cycle, featured }: { plan: LivePlan; cycle: Cycle; featured: boolean }) {
  const t = useT();
  const price = formatAgorot(planPrice(plan, cycle), t.locale);
  const name = planName(plan.code, plan.display_name, t.locale) ?? plan.code;

  return (
    <li
      className={`flex w-full max-w-[380px] flex-col rounded-[20px] p-6 sm:p-7 ${
        featured
          ? "bg-[var(--surface)] shadow-[0_24px_60px_-40px_rgba(15,23,42,0.5)]"
          : "bg-[color-mix(in_oklab,#cfe0f7_38%,var(--surface))]"
      }`}
    >
      <h3 className="text-[1.5rem] text-[var(--landing-ink)]">
        <bdi>{name}</bdi>
      </h3>

      <p className="mt-6 flex items-baseline justify-start gap-2">
        {price ? (
          /* The figure leads and the period trails it, so in Hebrew the price
             sits at the reading edge and "/ חודש" falls to its left. */
          <>
            <span className="text-[2.5rem] leading-none text-[var(--landing-ink)]">
              <bdi>{price}</bdi>
            </span>
            <span className="text-[0.9375rem] text-[var(--landing-quiet)]">{t("plat.pricing.perMonth")}</span>
          </>
        ) : (
          /* A plan whose price did not resolve says so rather than showing a zero. */
          <span className="text-[0.9375rem] text-[var(--landing-quiet)]">{t("plat.plans.unavailable")}</span>
        )}
      </p>

      <ul className="mt-7 flex flex-1 flex-col gap-3.5 border-t border-[var(--line)] pt-7">
        {planHighlights(plan, t.locale).map((line) => (
          <li key={line} className="flex items-start gap-2.5 text-[0.9375rem] leading-6 text-[var(--landing-quiet)]">
            <CheckMark className="mt-0.5" />
            {line}
          </li>
        ))}
      </ul>

      <CtaLink variant={featured ? "outline" : "solid"} className="mt-8 w-full">
        {t("landing.pricing.cta")}
      </CtaLink>
    </li>
  );
}

export function LandingPlans({ className = "" }: { className?: string }) {
  const t = useT();
  const [cycle, setCycle] = useState<Cycle>("monthly");
  const { plans, loading, error } = usePlans();
  const cards = plans?.filter((p) => !p.is_free) ?? null;

  return (
    <div className={className}>
      <Toggle cycle={cycle} onChange={setCycle} />

      {error ? (
        <p role="alert" className="mt-8 text-center text-[0.9375rem] text-[var(--color-danger)]">
          {t("plat.plans.unavailable")}
        </p>
      ) : loading || !cards ? (
        /* Card-shaped, card-sized, and inside a LoadingRegion — which fades in
           only after 150ms, so a fast answer never shows grey at all, and the
           wait is announced once rather than three times. */
        <LoadingRegion labelKey="plat.plans.loading" className="mt-10">
          <ul className="flex flex-wrap justify-center gap-5">
            {[0, 1, 2].map((i) => (
              <li key={i} className="w-full max-w-[380px]">
                <Skeleton h={612} r={20} />
              </li>
            ))}
          </ul>
        </LoadingRegion>
      ) : (
        <ul className="mt-10 flex flex-wrap items-stretch justify-center gap-5">
          {cards.map((plan) => (
            <Card
              key={plan.code}
              plan={plan}
              cycle={cycle}
              featured={planCopy(plan.code, t.locale)?.accent === "brand"}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
