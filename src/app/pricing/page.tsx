"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft, Briefcase, Check, FileText, Sparkles, TriangleAlert, Zap } from "@/components/icons";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { featureLabel, planCopy, type FeatureKey, type PlanAccent } from "@/lib/plans";
import {
  annualSaving,
  bestAnnualSaving,
  formatAgorot,
  formatHours,
  formatSessionLength,
  hasFeature,
  normalisePlanCode,
  planPrice,
  usePlans,
  type Cycle,
  type LivePlan,
} from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";

/**
 * Pricing. FR-BIL-010, FR-BIL-011, FR-BIL-002, FR-BIL-003, FR-ONB-013.
 *
 * Every number on this page — price, annual saving, hours, session length,
 * seats, extra-seat and top-up prices — is rendered from GET /plans through
 * usePlans(): the row enforcement reads. A plan whose price did not resolve
 * renders an explicit error and its checkout is blocked; if the plan table
 * itself cannot be read, the page says so and shows no cards at all.
 *
 * Free sits beside the paid plans with the same card, the same button and the
 * same weight as the Pro trial (FR-ONB-013).
 */

const FEATURE_ORDER: FeatureKey[] = [
  "transcript",
  "summary",
  "chat",
  "keyword_search",
  "delivery",
  "auto_join",
  "custom_vocab",
  "cross_meeting",
  "assistant",
  "live_interim",
  "knowledge_base",
  "video",
  "workspace",
];

const ACCENT: Record<PlanAccent, { bar: string; badge: string; icon: React.ReactNode }> = {
  slate: {
    bar: "bg-[var(--line-strong)]",
    badge: "bg-[var(--surface)] text-[var(--muted)]",
    icon: <Sparkles size={16} variant="Bold" />,
  },
  sky: {
    bar: "bg-[#7fc4f0]",
    badge: "bg-[color-mix(in_oklab,#7fc4f0_22%,var(--surface))] text-[var(--muted)]",
    icon: <FileText size={16} variant="Bold" />,
  },
  brand: {
    bar: "bg-[var(--color-brand-500)]",
    badge: "bg-[color-mix(in_oklab,var(--color-brand-500)_18%,var(--surface))] text-[var(--accent-brand)]",
    icon: <Zap size={16} variant="Bold" />,
  },
  amber: {
    bar: "bg-[var(--color-amber-cta)]",
    badge: "bg-[color-mix(in_oklab,var(--color-amber-cta)_22%,var(--surface))] text-[var(--color-amber-cta)]",
    icon: <Briefcase size={16} variant="Bold" />,
  },
};

interface SubscriptionInfo {
  trial_eligible: boolean;
  subscription: { status: string } | null;
}

