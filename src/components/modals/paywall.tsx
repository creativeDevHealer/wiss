"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CycleToggle, PlanCards, usePlanOffer } from "@/components/billing/PlanCards";
import { useDialogBehaviour } from "@/components/ui/Modal";
import type { Cycle } from "@/lib/usePlans";
import { DEFAULT_BILLING_CYCLE } from "@/lib/billing-cycle";
import { useT } from "@/lib/i18n/client";
import { checkoutTarget, openCheckout } from "@/lib/checkout";
import { useStore } from "@/lib/store";
import { RefundAssurance } from "@/components/billing/CheckoutAssurance";

/**
 * The upgrade dialog. FR-BIL-011, FR-BIL-010, FR-BIL-016.
 *
 * Its own header and close button over the pricing page's cards and cycle
 * toggle (components/billing/PlanCards, screenshots 40/41) — the same
 * component, so the dialog and /pricing cannot drift apart. Live plans only
 * (usePlans); a missing price is an error that blocks the choice. The 7-day
 * Pro trial is offered only while the workspace is eligible for it, read from
 * /billing/subscription when the dialog opens. Choosing a plan closes this
 * dialog and opens the payment dialog in its place (lib/checkout.ts), which
 * states the exact charge (or the plan change, for a workspace already paying)
 * and takes the terms before anything is charged. Enterprise goes to support.
 */

export function PaywallModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { user } = useStore();
  const [cycle, setCycle] = useState<Cycle>(DEFAULT_BILLING_CYCLE);
  const { trialEligible, hasLiveSubscription } = usePlanOffer(open);
  const panelRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4 animate-fade-in"
      style={{ background: "var(--overlay)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="paywall-title"
        tabIndex={-1}
        className="relative m-auto w-full max-w-[76rem] rounded-2xl bg-[var(--surface)] px-6 py-7 shadow-[var(--shadow-pop)] outline-none animate-pop-in sm:px-8"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="absolute end-5 top-5 grid size-6 place-items-center rounded-full bg-[var(--sunken)] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
        >
          <span aria-hidden className="text-[1rem] leading-none">
            ×
          </span>
        </button>

        <div className="text-center">
          <h2 id="paywall-title" className="text-[1.25rem] font-extrabold text-[var(--ink)]">
            {t("plat.paywall.title")}
          </h2>
          <p className="mt-1 text-[0.875rem] font-medium text-[var(--muted)]">
            {t("plat.paywall.allInclude")} {t("plat.plans.quotaReset")}
          </p>
        </div>

        <CycleToggle cycle={cycle} onChange={setCycle} className="mt-5" />

        <PlanCards
          className="mt-8"
          headingLevel={3}
          cycle={cycle}
          current={user.plan}
          trialEligible={trialEligible}
          hasLiveSubscription={hasLiveSubscription}
          onChoose={(href) => {
            onClose();
            const target = checkoutTarget(href);
            if (target) openCheckout({ kind: "plan", ...target, switching: hasLiveSubscription });
            else router.push(href);
          }}
        />
        {!hasLiveSubscription ? <RefundAssurance className="mx-auto mt-6 max-w-xl" /> : null}
      </div>
    </div>
  );
}
