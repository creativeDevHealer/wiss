"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { CycleToggle, PlanCards, usePlanOffer } from "@/components/billing/PlanCards";
import { planName } from "@/lib/plans";
import { usePlans, type Cycle } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { useStore } from "@/lib/store";

/**
 * Pricing — screenshots 40 (annual) and 41 (monthly). FR-BIL-010, FR-BIL-011.
 *
 * The cards and the cycle toggle are components/billing/PlanCards, shared with
 * the upgrade dialog so the two cannot drift apart; it documents what each card
 * reads from the live plan row and how a missing price blocks checkout.
 *
 * The trial ("התנסות") is where a workspace starts and where it returns when a
 * subscription ends. It is named in the "current plan" line, never offered as
 * a card: it is free, and checkout refuses a free plan.
 */

export default function PricingPage() {
  const t = useT();
  const { user, signedIn } = useStore();
  const { plans } = usePlans();
  const [cycle, setCycle] = useState<Cycle>("annual");
  const { trialEligible, hasLiveSubscription } = usePlanOffer(true);
  const [cancelled, setCancelled] = useState(false);
  // Opened from the billing tab (?from=billing): back goes there, not home.
  const [fromBilling, setFromBilling] = useState(false);

  useEffect(() => {
    try {
      const query = new URLSearchParams(window.location.search);
      setCancelled(query.get("checkout") === "cancelled");
      setFromBilling(query.get("from") === "billing");
    } catch {
      /* no query string access */
    }
  }, []);

  const current = signedIn ? user.plan : null;
  const back = fromBilling
    ? { href: "/settings?tab=billing", label: t("plat.common.backToBilling") }
    : { href: "/dashboard", label: t("plat.common.backToDashboard") };
  const currentName = current ? planName(current, plans?.find((p) => p.code === current)?.display_name, t.locale) : null;

  return (
    <div className="bg-clouds-pricing min-h-dvh">
      <div className="mx-auto max-w-[76rem] px-6 py-8">
        <div className="flex justify-start">
          <Link
            href={back.href}
            className="inline-flex items-center gap-1.5 rounded text-[0.875rem] text-[var(--ink-2)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <ArrowLeft size={15} className="rtl:rotate-180" />
            {back.label}
          </Link>
        </div>

        <main id="main" className="pt-10">
          <h1 className="text-center text-[1.75rem] font-extrabold leading-9 tracking-tight text-[var(--ink)]">
            {t("plat.pricing.heading")}
          </h1>
          {currentName ? (
            <p className="mt-2 text-center text-[0.9375rem] text-[var(--muted)]">
              {t.rich("plat.pricing.currentPlan", {
                plan: (
                  <strong className="font-bold text-[var(--ink)]">
                    <bdi>{currentName}</bdi>
                  </strong>
                ),
              })}
            </p>
          ) : null}

          {cancelled ? (
            <p role="status" className="mx-auto mt-4 max-w-xl rounded-lg bg-[var(--sunken)] px-4 py-2.5 text-center text-[0.875rem] text-[var(--ink-2)]">
              {t("plat.pricing.cancelled")}
            </p>
          ) : null}

          <CycleToggle cycle={cycle} onChange={setCycle} className="mt-6" />

          <PlanCards
            className="mt-8"
            cycle={cycle}
            current={current}
            trialEligible={trialEligible}
            hasLiveSubscription={hasLiveSubscription}
          />

          <div className="mt-10 flex justify-center pb-12">
            <Link
              href={back.href}
              className="rounded text-[0.875rem] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              {back.label}
            </Link>
          </div>
        </main>
      </div>
    </div>
  );
}