export default function PricingPage() {
  const t = useT();
  const { user, signedIn, ready } = useStore();
  const { plans, loading, error, reload } = usePlans();
  const [cycle, setCycle] = useState<Cycle>("annual");
  const [sub, setSub] = useState<SubscriptionInfo | null>(null);
  const [cancelled, setCancelled] = useState(false);

  useEffect(() => {
    try {
      setCancelled(new URLSearchParams(window.location.search).get("checkout") === "cancelled");
    } catch {
      /* no query string access */
    }
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    api<SubscriptionInfo>("/billing/subscription")
      .then((r) => live && setSub(r))
      .catch(() => live && setSub(null));
    return () => {
      live = false;
    };
  }, [signedIn]);

  const current = signedIn ? normalisePlanCode(user.plan) : null;
  const hasLiveSubscription = !!sub?.subscription && ["active", "trialing", "past_due"].includes(sub.subscription.status);
  const best = plans ? bestAnnualSaving(plans) : null;
  const currentName = plans?.find((p) => p.code === current)?.display_name;

  return (
    <div className="bg-clouds-pricing min-h-dvh">
      <div className="mx-auto max-w-[76rem] px-6 py-8">
        <div className="flex justify-start">
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 rounded text-[0.875rem] text-[var(--ink-2)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <ArrowLeft size={15} className="rtl:rotate-180" />
            {t("plat.common.backToDashboard")}
          </Link>
        </div>

        <main id="main" className="pt-10">
          <h1 className="text-center text-[1.75rem] font-extrabold leading-9 tracking-tight text-[var(--ink)]">
            {t("plat.pricing.heading")}
          </h1>
          {currentName ? (
            <p className="mt-2 text-center text-[0.9375rem] text-[var(--muted)]">
              {t.rich("plat.pricing.currentPlan", { plan: <bdi>{currentName}</bdi> })}
            </p>
          ) : null}

          {cancelled ? (
            <p role="status" className="mx-auto mt-4 max-w-xl rounded-lg bg-[var(--sunken)] px-4 py-2.5 text-center text-[0.875rem] text-[var(--ink-2)]">
              {t("plat.pricing.cancelled")}
            </p>
          ) : null}

          <div
            role="radiogroup"
            aria-label={t("plat.cycle.label")}
            className="mx-auto mt-6 flex w-fit items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--surface)] p-1"
          >
            <CycleButton active={cycle === "annual"} onClick={() => setCycle("annual")}>
              {t("plat.cycle.annual")}
              {best ? (
                <span className="font-medium opacity-80">
                  {t.rich("plat.pricing.saveUpTo", { percent: <bdi>{best}%</bdi> })}
                </span>
              ) : null}
            </CycleButton>
            <CycleButton active={cycle === "monthly"} onClick={() => setCycle("monthly")}>
              {t("plat.cycle.monthly")}
            </CycleButton>
          </div>

          {error ? (
            <div
              role="alert"
              className="mx-auto mt-8 flex max-w-xl flex-col items-center gap-3 rounded-xl bg-[var(--color-danger-soft)] px-5 py-4 text-center text-[0.875rem] leading-6 text-[var(--color-danger)]"
            >
              <TriangleAlert size={18} />
              {t("plat.plans.unavailable")}
              <Button size="sm" variant="secondary" onClick={reload}>
                {t("plat.common.tryAgain")}
              </Button>
            </div>
          ) : loading || !plans ? (
            <div className="mt-8 grid gap-5 sm:grid-cols-2 xl:grid-cols-4" aria-busy="true" aria-label={t("plat.plans.loading")}>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="surface space-y-3 p-5">
                  <Skeleton w="40%" h={20} />
                  <Skeleton w="60%" h={12} />
                  <Skeleton w="50%" h={30} />
                  <Skeleton w="100%" h={90} r={10} />
                  <Skeleton w="100%" h={44} r={12} />
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-8 grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
              {plans.map((p) => (
                <PlanCard
                  key={p.code}
                  plan={p}
                  cycle={cycle}
                  current={current === p.code}
                  signedIn={signedIn && ready}
                  trialEligible={sub ? sub.trial_eligible : !signedIn}
                  hasLiveSubscription={hasLiveSubscription}
                />
              ))}
            </div>
          )}

          {/* FR-BIL-002 / FR-BIL-003: the quota and top-up rules, before any purchase. */}
          <div className="mx-auto mt-8 max-w-3xl space-y-1.5 text-center text-[0.8125rem] leading-6 text-[var(--muted)]">
            <p>{t("plat.plans.quotaReset")}</p>
            <p>{t("plat.plans.topupExpiry")}</p>
            <p>{t("plat.pricing.legalNote")}</p>
          </div>

          <div className="mt-8 flex justify-center pb-12">
            <Link
              href="/dashboard"
              className="rounded text-[0.875rem] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              {t("plat.common.backToDashboard")}
            </Link>
          </div>
        </main>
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
      className={`inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[0.875rem] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] ${
        active ? "bg-[var(--color-brand-600)] text-white" : "text-[var(--ink-2)] hover:bg-[var(--sunken)]"
      }`}
    >
      {children}
    </button>
  );
}

function PlanCard({
  plan,
  cycle,
  current,
  signedIn,
  trialEligible,
  hasLiveSubscription,
}: {
  plan: LivePlan;
  cycle: Cycle;
  current: boolean;
  signedIn: boolean;
  trialEligible: boolean;
  hasLiveSubscription: boolean;
}) {
  const t = useT();
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const copy = planCopy(plan.code, t.locale);
  const accent = ACCENT[copy?.accent ?? "slate"];
  const perMonth = planPrice(plan, cycle);
  const saving = annualSaving(plan);
  const trial = !plan.is_free && plan.trial_days && trialEligible && !hasLiveSubscription ? plan.trial_days : null;
  const features = FEATURE_ORDER.filter((f) => hasFeature(plan, f));
  const pooled = hasFeature(plan, "workspace");

  let action: React.ReactNode;
  if (current) {
    action = (
      <Button block size="lg" variant="secondary" disabled>
        {t("plat.pricing.yourCurrentPlan")}
      </Button>
    );
  } else if (plan.is_free) {
    // Free is reached without a card: signing up, or cancelling the paid plan.
    action = (
      <ButtonLink
        block
        size="lg"
        variant="primary"
        href={!signedIn ? "/register" : hasLiveSubscription ? "/settings?tab=billing" : "/dashboard"}
      >
        {!signedIn
          ? t("plat.pricing.startFree")
          : hasLiveSubscription
            ? t("plat.pricing.switchToFree")
            : (copy?.cta ?? t("plat.plans.copy.free.cta"))}
      </ButtonLink>
    );
  } else if (perMonth === null) {
    action = (
      <Button block size="lg" disabled>
        {t("plat.pricing.cantBuy")}
      </Button>
    );
  } else {
    action = (
      <ButtonLink block size="lg" variant="primary" href={`/checkout?plan=${encodeURIComponent(plan.code)}&interval=${cycle}`}>
        {trial
          ? t("plat.pricing.startTrial", { days: trial })
          : (copy?.cta ?? t("plat.pricing.choosePlan", { plan: plan.display_name }))}
      </ButtonLink>
    );
  }

  return (
    <section
      aria-labelledby={`plan-${plan.code}`}
      className="relative flex flex-col overflow-hidden rounded-lg border border-[var(--line-strong)] bg-[var(--surface)]"
    >
      <span className={`h-1 w-full ${accent.bar}`} aria-hidden />

      <div className="flex flex-1 flex-col p-4 pt-5">
        <div className="flex items-center gap-2">
          <span className={`grid size-7 shrink-0 place-items-center rounded-full ${accent.badge}`}>{accent.icon}</span>
          <h2 id={`plan-${plan.code}`} className="text-[1.25rem] font-extrabold text-[var(--ink)]">
            <bdi>{plan.display_name}</bdi>
          </h2>
        </div>
        {copy ? <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">{copy.tagline}</p> : null}

        <div className="mt-5 min-h-[4.5rem]">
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
                <span className="text-[1.75rem] font-extrabold leading-none text-[var(--ink)]">
                  <bdi>{money(perMonth)}</bdi>
                </span>
                <span className="text-[0.875rem] text-[var(--muted)]">
                  {plan.is_free
                    ? t("plat.pricing.noTimeLimit")
                    : t(pooled ? "plat.pricing.perMonthTeam" : "plat.pricing.perMonth")}
                </span>
              </div>
              {/* FR-BIL-010: the annual discount in per cent and in shekels, from live prices. */}
              {!plan.is_free && saving ? (
                <p className="mt-1.5 text-[0.75rem] leading-5 text-[var(--accent-brand)]">
                  {cycle === "annual"
                    ? t.rich("plat.pricing.annualBilled", {
                        total: <bdi>{money(perMonth * 12)}</bdi>,
                        saving: <bdi>{money(saving.agorotPerYear)}</bdi>,
                        percent: <bdi>{saving.percent}%</bdi>,
                      })
                    : t.rich("plat.pricing.annualHint", {
                        percent: <bdi>{saving.percent}%</bdi>,
                        saving: <bdi>{money(saving.agorotPerYear)}</bdi>,
                      })}
                </p>
              ) : null}
            </>
          )}
        </div>

        <ul className="mt-3 space-y-1 border-t border-[var(--line)] pt-3 text-[0.8125rem] leading-5 text-[var(--ink)]">
          <li>
            <strong className="font-bold">
              {t.rich("plat.plans.hoursPerMonth", { hours: <bdi>{formatHours(plan.quota_seconds, t.locale)}</bdi> })}
            </strong>
            {pooled ? ` · ${t("plat.pricing.pooled")}` : ""}
          </li>
          <li>{t("plat.plans.sessionUpTo", { length: formatSessionLength(plan.max_session_seconds, t.locale) })}</li>
          <li>
            {plan.seats_included === 1
              ? t("plat.plans.oneUser")
              : t.rich("plat.plans.upToUsers", { n: <bdi>{plan.seats_included}</bdi> })}
            {plan.extra_seat_cents !== null ? (
              <>
                {" "}
                · {t.rich("plat.pricing.perExtraUser", { price: <bdi>{money(plan.extra_seat_cents)}</bdi> })}
              </>
            ) : null}
          </li>
          {plan.overage_cents_hour > 0 ? (
            <li className="text-[var(--muted)]">
              {t.rich("plat.pricing.extraHour", { price: <bdi>{money(plan.overage_cents_hour)}</bdi> })}
            </li>
          ) : null}
        </ul>

        <ul className="mt-3 flex-1 space-y-1.5" aria-label={t("plat.pricing.includedIn", { plan: plan.display_name })}>
          {features.map((f) => (
            <li key={f} className="flex items-start gap-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
              <Check size={15} variant="Bold" className="mt-0.5 shrink-0 text-[color-mix(in_oklab,var(--color-brand-500)_55%,var(--surface))]" />
              {featureLabel(f, t.locale)}
            </li>
          ))}
          {copy?.highlights.map((h) => (
            <li key={h} className="flex items-start gap-2 text-[0.8125rem] leading-5 text-[var(--muted)]">
              <span aria-hidden className="mt-0.5 w-[15px] shrink-0 text-center">
                ·
              </span>
              {h}
            </li>
          ))}
        </ul>

        <div className="mt-5">
          {action}
          <p className="mt-2 min-h-[2.5rem] text-center text-[0.75rem] leading-5 text-[var(--muted)]">
            {trial
              ? t("plat.pricing.noteTrial", { days: trial })
              : plan.is_free
                ? t("plat.pricing.noteFree")
                : t("plat.pricing.notePaid")}
          </p>
        </div>
      </div>
    </section>
  );
}
