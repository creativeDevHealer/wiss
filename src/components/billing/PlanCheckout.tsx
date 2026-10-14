"use client";

import Link from "next/link";
import { useCallback, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { Spinner } from "@/components/ui/Spinner";
import { closeCheckout } from "@/lib/checkout";
import { planName } from "@/lib/plans";
import { formatAgorot, formatHours, formatIsraelDate, formatSessionLength, type Cycle } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";
import { SheetFooterContext } from "./CheckoutSheet";
import { PaymentForm, type PaymentSession } from "./PaymentForm";

/**
 * Buying a plan. Spec §14, FR-BIL-010, -011, -013, -014, -016.
 *
 * One component for the payment dialog that every plan button opens
 * (CheckoutDialogHost) and for /checkout, the deep link that renders the same
 * thing as a page — so the two cannot drift apart.
 *
 * The plan, the exact amount and date of the first charge (₪0 today and the
 * date the trial converts, for a card-gated trial), VAT, the cancellation
 * right and the terms — all on this screen, before the card. The server
 * computes the figures (GET /billing/checkout/quote) from the plan row it
 * charges from, and the checkout it opens charges exactly that. Card data
 * never reaches this application.
 *
 * Accepting the terms opens the payment form in place, under them — no
 * further step. The terms come first because the server creates the checkout
 * only once they are accepted (§14). A workspace that already pays switches
 * plan instead: no card form, one button that charges the card the provider
 * already holds, and the outcome said here.
 *
 * In the dialog the summary is the short one (plan and cycle, due today, the
 * trial and VAT lines, the cancellation terms); the page adds what the plan
 * includes.
 */

export interface Quote {
  plan_code: string;
  display_name: string;
  interval: "monthly" | "annual";
  mode: "new" | "change";
  blocked: null | "price_unavailable" | "free_plan" | "current_plan" | "not_configured" | "psp_price_missing";
  per_month_agorot: number | null;
  period_charge_agorot: number | null;
  charge_today_agorot: number | null;
  first_charge_at: string;
  first_charge_agorot: number | null;
  renews_at: string;
  trial_days: number | null;
  trial_end: string | null;
  ends_trial?: boolean;
  vat_rate_percent: number;
  net_agorot: number | null;
  vat_agorot: number | null;
  saving: { percent: number; agorot_per_year: number } | null;
  quota_seconds: number;
  seats_included: number;
  max_session_seconds: number;
  overage_cents_hour: number;
}

type LoadError = "notFound" | "signIn" | "failed";

const LOAD_ERROR: Record<LoadError, TKey> = {
  notFound: "plat.checkout.loadNotFound",
  signIn: "plat.checkout.loadSignIn",
  failed: "plat.checkout.loadFailed",
};

/** What a finished checkout reports: paid for a new subscription, or the plan switched. */
export type PlanCheckoutDone = { kind: "paid" | "changed"; planName: string };

export function PlanCheckoutSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <Skeleton w="45%" h={22} />
      <Skeleton w="100%" h={92} r={12} />
      <Skeleton w="80%" h={12} />
      <Skeleton w="100%" h={44} r={12} />
    </div>
  );
}

