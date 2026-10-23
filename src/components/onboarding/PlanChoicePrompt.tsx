"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { CircleCheck, Close } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { checkoutTarget, openCheckout } from "@/lib/checkout";
import { canStore } from "@/lib/consent";
import { api, ApiError } from "@/lib/store";
import { formatAgorot, formatHours, planPrice, usePlans, type LivePlan } from "@/lib/usePlans";
import { planName } from "@/lib/plans";
import { useT } from "@/lib/i18n/client";

/**
 * C10 — the plan choice, after the first summary. FR-ONB-012, FR-ONB-013.
 *
 * The benchmark ends onboarding on a card wall before the first transcript,
 * with the free path styled as the lesser option. Here the choice waits until
 * GET /onboarding/plan-choice says a summary is ready, and staying on the
 * trial ("התנסות", 5 meetings in total, once ever) and the Pro trial sit side by side in
 * identical cards with identical buttons. Every name, price, meeting or hour
 * count and trial length is read from app.plans (usePlans, C6).
 *
 * Mounted on the dashboard by the meetings area. Renders nothing unless the
 * caller is eligible (the workspace admin, on the trial, with a ready
 * summary, who has not chosen yet). "Decide later" hides it for this browser
 * session (remembered across reloads only with storage consent, NFR-044); the
 * choice itself is recorded on the server.
 */

const LATER_KEY = "wiss.planChoice.later";

