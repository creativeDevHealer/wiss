"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { EmbeddedCheckout, type EmbeddedCheckoutSession } from "@/components/billing/EmbeddedCheckoutDialog";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { Spinner } from "@/components/ui/Spinner";
import { formatAgorot, formatHours, formatIsraelDate, formatSessionLength } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";

/**
 * Checkout. Spec §14, FR-BIL-010, -011, -013, -014, -016.
 *
 * The plan, the exact amount and date of the first charge (₪0 today and the
 * date the trial converts, for a card-gated trial), VAT, the cancellation
 * right and the terms — all on this screen, before the card. The server
 * computes the figures (GET /billing/checkout/quote) from the plan row it
 * charges from, and prints the same date and amount beside the pay button of
 * the provider's card form, so the card form and the charge agree. Card data
 * never reaches this application.
 *
 * This page is the payment step itself: accepting the terms opens the
 * provider's card form in place, under them — no further button, and no
 * dialog over a page that already says "Payment". The terms come first
 * because the server creates the checkout only once they are accepted (§14).
 */

interface Quote {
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

export default function CheckoutPage() {
  // useSearchParams needs a boundary, or the page cannot prerender.
  return (
    <Suspense fallback={<CheckoutSkeleton />}>
      <Checkout />
    </Suspense>
  );
}

function CheckoutSkeleton() {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.checkout.title")} backHref="/pricing" />
      <main id="main" className="mx-auto max-w-xl px-6 py-8" aria-busy="true">
        <div className="surface space-y-4 p-6">
          <Skeleton w="45%" h={22} />
          <Skeleton w="30%" h={34} />
          <Skeleton w="100%" h={60} r={12} />
          <Skeleton w="100%" h={44} r={12} />
        </div>
      </main>
    </>
  );
}

