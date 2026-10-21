"use client";

import { billingCycleFromQuery } from "@/lib/billing-cycle";

import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { PlanCheckout, PlanCheckoutSkeleton, type PlanCheckoutDone } from "@/components/billing/PlanCheckout";
import { PageHeader } from "@/components/shell/PageHeader";
import { ButtonLink } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";

/**
 * Checkout as a page. Spec §14, FR-BIL-010, -011, -013, -014, -016.
 *
 * Every plan button in the application opens the payment dialog over the
 * screen it is on (lib/checkout.ts); this page is the deep link — a link in an
 * email, the server's `next` after onboarding, a URL typed in — and renders the
 * same PlanCheckout as the dialog, with the plan's inclusions added. What it
 * shows and why is documented there.
 */

export default function CheckoutPage() {
  // useSearchParams needs a boundary, or the page cannot prerender.
  return (
    <Suspense fallback={<Frame><PlanCheckoutSkeleton /></Frame>}>
      <Checkout />
    </Suspense>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.checkout.title")} backHref="/pricing" />
      <main id="main" className="mx-auto max-w-xl px-4 py-8 sm:px-6">
        <div className="surface p-4 sm:p-7">{children}</div>
      </main>
    </>
  );
}

function Checkout() {
  const t = useT();
  const params = useSearchParams();
  const code = params.get("plan") ?? "";
  const interval = billingCycleFromQuery(params.get("interval"));
  const [changed, setChanged] = useState<string | null>(null);

  if (changed) {
    return (
      <Frame>
        <div role="status" className="space-y-4">
          <p className="text-[1rem] font-bold text-[var(--ink)]">
            {t.rich("plat.checkout.changedTitle", { plan: <bdi>{changed}</bdi> })}
          </p>
          <p className="text-[0.875rem] leading-6 text-[var(--muted)]">{t("plat.checkout.changedBody")}</p>
          <ButtonLink href="/settings?tab=billing">{t("plat.common.toBillingSettings")}</ButtonLink>
        </div>
      </Frame>
    );
  }

  return (
    <Frame>
      <PlanCheckout
        plan={code}
        interval={interval}
        variant="page"
        returnUrl="/settings?tab=billing&checkout=success"
        onDone={(done: PlanCheckoutDone) => {
          // Paid: the billing page says so and reloads as the webhook lands.
          if (done.kind === "paid") window.location.assign("/settings?tab=billing&checkout=success");
          else setChanged(done.planName);
        }}
      />
    </Frame>
  );
}