export function PlanCheckout({
  plan: code,
  interval,
  variant,
  returnUrl,
  onDone,
}: {
  plan: string;
  interval: Cycle;
  variant: "page" | "dialog";
  /** Where a payment method that leaves the page comes back to. */
  returnUrl: string;
  onDone: (done: PlanCheckoutDone) => void;
}) {
  const t = useT();
  const footer = useContext(SheetFooterContext);
  const [quote, setQuote] = useState<Quote | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TKey | null>(null);
  const [session, setSession] = useState<PaymentSession | null>(null);

  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const date = (iso: string) => formatIsraelDate(iso, t.locale);
  const compact = variant === "dialog";

  const load = useCallback(() => {
    setQuote(undefined);
    setLoadError(null);
    api<Quote>(`/billing/checkout/quote?plan_code=${encodeURIComponent(code)}&interval=${interval}`)
      .then(setQuote)
      .catch((err) => {
        setQuote(null);
        setLoadError(
          err instanceof ApiError && err.code === "not_found"
            ? "notFound"
            : err instanceof ApiError && err.status === 401
              ? "signIn"
              : "failed",
        );
      });
  }, [code, interval]);

  useEffect(() => {
    load();
  }, [load]);

  if (quote === undefined) return <PlanCheckoutSkeleton />;

  if (!quote || quote.blocked) {
    return (
      <div role="alert" className="space-y-4 text-[0.875rem] leading-6 text-[var(--color-danger)]">
        <p>
          {quote?.blocked
            ? t(`plat.checkout.blocked.${quote.blocked}` as const)
            : loadError
              ? t(LOAD_ERROR[loadError])
              : null}
        </p>
        <div className="flex flex-wrap gap-2">
          {!quote ? (
            <Button size="sm" variant="secondary" onClick={load}>
              {t("plat.common.tryAgain")}
            </Button>
          ) : null}
          {/* Leaving for another page takes the dialog with it. */}
          <span className="contents" onClick={compact ? closeCheckout : undefined}>
            <ButtonLink size="sm" variant="ghost" href={quote?.blocked === "free_plan" ? "/settings?tab=billing" : "/pricing"}>
              {quote?.blocked === "free_plan" ? t("plat.common.toBillingSettings") : t("plat.checkout.toPlans")}
            </ButtonLink>
          </span>
        </div>
      </div>
    );
  }

  const q = quote;
  // The plan as the cards name it ("ביזנס"), so the dialog and the card agree.
  const name = planName(q.plan_code, q.display_name, t.locale) ?? q.display_name;
  const cadence = t(q.interval === "annual" ? "plat.checkout.cadenceAnnual" : "plat.checkout.cadenceMonthly");

  async function pay(hosted = false) {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{
        url?: string | null;
        client_secret?: string | null;
        publishable_key?: string | null;
        updated?: boolean;
      }>("/billing/checkout", {
        method: "POST",
        json: { plan_code: code, interval, accepted_terms: true, ...(hosted ? { hosted: true } : {}) },
      });
      // This site's payment form; the provider's own page only as a fallback.
      if (res.client_secret && res.publishable_key) {
        setSession({ clientSecret: res.client_secret, publishableKey: res.publishable_key });
        setBusy(false);
        return;
      }
      if (res.url) {
        window.location.href = res.url;
        return;
      }
      if (!res.updated) throw new Error("no checkout form or page in the response");
      setBusy(false);
      onDone({ kind: "changed", planName: name });
    } catch (err) {
      const reason = err instanceof ApiError ? ((err.meta?.code as string | undefined) ?? err.code) : "";
      setError(
        reason === "price_unavailable" || reason === "psp_price_missing"
          ? "plat.checkout.errorPrice"
          : reason === "not_configured"
            ? "plat.billing.errors.not_configured"
            : reason === "forbidden"
              ? "plat.checkout.errorForbidden"
              : reason === "seats_in_use"
                ? "plat.checkout.errorSeatsInUse"
                : reason === "current_plan"
                  ? "plat.checkout.errorCurrentPlan"
                  : reason === "subscription_exists"
                    ? "plat.checkout.errorSubscriptionExists"
                    : reason === "card_declined"
                      ? "plat.checkout.errorCardDeclined"
                      : "plat.checkout.errorGeneric",
      );
      setBusy(false);
    }
  }

  // The pay button's words: the trial starts at ₪0 today, anything else says the sum.
  const dueToday = q.charge_today_agorot ?? q.period_charge_agorot;
  const payLabel = (amount: string) =>
    q.trial_end ? t("plat.checkout.payTrial", { amount }) : t("plat.checkout.payNow", { amount });

  // A workspace that already pays: one button, charged to the saved card.
  const switchAction = (
    <div className="space-y-2">
      <Button block size="lg" disabled={!accepted || busy} aria-busy={busy} onClick={() => void pay()} icon={busy ? <Spinner size={16} /> : null}>
        {busy ? t("plat.common.updating") : t("plat.checkout.switchTo", { plan: name })}
      </Button>
      <p className="text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.savedCardNote")}</p>
    </div>
  );
  // Before the terms are accepted the dialog's action is there, and says why it waits.
  const waitingAction = (
    <div className="space-y-2">
      <Button block size="lg" disabled>
        <bdi>{payLabel(money(dueToday) ?? "")}</bdi>
      </Button>
      <p className="text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.acceptToPay")}</p>
    </div>
  );

  // Under the dialog's own title the plan is a level down.
  const Heading = compact ? "h3" : "h2";

  return (
    <section aria-labelledby="checkout-title">
      <Heading id="checkout-title" className={`${compact ? "text-[1.0625rem]" : "text-[1.25rem]"} font-extrabold text-[var(--ink)]`}>
        <bdi>{name}</bdi> ·{" "}
        {t(q.interval === "annual" ? "plat.checkout.billedAnnual" : "plat.checkout.billedMonthly")}
      </Heading>
      {compact ? (
        <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">
          {t.rich("plat.plans.hoursPerMonth", { hours: <bdi>{formatHours(q.quota_seconds, t.locale)}</bdi> })}
          {" · "}
          {q.seats_included === 1
            ? t("plat.plans.oneUser")
            : t.rich("plat.plans.upToUsers", { n: <bdi>{q.seats_included}</bdi> })}
        </p>
      ) : (
        <ul className="mt-3 space-y-1 text-[0.875rem] text-[var(--ink-2)]">
          <li>{t.rich("plat.plans.hoursPerMonth", { hours: <bdi>{formatHours(q.quota_seconds, t.locale)}</bdi> })}</li>
          <li>{t("plat.plans.sessionUpTo", { length: formatSessionLength(q.max_session_seconds, t.locale) })}</li>
          <li>
            {q.seats_included === 1
              ? t("plat.plans.oneUser")
              : t.rich("plat.plans.upToUsers", { n: <bdi>{q.seats_included}</bdi> })}
          </li>
          <li>{t.rich("plat.checkout.extraHour", { price: <bdi>{money(q.overage_cents_hour)}</bdi> })}</li>
        </ul>
      )}

      {/* FR-BIL-016 / §14: the exact charge and its date, on the screen that
          takes the card. */}
      <div className={`${compact ? "mt-4" : "mt-5"} rounded-xl bg-[var(--sunken)] px-4 py-3`} aria-live="polite">
        {q.mode === "change" && !q.ends_trial ? (
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
            {t.rich("plat.checkout.changeNotice", {
              amount: <bdi>{money(q.period_charge_agorot)}</bdi>,
              cadence,
            })}
          </p>
        ) : (
          <>
            <div className="flex items-baseline justify-between">
              <span className="text-[0.875rem] text-[var(--muted)]">{t("plat.checkout.chargedToday")}</span>
              <span className="text-[1.5rem] font-extrabold text-[var(--ink)]">
                <bdi>{money(q.charge_today_agorot ?? 0)}</bdi>
              </span>
            </div>
            {q.ends_trial ? (
              <p className="mt-1 text-[0.875rem] font-semibold leading-6 text-[var(--ink)]">{t("plat.checkout.endsTrialNotice")}</p>
            ) : null}
            {q.trial_end ? (
              <p className="mt-1 text-[0.875rem] font-semibold leading-6 text-[var(--ink)]">
                {t.rich("plat.checkout.trialLine", {
                  days: <bdi>{q.trial_days}</bdi>,
                  amount: <bdi>{money(q.first_charge_agorot)}</bdi>,
                  date: <bdi>{date(q.first_charge_at)}</bdi>,
                  cadence,
                })}
              </p>
            ) : null}
            <p className="mt-1 text-[0.75rem] leading-5 text-[var(--muted)]">
              {q.interval === "annual" ? (
                <>
                  {t.rich("plat.checkout.perMonthAnnual", { amount: <bdi>{money(q.per_month_agorot)}</bdi> })}
                  {q.saving ? (
                    <>
                      {" "}
                      {t.rich("plat.checkout.savingPerYear", {
                        saving: <bdi>{money(q.saving.agorot_per_year)}</bdi>,
                        percent: <bdi>{q.saving.percent}%</bdi>,
                      })}
                    </>
                  ) : null}
                  .{" "}
                </>
              ) : null}
              {t.rich(q.trial_end ? "plat.checkout.afterTrialOn" : "plat.checkout.nextChargeOn", {
                date: <bdi>{date(q.renews_at)}</bdi>,
              })}
            </p>
          </>
        )}
        {q.net_agorot !== null && q.vat_agorot !== null ? (
          <p className="mt-2 border-t border-[var(--line)] pt-2 text-[0.75rem] text-[var(--muted)]">
            {t.rich("plat.checkout.vatBreakdown", {
              total: <bdi>{money(q.period_charge_agorot)}</bdi>,
              net: <bdi>{money(q.net_agorot)}</bdi>,
              vat: <bdi>{money(q.vat_agorot)}</bdi>,
              rate: <bdi>{q.vat_rate_percent}%</bdi>,
            })}
          </p>
        ) : null}
      </div>

      <p className="mt-4 text-[0.75rem] leading-5 text-[var(--muted)]">
        {compact ? null : <>{t("plat.plans.quotaReset")} </>}
        {t("plat.checkout.cancelTerms", { trialNote: q.trial_end ? t("plat.checkout.trialNote") : "" })}
      </p>

      <label className="mt-4 flex items-start gap-2.5 text-[0.875rem] text-[var(--ink-2)]">
        <input
          type="checkbox"
          checked={accepted}
          disabled={busy}
          onChange={(e) => {
            setAccepted(e.target.checked);
            // A new subscription: accepting is what opens the card form,
            // and withdrawing the acceptance takes it away again.
            if (q.mode === "change") return;
            if (e.target.checked) void pay();
            else setSession(null);
          }}
          className="mt-1 size-4 shrink-0 accent-[var(--color-brand-600)]"
        />
        <span>
          {t.rich("plat.checkout.accept", {
            terms: (
              <Link href="/terms" target="_blank" className="font-bold text-[var(--accent-brand)] hover:underline">
                {t("plat.checkout.termsLink")}
              </Link>
            ),
            privacy: (
              <Link href="/privacy" target="_blank" className="font-bold text-[var(--accent-brand)] hover:underline">
                {t("plat.checkout.privacyLink")}
              </Link>
            ),
          })}
        </span>
      </label>

      {error ? (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          {t(error)}
        </p>
      ) : null}

      {q.mode === "change" ? (
        footer ? (
          createPortal(switchAction, footer)
        ) : (
          <div className="mt-5">{switchAction}</div>
        )
      ) : session ? (
        <div className="mt-5">
          <PaymentForm
            session={session}
            amountAgorot={dueToday}
            payLabel={payLabel}
            returnUrl={returnUrl}
            onPaid={() => onDone({ kind: "paid", planName: name })}
            onFallback={() => {
              setSession(null);
              void pay(true);
            }}
          />
        </div>
      ) : busy ? (
        <>
          <div className="mt-5 space-y-3" role="status" aria-label={t("plat.checkout.formLoading")}>
            <Skeleton w="100%" h={48} r={12} />
            <Skeleton w="100%" h={44} r={6} />
          </div>
          {footer ? createPortal(waitingAction, footer) : null}
        </>
      ) : accepted && error ? (
        <Button block size="lg" variant="secondary" className="mt-5" onClick={() => void pay()}>
          {t("plat.common.tryAgain")}
        </Button>
      ) : footer ? (
        createPortal(waitingAction, footer)
      ) : (
        <p className="mt-3 text-[0.75rem] leading-5 text-[var(--muted)]">
          {t("plat.checkout.acceptToPay")} {t("plat.checkout.hostedNote")}
        </p>
      )}
    </section>
  );
}
