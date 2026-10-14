"use client";

import { useRef } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Check, CircleX, Crown, Zap } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { Skeleton } from "@/components/ui/Skeleton";
import { useT } from "@/lib/i18n/client";
import { planCopy, planName } from "@/lib/plans";
import { useStore } from "@/lib/store";
import {
  formatHours,
  formatIsraelDate,
  hasFeature,
  usePlans,
  type QuotaStatus,
} from "@/lib/usePlans";

/**
 * The plan behind the sidebar's quota: this month's usage and what the plan
 * includes. FR-BIL-001, FR-BIL-002, FR-BIL-005.
 *
 * Live data only — the name and tagline from the plan table and planCopy(),
 * each row's check from the plan's entitlement flags (hasFeature), the usage
 * from the quota the sidebar already polls, in the plan's own unit: meetings
 * for the trial ("חבילת התנסות"), hours for a paid plan.
 */

/** Entitlement flags shown in the grid, in the design's order. Keys of app.plans features. */
const FEATURES = [
  "summary",
  "chat",
  "cross_meeting",
  "assistant",
  "live_interim",
  "video",
  "workspace",
  "knowledge_base",
  "delivery",
  "auto_join",
  "custom_vocab",
] as const;

const BAR = {
  none: "bg-[var(--color-brand-500)]",
  warning: "bg-[var(--color-warn)]",
  exhausted: "bg-[var(--color-danger)]",
} as const;

