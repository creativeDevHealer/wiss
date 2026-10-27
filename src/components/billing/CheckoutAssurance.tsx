"use client";

import Link from "next/link";
import { Check, ShieldTick } from "@/components/icons";
import { useT } from "@/lib/i18n/client";

/** The refund promise on the offer pages (/pricing, onboarding's trial step); the dialogs leave it out. */
export function RefundAssurance({ className = "" }: { className?: string }) {
  const t = useT();
  return (
    <div className={`flex items-start gap-3 rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-4 text-start ${className}`}>
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--tint-brand)] text-[var(--accent-brand)]">
        <ShieldTick size={21} aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <p className="text-[0.875rem] font-bold leading-5 text-[var(--ink)]">{t("plat.checkout.assurance.title")}</p>
        <p className="mt-1 text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.assurance.body")}</p>
        <Link href="/terms#billing" target="_blank" className="mt-1 inline-block rounded text-[0.75rem] text-[var(--accent-brand)] underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2">
          {t("plat.checkout.assurance.terms")}
        </Link>
      </div>
    </div>
  );
}

export function TrialCancellationAssurance() {
  const t = useT();
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-[var(--tint-brand)] p-4 text-start">
      <Check size={21} className="mt-0.5 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
      <div>
        <p className="text-[0.875rem] font-bold leading-5 text-[var(--ink)]">{t("plat.checkout.promise.cancel")}</p>
        <p className="mt-1 text-[0.75rem] leading-5 text-[var(--ink-2)]">{t("plat.checkout.assurance.cancelBody")}</p>
      </div>
    </div>
  );
}

/** Short, factual answers to the questions that come before adding a card. */
export function CheckoutPromises({ trial }: { trial: boolean }) {
  const t = useT();
  const keys = trial
    ? ["noChargeTrial", "cancel", "reminder", "secure"] as const
    : ["cancel", "secure"] as const;
  return (
    <ul className="mb-4 space-y-2">
      {keys.map((key) => (
        <li key={key} className="flex items-start gap-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          <Check size={17} className="mt-0.5 shrink-0 text-[var(--accent-brand)]" aria-hidden="true" />
          <span>{t(`plat.checkout.promise.${key}`)}</span>
        </li>
      ))}
    </ul>
  );
}