function Checkout() {
  const t = useT();
  const params = useSearchParams();
  const code = params.get("plan") ?? "";
  const interval = params.get("interval") === "annual" ? "annual" : "monthly";

  const [quote, setQuote] = useState<Quote | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TKey | null>(null);
  const [changed, setChanged] = useState(false);
  const [embedded, setEmbedded] = useState<EmbeddedCheckoutSession | null>(null);

  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const date = (iso: string) => formatIsraelDate(iso, t.locale);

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

  if (quote === undefined) return <CheckoutSkeleton />;

  if (!quote || quote.blocked) {
    return (
      <>
        <PageHeader title={t("plat.checkout.title")} backHref="/pricing" />
        <main id="main" className="mx-auto max-w-xl px-6 py-8">
          <div role="alert" className="surface space-y-4 p-6 text-[0.875rem] leading-6 text-[var(--color-danger)]">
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
              <ButtonLink size="sm" variant="ghost" href={quote?.blocked === "free_plan" ? "/settings?tab=billing" : "/pricing"}>
                {quote?.blocked === "free_plan" ? t("plat.common.toBillingSettings") : t("plat.checkout.toPlans")}
              </ButtonLink>
            </div>
          </div>
        </main>
      </>
    );
  }

  if (changed) {
    return (
      <>
        <PageHeader title={t("plat.checkout.title")} backHref="/pricing" />
        <main id="main" className="mx-auto max-w-xl px-6 py-8">
          <div role="status" className="surface space-y-4 p-6">
            <p className="text-[1rem] font-bold text-[var(--ink)]">
              {t.rich("plat.checkout.changedTitle", { plan: <bdi>{quote.display_name}</bdi> })}
            </p>
            <p className="text-[0.875rem] leading-6 text-[var(--muted)]">{t("plat.checkout.changedBody")}</p>
            <ButtonLink href="/settings?tab=billing">{t("plat.common.toBillingSettings")}</ButtonLink>
          </div>
        </main>
      </>
    );
  }

  const cadence = t(quote.interval === "annual" ? "plat.checkout.cadenceAnnual" : "plat.checkout.cadenceMonthly");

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
      // The card form in a dialog here; the provider's own page only as a fallback.
      if (res.client_secret && res.publishable_key) {
        setEmbedded({ clientSecret: res.client_secret, publishableKey: res.publishable_key });
        setBusy(false);
        return;
      }
      if (res.url) {
        window.location.href = res.url;
        return;
      }
      if (!res.updated) throw new Error("no checkout form or page in the response");
      setChanged(true);
      setBusy(false);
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

  return (
    <>
      <PageHeader title={t("plat.checkout.title")} backHref="/pricing" />
      <main id="main" className="mx-auto max-w-xl px-6 py-8">
        <section className="surface p-6" aria-labelledby="checkout-title">
          <h2 id="checkout-title" className="text-[1.25rem] font-extrabold text-[var(--ink)]">
            <bdi>{quote.display_name}</bdi> ·{" "}
            {t(quote.interval === "annual" ? "plat.checkout.billedAnnual" : "plat.checkout.billedMonthly")}
          </h2>
          <ul className="mt-3 space-y-1 text-[0.875rem] text-[var(--ink-2)]">
            <li>{t.rich("plat.plans.hoursPerMonth", { hours: <bdi>{formatHours(quote.quota_seconds, t.locale)}</bdi> })}</li>
            <li>{t("plat.plans.sessionUpTo", { length: formatSessionLength(quote.max_session_seconds, t.locale) })}</li>
            <li>
              {quote.seats_included === 1
                ? t("plat.plans.oneUser")
                : t.rich("plat.plans.upToUsers", { n: <bdi>{quote.seats_included}</bdi> })}
            </li>
            <li>{t.rich("plat.checkout.extraHour", { price: <bdi>{money(quote.overage_cents_hour)}</bdi> })}</li>
          </ul>

          {/* FR-BIL-016 / §14: the exact charge and its date, on the screen that
              takes the card. */}
          <div className="mt-5 rounded-xl bg-[var(--sunken)] px-4 py-3" aria-live="polite">
            {quote.mode === "change" && !quote.ends_trial ? (
              <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
                {t.rich("plat.checkout.changeNotice", {
                  amount: <bdi>{money(quote.period_charge_agorot)}</bdi>,
                  cadence,
                })}
              </p>
            ) : (
              <>
                <div className="flex items-baseline justify-between">
                  <span className="text-[0.875rem] text-[var(--muted)]">{t("plat.checkout.chargedToday")}</span>
                  <span className="text-[1.5rem] font-extrabold text-[var(--ink)]">
                    <bdi>{money(quote.charge_today_agorot ?? 0)}</bdi>
                  </span>
                </div>
                {quote.ends_trial ? (
                  <p className="mt-1 text-[0.875rem] font-semibold leading-6 text-[var(--ink)]">{t("plat.checkout.endsTrialNotice")}</p>
                ) : null}
                {quote.trial_end ? (
                  <p className="mt-1 text-[0.875rem] font-semibold leading-6 text-[var(--ink)]">
                    {t.rich("plat.checkout.trialLine", {
                      days: <bdi>{quote.trial_days}</bdi>,
                      amount: <bdi>{money(quote.first_charge_agorot)}</bdi>,
                      date: <bdi>{date(quote.first_charge_at)}</bdi>,
                      cadence,
                    })}
                  </p>
                ) : null}
                <p className="mt-1 text-[0.75rem] leading-5 text-[var(--muted)]">
                  {quote.interval === "annual" ? (
                    <>
                      {t.rich("plat.checkout.perMonthAnnual", { amount: <bdi>{money(quote.per_month_agorot)}</bdi> })}
                      {quote.saving ? (
                        <>
                          {" "}
                          {t.rich("plat.checkout.savingPerYear", {
                            saving: <bdi>{money(quote.saving.agorot_per_year)}</bdi>,
                            percent: <bdi>{quote.saving.percent}%</bdi>,
                          })}
                        </>
                      ) : null}
                      .{" "}
                    </>
                  ) : null}
                  {t.rich(quote.trial_end ? "plat.checkout.afterTrialOn" : "plat.checkout.nextChargeOn", {
                    date: <bdi>{date(quote.renews_at)}</bdi>,
                  })}
                </p>
              </>
            )}
            {quote.net_agorot !== null && quote.vat_agorot !== null ? (
              <p className="mt-2 border-t border-[var(--line)] pt-2 text-[0.75rem] text-[var(--muted)]">
                {t.rich("plat.checkout.vatBreakdown", {
                  total: <bdi>{money(quote.period_charge_agorot)}</bdi>,
                  net: <bdi>{money(quote.net_agorot)}</bdi>,
                  vat: <bdi>{money(quote.vat_agorot)}</bdi>,
                  rate: <bdi>{quote.vat_rate_percent}%</bdi>,
                })}
              </p>
            ) : null}
          </div>

          <p className="mt-4 text-[0.75rem] leading-5 text-[var(--muted)]">
            {t("plat.plans.quotaReset")}{" "}
            {t("plat.checkout.cancelTerms", { trialNote: quote.trial_end ? t("plat.checkout.trialNote") : "" })}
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
                if (quote.mode === "change") return;
                if (e.target.checked) void pay();
                else setEmbedded(null);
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
            <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
              {t(error)}
            </p>
          ) : null}

          {quote.mode === "change" ? (
            <>
              <Button block size="lg" className="mt-5" disabled={!accepted || busy} onClick={() => void pay()}>
                {busy ? t("plat.common.updating") : t("plat.checkout.switchTo", { plan: quote.display_name })}
              </Button>
              <p className="mt-2 text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.savedCardNote")}</p>
            </>
          ) : embedded ? (
            <div className="mt-5">
              <EmbeddedCheckout
                session={embedded}
                // Paid: the billing page says so and reloads as the webhook lands.
                onComplete={() => window.location.assign("/settings?tab=billing&checkout=success")}
                onFallback={() => {
                  setEmbedded(null);
                  void pay(true);
                }}
              />
            </div>
          ) : busy ? (
            <p role="status" className="mt-5 flex items-center justify-center gap-2 py-6 text-[0.875rem] text-[var(--muted)]">
              <Spinner size={16} /> {t("plat.checkout.formLoading")}
            </p>
          ) : accepted && error ? (
            <Button block size="lg" variant="secondary" className="mt-5" onClick={() => void pay()}>
              {t("plat.common.tryAgain")}
            </Button>
          ) : (
            <p className="mt-3 text-[0.75rem] leading-5 text-[var(--muted)]">
              {t("plat.checkout.acceptToPay")} {t("plat.checkout.hostedNote")}
            </p>
          )}
        </section>
      </main>
    </>
  );
}