export function PlanDetailsDialog({
  open,
  onClose,
  onNavigate,
  quota,
  failed,
  onRetry,
}: {
  open: boolean;
  /** Any function will do: useDialogBehaviour keeps the latest without re-running. */
  onClose: () => void;
  onNavigate?: () => void;
  quota: QuotaStatus | null;
  failed: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const { user } = useStore();
  const { byCode, error, reload } = usePlans();
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  const code = user.plan;
  const plan = byCode(code);
  const copy = planCopy(code, t.locale);
  const meetings = quota?.meetings ?? null;

  // Portalled: in the mobile drawer the sidebar sits in a panel whose entry
  // animation leaves a transform behind, and a transformed ancestor would
  // become the containing block of this fixed overlay and clip it to 260px.
  return createPortal(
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
        aria-labelledby="plan-details-title"
        tabIndex={-1}
        className="relative w-full max-w-[40rem] rounded-2xl bg-[var(--surface)] px-6 py-7 shadow-[var(--shadow-pop)] outline-none animate-pop-in sm:px-7"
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

        <div className="flex items-start gap-3 pe-8">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand-strong)] text-[var(--accent-brand)]">
            <Crown size={19} variant="Bold" />
          </span>
          <div className="min-w-0">
            <h2 id="plan-details-title" className="text-[1.125rem] font-extrabold text-[var(--ink)]">
              {plan ? (
                t.rich("cap.nav.plan.title", { plan: <bdi>{planName(code, plan.display_name, t.locale)}</bdi> })
              ) : (
                <Skeleton w={120} h={16} />
              )}
            </h2>
            {copy ? <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">{copy.tagline}</p> : null}
          </div>
        </div>

        <hr className="my-5 border-[var(--line)]" />

        <section aria-labelledby="plan-details-usage">
          <div className="flex items-baseline justify-between gap-3">
            <h3 id="plan-details-usage" className="text-[0.875rem] font-bold text-[var(--ink)]">
              {t("cap.nav.plan.usage")}
            </h3>
            {quota ? (
              <span className="text-[0.8125rem] font-bold text-[var(--ink)]">
                {meetings
                  ? t.rich("cap.nav.plan.meetings", {
                      usage: (
                        <bdi dir="ltr">
                          {meetings.used} / {meetings.limit}
                        </bdi>
                      ),
                    })
                  : t.rich("cap.nav.plan.hours", {
                      usage: (
                        <bdi dir="ltr">
                          {formatHours(quota.consumed_seconds, t.locale)} / {formatHours(quota.entitled_seconds, t.locale)}
                        </bdi>
                      ),
                    })}
              </span>
            ) : null}
          </div>

          {quota ? (
            <UsageFigures quota={quota} />
          ) : failed ? (
            <p className="mt-2.5 text-[0.8125rem] leading-5 text-[var(--muted)]" role="status">
              {t("cap.nav.quota.loadFailed")}{" "}
              <button type="button" onClick={onRetry} className="font-bold text-[var(--accent-brand)] hover:underline">
                {t("cap.nav.quota.retry")}
              </button>
            </p>
          ) : (
            <>
              <Skeleton h={8} circle className="mt-3" />
              <Skeleton w="60%" h={11} className="mt-3" />
            </>
          )}
        </section>

        <section aria-labelledby="plan-details-included" className="mt-6">
          <h3 id="plan-details-included" className="text-[0.875rem] font-bold text-[var(--ink)]">
            {t("cap.nav.plan.included")}
          </h3>

          {plan ? (
            <ul className="mt-3 grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {/* Team members are seats, not a feature flag: Pro has three. Left
                  out, Pro read as having no team at all next to the (Business)
                  company workspace below. */}
              <li className="flex items-start gap-2.5">
                {plan.seats_included > 1 ? (
                  <Check size={18} variant="Bold" className="mt-0.5 shrink-0 text-[var(--color-brand-400)]" />
                ) : (
                  <CircleX size={18} variant="Bold" className="mt-0.5 shrink-0 text-[var(--faint)]" />
                )}
                <div className="min-w-0">
                  <p className={`text-[0.8125rem] font-bold ${plan.seats_included > 1 ? "text-[var(--ink)]" : "text-[var(--muted)]"}`}>
                    {t("cap.nav.plan.seats.title")}
                    <span className="sr-only">
                      {" "}
                      ({plan.seats_included > 1 ? t("cap.nav.plan.yes") : t("cap.nav.plan.no")})
                    </span>
                  </p>
                  <p className="text-[0.75rem] leading-5 text-[var(--muted)]">
                    {plan.seats_included > 1
                      ? t("cap.nav.plan.seats.body", { n: plan.seats_included })
                      : t("cap.nav.plan.seats.solo")}
                  </p>
                </div>
              </li>
              {FEATURES.map((feature) => {
                const on = hasFeature(plan, feature);
                return (
                  <li key={feature} className="flex items-start gap-2.5">
                    {on ? (
                      <Check size={18} variant="Bold" className="mt-0.5 shrink-0 text-[var(--color-brand-400)]" />
                    ) : (
                      <CircleX size={18} variant="Bold" className="mt-0.5 shrink-0 text-[var(--faint)]" />
                    )}
                    <div className="min-w-0">
                      <p className={`text-[0.8125rem] font-bold ${on ? "text-[var(--ink)]" : "text-[var(--muted)]"}`}>
                        {t(`cap.nav.plan.features.${feature}.title` as const)}
                        {/* The icon is decorative; the state is read out here. */}
                        <span className="sr-only">
                          {" "}
                          ({on ? t("cap.nav.plan.yes") : t("cap.nav.plan.no")})
                        </span>
                      </p>
                      <p className="text-[0.75rem] leading-5 text-[var(--muted)]">
                        {t(`cap.nav.plan.features.${feature}.body` as const)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : error ? (
            <p role="alert" className="mt-3 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
              {t("plat.plans.unavailable")}{" "}
              <button type="button" onClick={reload} className="font-bold underline underline-offset-2">
                {t("plat.common.tryAgain")}
              </button>
            </p>
          ) : (
            <div className="mt-3 grid gap-x-6 gap-y-4 sm:grid-cols-2" aria-busy="true">
              {FEATURES.slice(0, 6).map((feature) => (
                <Skeleton key={feature} w="85%" h={30} r={8} />
              ))}
            </div>
          )}
        </section>

        {/* The top plan has nothing to upgrade to; Pro is offered the full
            comparison instead, as on the sidebar's own button. */}
        {code !== "business" ? (
          <Button
            size="lg"
            block
            icon={<Zap size={16} variant="Bold" />}
            className="mt-7"
            onClick={() => {
              onClose();
              onNavigate?.();
              router.push("/pricing");
            }}
          >
            {code === "pro" ? t("cap.nav.quota.allPlans") : t("cap.nav.plan.upgrade")}
          </Button>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

function UsageFigures({ quota }: { quota: QuotaStatus }) {
  const t = useT();
  const meetings = quota.meetings ?? null;

  if (meetings) {
    const pct = meetings.limit > 0 ? Math.min(100, (meetings.used / meetings.limit) * 100) : 100;
    return (
      <>
        <div
          className="mt-2.5 h-2 overflow-hidden rounded-full bg-[var(--line-strong)]"
          role="progressbar"
          aria-valuenow={meetings.used}
          aria-valuemin={0}
          aria-valuemax={meetings.limit}
          aria-valuetext={t("cap.nav.quota.valueTextMeetings", { used: meetings.used, total: meetings.limit })}
          aria-label={t("cap.nav.quota.ariaMeetings")}
        >
          <div className={`h-full rounded-full transition-[width] ${BAR[quota.warning]}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-2 text-[0.8125rem] text-[var(--muted)]">
          {t.rich("cap.nav.plan.remainingMeetings", { remaining: <bdi>{meetings.remaining}</bdi> })}
        </p>
        {/* FR-BIL-002, stated where the quota is. */}
        <p className="mt-1 text-[0.75rem] leading-5 text-[var(--faint)]">
          {t.rich("cap.nav.plan.resetsMeetings", { date: <bdi>{formatIsraelDate(quota.resets_at, t.locale)}</bdi> })}
        </p>
      </>
    );
  }

  const total = quota.entitled_seconds;
  const used = quota.consumed_seconds;
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : quota.warning === "exhausted" ? 100 : 0;

  return (
    <>
      <div
        className="mt-2.5 h-2 overflow-hidden rounded-full bg-[var(--line-strong)]"
        role="progressbar"
        aria-valuenow={Math.round(used / 360) / 10}
        aria-valuemin={0}
        aria-valuemax={Math.round(total / 360) / 10}
        aria-valuetext={t("cap.nav.quota.valueText", {
          used: formatHours(used, t.locale),
          total: formatHours(total, t.locale),
        })}
        aria-label={t("cap.nav.quota.aria")}
      >
        <div className={`h-full rounded-full transition-[width] ${BAR[quota.warning]}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-2 text-[0.8125rem] text-[var(--muted)]">
        {t.rich("cap.nav.plan.remaining", {
          remaining: <bdi>{formatHours(quota.remaining_seconds, t.locale)}</bdi>,
        })}
      </p>
      {/* FR-BIL-002, stated where the quota is. */}
      <p className="mt-1 text-[0.75rem] leading-5 text-[var(--faint)]">
        {t.rich("cap.nav.plan.resets", { date: <bdi>{formatIsraelDate(quota.resets_at, t.locale)}</bdi> })}
      </p>
    </>
  );
}
