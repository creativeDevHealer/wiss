"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Check, FileText, Sparkles, TriangleAlert, Zap } from "@/components/icons";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { planCopy, planHighlights, type PlanAccent } from "@/lib/plans";
import {
  annualSaving,
  bestAnnualSaving,
  formatAgorot,
  hasFeature,
  planPrice,
  usePlans,
  type LivePlan,
} from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { useStore } from "@/lib/store";
import type { Cycle } from "./shared";

/**
 * The upgrade dialog. FR-BIL-011, FR-BIL-010.
 *
 * Live plans only (usePlans): Basic, Pro and Business, with the pricing page's
 * lines, prices and calls to action (screenshots 40/41); a missing price is an
 * error that blocks the choice. The trial is where a workspace already is, so
 * it is not offered. Choosing a plan goes to /checkout, which states the exact
 * charge and takes the terms before anything is charged — the dialog used to
 * call the checkout endpoint directly, without the terms, and so could never
 * succeed.
 */

const ICON: Record<PlanAccent, React.ReactNode> = {
  slate: <Sparkles size={17} variant="Bold" />,
  sky: <FileText size={17} variant="Bold" />,
  brand: <Zap size={17} variant="Bold" />,
  amber: <Briefcase size={17} variant="Bold" />,
};

export function PaywallModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { user } = useStore();
  const { plans, loading, error, reload } = usePlans();
  const [cycle, setCycle] = useState<Cycle>("monthly");
  const panelRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  const cards = plans?.filter((p) => !p.is_free) ?? null;
  const best = cards ? bestAnnualSaving(cards) : null;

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
        className="relative w-full max-w-[56rem] rounded-2xl bg-[var(--surface)] px-6 py-7 shadow-[var(--shadow-pop)] outline-none animate-pop-in sm:px-7"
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

        <div
          role="radiogroup"
          aria-label={t("plat.cycle.label")}
          className="mx-auto mt-4 flex w-fit items-center gap-1 rounded-xl border border-[var(--line)] bg-[var(--sunken)] p-1"
        >
          <CycleButton active={cycle === "monthly"} onClick={() => setCycle("monthly")}>
            {t("plat.cycle.monthly")}
          </CycleButton>
          <CycleButton active={cycle === "annual"} onClick={() => setCycle("annual")}>
            {t("plat.cycle.annual")}
            {best ? (
              <span className="rounded bg-[var(--tint-brand-strong)] px-2 py-0.5 text-[0.6875rem] text-[var(--accent-brand-strong)]">
                {t.rich("plat.paywall.upTo", { percent: <bdi>{best}%</bdi> })}
              </span>
            ) : null}
          </CycleButton>
        </div>

        {error ? (
          <div
            role="alert"
            className="mt-5 flex flex-col items-center gap-3 rounded-xl bg-[var(--color-danger-soft)] px-4 py-4 text-center text-[0.875rem] leading-6 text-[var(--color-danger)]"
          >
            <TriangleAlert size={18} />
            {t("plat.plans.unavailable")}
            <Button size="sm" variant="secondary" onClick={reload}>
              {t("plat.common.tryAgain")}
            </Button>
          </div>
        ) : loading || !cards ? (
          <div className="mt-4 grid gap-3 md:grid-cols-3" aria-busy="true" aria-label={t("plat.plans.loading")}>
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-3 rounded-xl border border-[var(--line)] p-5">
                <Skeleton w="50%" h={16} />
                <Skeleton w="40%" h={28} />
                <Skeleton w="100%" h={120} r={10} />
                <Skeleton w="100%" h={44} r={12} />
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {cards.map((plan) => (
              <PaywallPlanCard
                key={plan.code}
                plan={plan}
                cycle={cycle}
                current={user.plan === plan.code}
                onChoose={() => {
                  onClose();
                  router.push(`/checkout?plan=${encodeURIComponent(plan.code)}&interval=${cycle}`);
                }}
              />
            ))}
          </div>
        )}
      </div>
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
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-4 text-[0.8125rem] font-bold transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
        active
          ? "bg-[var(--surface)] text-[var(--ink)] shadow-[0_1px_3px_rgba(15,23,42,0.12)]"
          : "text-[var(--muted)] hover:text-[var(--ink)]"
      }`}
    >
      {children}
    </button>
  );
}

function PaywallPlanCard({
  plan,
  cycle,
  current,
  onChoose,
}: {
  plan: LivePlan;
  cycle: Cycle;
  current: boolean;
  onChoose: () => void;
}) {
  const t = useT();
  const copy = planCopy(plan.code, t.locale);
  const perMonth = planPrice(plan, cycle);
  const saving = cycle === "annual" ? annualSaving(plan) : null;

  return (
    <section
      aria-labelledby={`paywall-${plan.code}`}
      className="flex flex-col rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] p-5"
    >
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--sunken)] text-[var(--accent-brand)]">
          {ICON[copy?.accent ?? "slate"]}
        </span>
        <div className="min-w-0">
          <h3 id={`paywall-${plan.code}`} className="text-[1rem] font-extrabold text-[var(--ink)]">
            <bdi>{plan.display_name}</bdi>
          </h3>
          {copy ? <p className="text-[0.75rem] text-[var(--muted)]">{copy.tagline}</p> : null}
        </div>
      </div>

      <div className="mt-5 min-h-[3.75rem]">
        {perMonth === null ? (
          <p role="alert" className="flex items-start gap-1.5 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" />
            {t("plat.paywall.priceError")}
          </p>
        ) : (
          <>
            <div className="flex items-baseline gap-1.5">
              <span className="text-[1.75rem] font-extrabold leading-none text-[var(--ink)]">
                <bdi>{formatAgorot(perMonth, t.locale)}</bdi>
              </span>
              <span className="text-[0.8125rem] text-[var(--muted)]">
                {t(hasFeature(plan, "workspace") ? "plat.pricing.perMonthTeam" : "plat.pricing.perMonth")}
              </span>
            </div>
            {saving ? (
              <p className="mt-1 text-[0.75rem] text-[var(--accent-brand)]">
                {t.rich("plat.paywall.savingYear", {
                  saving: <bdi>{formatAgorot(saving.agorotPerYear, t.locale)}</bdi>,
                  percent: <bdi>{saving.percent}%</bdi>,
                })}
              </p>
            ) : null}
          </>
        )}
      </div>

      <ul className="mt-4 flex-1 space-y-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
        {planHighlights(plan, t.locale).map((line) => (
          <li key={line} className="flex items-start gap-2">
            <Check size={15} variant="Bold" className="mt-0.5 shrink-0 text-[var(--color-brand-400)]" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
      {plan.overage_cents_hour > 0 ? (
        <p className="mt-3 text-[0.75rem] text-[var(--muted)]">
          {t.rich("plat.pricing.overage", { price: <bdi>{formatAgorot(plan.overage_cents_hour, t.locale)}</bdi> })}
        </p>
      ) : null}

      <Button
        size="lg"
        block
        variant={current ? "secondary" : "primary"}
        disabled={current || perMonth === null}
        onClick={onChoose}
        className="mt-6"
      >
        {current
          ? t("plat.paywall.current")
          : plan.trial_days
            ? plan.trial_days === 7
              ? t("plat.pricing.startWeekFree")
              : t("plat.pricing.startTrial", { days: plan.trial_days })
            : (copy?.cta ?? plan.display_name)}
      </Button>
    </section>
  );
}