export function PlanChoicePrompt() {
  const t = useT();
  const router = useRouter();
  const { plans, loading, error: plansError, reload, byCode } = usePlans();
  const [eligible, setEligible] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<"free" | "trial" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(LATER_KEY) === "1") setHidden(true);
    } catch {
      /* storage unavailable: show it */
    }
    let cancelled = false;
    api<{ eligible: boolean }>("/onboarding/plan-choice")
      .then((r) => !cancelled && setEligible(r.eligible))
      .catch(() => !cancelled && setEligible(false));
    return () => {
      cancelled = true;
    };
  }, []);

  async function choose(choice: "free" | "trial") {
    setBusy(choice);
    setError(null);
    try {
      const r = await api<{ choice: string; next: string | null }>("/onboarding/plan-choice", {
        method: "POST",
        json: { choice },
      });
      if (choice === "trial") {
        // The card-gated trial is paid for in the dialog, over the dashboard.
        const next = r.next ?? "/checkout?plan=pro";
        const target = checkoutTarget(next);
        if (!target) {
          router.push(next);
          return;
        }
        setEligible(false);
        openCheckout({ kind: "plan", ...target });
        return;
      }
      setDone(true);
      setEligible(false);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "rate_limited" ? t("errors.rate_limited") : t("planChoice.failed"));
    } finally {
      setBusy(null);
    }
  }

  function later() {
    try {
      // NFR-044: remembered only with consent (lib/consent.ts); the hide holds for this page regardless.
      if (canStore("preferences")) window.sessionStorage.setItem(LATER_KEY, "1");
    } catch {
      /* the hide still holds for this render */
    }
    setHidden(true);
  }

  if (done) {
    return (
      <p role="status" className="mx-5 mt-5 flex items-center gap-2 rounded-2xl bg-[var(--color-ok-soft)] px-4 py-3 text-[0.8125rem] text-[var(--ink)]">
        <CircleCheck size={16} className="text-[var(--color-ok)]" />
        {t("planChoice.chosenFree")}
      </p>
    );
  }
  if (!eligible || hidden) return null;

  // The plan a workspace is on before it pays: the trial (0043).
  const free: LivePlan | null = byCode("trial") ?? plans?.find((p) => p.is_free) ?? null;
  const freeName = free ? planName(free.code, free.display_name, t.locale) : null;
  const trial: LivePlan | null = byCode("pro");
  const annualMonthly = trial ? planPrice(trial, "annual") : null;
  const trialPrice = formatAgorot(annualMonthly === null ? null : annualMonthly * 12, t.locale);

  return (
    <section aria-labelledby="plan-choice-title" className="px-5 pt-5">
      <div className="surface relative p-5">
        <button
          type="button"
          onClick={later}
          aria-label={t("planChoice.decideLater")}
          className="absolute end-3 top-3 grid size-8 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
        >
          <Close size={16} />
        </button>
        <h2 id="plan-choice-title" className="text-[1.0625rem] font-extrabold text-[var(--ink)]">
          {t("planChoice.title")}
        </h2>
        <p className="mt-1 text-[0.875rem] text-[var(--muted)]">{t("planChoice.sub")}</p>

        {loading ? (
          <div className="mt-4 grid gap-3 sm:grid-cols-2" aria-busy="true" aria-label={t("planChoice.loading")}>
            <Skeleton w="100%" h={180} r={16} />
            <Skeleton w="100%" h={180} r={16} />
          </div>
        ) : (
          <>
            {plansError ? (
              <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
                {t("planChoice.plansError")}{" "}
                <button type="button" onClick={reload} className="font-bold underline">
                  {t("common.retry")}
                </button>
              </p>
            ) : null}
            {/* FR-ONB-013: equal visual weight — the same card, the same button. */}
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <ChoiceCard
                title={t("planChoice.freeTitle", { plan: freeName ?? t("common.free") })}
                lines={[
                  t("planChoice.freePrice"),
                  ...(free
                    ? [
                        free.quota_meetings
                          ? t("planChoice.meetings", { n: free.quota_meetings })
                          : t("planChoice.hours", { hours: formatHours(free.quota_seconds, t.locale) }),
                      ]
                    : []),
                  t("planChoice.noCard"),
                ]}
                cta={t("planChoice.freeCta")}
                busy={busy === "free"}
                disabled={busy !== null}
                onChoose={() => void choose("free")}
              />
              <ChoiceCard
                title={t("planChoice.trialTitle", { plan: trial?.display_name ?? "Pro" })}
                lines={[
                  ...(trial?.trial_days ? [t("planChoice.trialDays", { days: trial.trial_days })] : []),
                  ...(trialPrice ? [t("planChoice.thenPrice", { price: trialPrice })] : []),
                  ...(trial ? [t("planChoice.hours", { hours: formatHours(trial.quota_seconds, t.locale) })] : []),
                  t("planChoice.cardNeeded"),
                ]}
                cta={t("planChoice.trialCta")}
                busy={busy === "trial"}
                disabled={busy !== null}
                onChoose={() => void choose("trial")}
              />
            </div>
          </>
        )}

        {error ? (
          <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[0.8125rem]">
          <Link href="/pricing" className="text-[var(--accent-brand)] hover:underline">
            {t("planChoice.compare")}
          </Link>
          <button type="button" onClick={later} className="text-[var(--muted)] hover:text-[var(--ink)]">
            {t("planChoice.decideLater")}
          </button>
        </div>
      </div>
    </section>
  );
}

function ChoiceCard({
  title,
  lines,
  cta,
  busy,
  disabled,
  onChoose,
}: {
  title: string;
  lines: string[];
  cta: string;
  busy: boolean;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <div className="flex flex-col rounded-2xl border border-[var(--line-strong)] bg-[var(--surface)] p-4">
      <h3 className="text-[0.9375rem] font-bold text-[var(--ink)]">
        <bdi>{title}</bdi>
      </h3>
      <ul className="mt-2 flex-1 space-y-1.5">
        {lines.map((line) => (
          <li key={line} className="flex items-start gap-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
            <CircleCheck size={15} className="mt-0.5 shrink-0 text-[var(--accent-brand)]" />
            <bdi>{line}</bdi>
          </li>
        ))}
      </ul>
      <Button className="mt-4" block disabled={disabled} onClick={onChoose}>
        {busy ? "…" : cta}
      </Button>
    </div>
  );
}
