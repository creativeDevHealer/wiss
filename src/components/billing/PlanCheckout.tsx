"use client";

import type { StripeCheckoutSession } from "@stripe/stripe-js";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Crown } from "@/components/icons";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { BrandLockup } from "@/lib/brand";
import { closeCheckout, returnPathOf } from "@/lib/checkout";
import { planHighlights, planName } from "@/lib/plans";
import { formatAgorot, formatHours, formatIsraelDate, formatSessionLength, usePlans, type Cycle } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { payErrorText } from "@/lib/payment-errors";
import { ApiError, api } from "@/lib/store";
import { CheckoutFrame, PillButton, useFrameBusy } from "./CheckoutSheet";
import { PaymentForm, TabsButton, TabsShell, stripeFor, type PaymentSession } from "./PaymentForm";
import { SavedCardCvc, type CvcHandle } from "./SavedCardCvc";

/**
 * Buying a plan. Spec §14, FR-BIL-010, -011, -013, -014, -016.
 *
 * One component for the payment dialog that every plan button opens
 * (CheckoutDialogHost) and for /checkout, the deep link that renders the same
 * thing as a page — so the two cannot drift apart.
 *
 * A new subscription is the wide order summary of the reference the owner
 * chose (LabelCRM's trial dialog): the payment form on one side; on the other
 * the plan card — the trial, the price a month and the year it bills, the
 * first charge and its date, VAT and the cancellation right — and what the
 * plan includes. On a phone: plan, form, inclusions. The figures are the
 * live Checkout Session's once it has loaded, the server's quote
 * (GET /billing/checkout/quote) until then; both come from the plan row it
 * charges from.
 *
 * A workspace that already pays switches plan in the compact dialog: no card
 * form, a short summary, and one button that charges the card the provider
 * already holds, with the outcome said there.
 *
 * Consent (§14, server/billing-consent.ts): no box to tick. Right above each
 * button that commits sits one line naming it ("בלחיצה על „לתשלום” אני
 * מאשר/ת…"), and the press is the consent. The payment form loads as soon as
 * the dialog opens — its checkout is opened with nothing accepted on it — and
 * its pay press records the consent (POST /billing/checkout/consent) before
 * the payment is confirmed; if that record cannot be written, nothing is
 * charged. The plan switch and the hosted page send the acceptance with the
 * press's own request.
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
  hint = "new",
  returnUrl,
  onDone,
  onClose = closeCheckout,
}: {
  plan: string;
  interval: Cycle;
  variant: "page" | "dialog";
  /** Which frame to show while the quote loads: a switch is compact, a purchase wide. */
  hint?: "new" | "change";
  /** Where a payment method that leaves the page comes back to. */
  returnUrl: string;
  onDone: (done: PlanCheckoutDone) => void;
  onClose?: () => void;
}) {
  const t = useT();
  const [quote, setQuote] = useState<Quote | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<LoadError | null>(null);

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

  // The dialog's frame, or none on the page. A function, not a component, so
  // the payment form inside is never remounted by a re-render.
  const frame = (layout: "compact" | "wide", title: string, node: ReactNode, subtitle?: ReactNode) =>
    variant === "dialog" ? (
      <CheckoutFrame layout={layout} title={title} subtitle={subtitle} onClose={onClose}>
        {node}
      </CheckoutFrame>
    ) : layout === "compact" ? (
      <div className="mx-auto max-w-[440px]">{node}</div>
    ) : (
      node
    );

  const mode = quote?.mode ?? hint;
  if (quote === undefined) {
    return frame(
      mode === "change" ? "compact" : "wide",
      t(mode === "change" ? "plat.checkout.switchTitle" : "plat.checkout.orderSummary"),
      <PlanCheckoutSkeleton />,
    );
  }

  if (!quote || quote.blocked) {
    return frame(
      "compact",
      t("plat.checkout.orderSummary"),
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
          <span className="contents" onClick={variant === "dialog" ? onClose : undefined}>
            <ButtonLink size="sm" variant="ghost" href={quote?.blocked === "free_plan" ? "/settings?tab=billing" : "/pricing"}>
              {quote?.blocked === "free_plan" ? t("plat.common.toBillingSettings") : t("plat.checkout.toPlans")}
            </ButtonLink>
          </span>
        </div>
      </div>,
    );
  }

  const name = planName(quote.plan_code, quote.display_name, t.locale) ?? quote.display_name;
  const billed = t(quote.interval === "annual" ? "plat.checkout.billedAnnual" : "plat.checkout.billedMonthly");

  if (quote.mode === "change") {
    return frame(
      "compact",
      t("plat.checkout.switchTitle"),
      <SwitchPlan quote={quote} name={name} code={code} interval={interval} onDone={onDone} />,
      <>
        <bdi>{name}</bdi> · {billed}
      </>,
    );
  }

  return frame(
    "wide",
    t("plat.checkout.orderSummary"),
    <NewSubscription quote={quote} name={name} code={code} interval={interval} returnUrl={returnUrl} onDone={onDone} />,
  );
}

/** The consent line above a committing button, naming it (§14). */
function ConsentLine({ textKey, plan }: { textKey: TKey; plan?: string }) {
  const t = useT();
  const link = (href: string, key: TKey) => (
    <Link href={href} target="_blank" className="font-medium text-[var(--accent-brand)] underline underline-offset-2">
      {t(key)}
    </Link>
  );
  return (
    <p className="text-center text-[0.78rem] leading-5 text-[var(--muted)]" data-consent={textKey}>
      {t.rich(textKey, {
        terms: link("/terms", "plat.checkout.termsLink"),
        privacy: link("/privacy", "plat.checkout.privacyLink"),
        ...(plan ? { plan: <bdi>{plan}</bdi> } : {}),
      })}
    </p>
  );
}

/** The checkout's own refusals, in sentences of ours. */
function checkoutError(err: unknown): TKey {
  const reason = err instanceof ApiError ? ((err.meta?.code as string | undefined) ?? err.code) : "";
  return reason === "price_unavailable" || reason === "psp_price_missing"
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
              : reason === "switch_unsupported"
                ? "plat.checkout.errorSwitchUnsupported"
                : "plat.checkout.errorGeneric";
}

/**
 * A refusal from the server as a sentence: a card refused at the provider in
 * the payment wording (payment-errors.ts, from the problem's psp_code and
 * decline_code), anything else as checkoutError says.
 */
function serverErrorText(t: ReturnType<typeof useT>, err: unknown): string {
  if (err instanceof ApiError) {
    const meta = err.meta ?? {};
    const declined = meta.code === "card_declined" || typeof meta.decline_code === "string";
    if (declined) {
      return payErrorText(t, {
        type: "card_error",
        code: (meta.psp_code as string | undefined) ?? "card_declined",
        declineCode: (meta.decline_code as string | undefined) ?? null,
        outcome: (meta.outcome as string | undefined) ?? null,
      });
    }
  }
  const key = checkoutError(err);
  // A refusal with no sentence of its own names its code, so the next one is
  // diagnosable from a screenshot instead of a guess (a 409 read only as
  // "couldn't open the payment page" on 14 October).
  const reason = err instanceof ApiError ? ((err.meta?.code as string | undefined) ?? err.code) : null;
  return key === "plat.checkout.errorGeneric" && reason ? `${t(key)} (${reason})` : t(key);
}

type CheckoutResponse = {
  checkout_id?: string;
  url?: string | null;
  client_secret?: string | null;
  publishable_key?: string | null;
  updated?: boolean;
  /** A plan switch that waits on its payment: confirm it here. */
  pending?: boolean;
  payment?: {
    client_secret: string | null;
    payment_method: string | null;
    intent_status: string | null;
    hosted_invoice_url: string | null;
    error_code: string | null;
    decline_code: string | null;
    outcome: string | null;
  };
};

/**
 * POST /billing/checkout. `accepted` only from a press the consent line names
 * (the switch, the hosted page): opening the payment form accepts nothing.
 */
function postCheckout(
  code: string,
  interval: Cycle,
  opts: { hosted?: boolean; accepted?: boolean; returnUrl?: string; locale?: string } = {},
) {
  return api<CheckoutResponse>("/billing/checkout", {
    method: "POST",
    json: {
      plan_code: code,
      interval,
      ...(opts.accepted ? { accepted_terms: true } : {}),
      ...(opts.hosted ? { hosted: true } : {}),
      // Set on the session: confirm() may not pass its own (see lib/checkout).
      ...(opts.returnUrl ? { return_path: returnPathOf(opts.returnUrl) } : {}),
      // The consent the press records is written in the language it was read in.
      ...(opts.locale ? { locale: opts.locale } : {}),
    },
  });
}

/** POST /billing/switch/preview: what the switch charges today, and the card. */
interface SwitchPreview {
  charge_agorot: number;
  currency: string;
  card: { brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null } | null;
  publishable_key: string | null;
}

/**
 * A workspace already paying: the switch, charged to the saved card.
 *
 * A switch that charges today asks for that card's CVC (SavedCardCvc). The
 * press — the consent, with `accepted_terms` — asks the server for the switch,
 * which the provider makes as a pending update: nothing changes until it is
 * paid. If its attempt did not complete (Radar, the bank's 3-D Secure), the
 * payment is confirmed here with the CVC and the bank's challenge; only once
 * it succeeds is the plan read back (POST /billing/sync) and the switch said
 * done. A switch that charges nothing today is a plain confirm.
 */
function SwitchPlan({
  quote: q,
  name,
  code,
  interval,
  onDone,
}: {
  quote: Quote;
  name: string;
  code: string;
  interval: Cycle;
  onDone: (done: PlanCheckoutDone) => void;
}) {
  const t = useT();
  const setFrameBusy = useFrameBusy();
  const [preview, setPreview] = useState<SwitchPreview | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cvcComplete, setCvcComplete] = useState(false);
  const [cvcFailed, setCvcFailed] = useState(false);
  const [hostedUrl, setHostedUrl] = useState<string | null>(null);
  const cvcRef = useRef<CvcHandle | null>(null);
  /** A switch already asked for and waiting on its payment: a retry confirms it again. */
  const pendingRef = useRef<{ clientSecret: string; paymentMethod: string | null; publishableKey: string | null } | null>(null);
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const cadence = t(q.interval === "annual" ? "plat.checkout.cadenceAnnual" : "plat.checkout.cadenceMonthly");
  const locale = t.locale === "en" ? "en" : "he";

  useEffect(() => {
    let live = true;
    api<SwitchPreview>("/billing/switch/preview", { method: "POST", json: { plan_code: code, interval } })
      .then((p) => live && setPreview(p))
      // Unknown: the press still switches safely (the server previews again
      // and never applies unpaid); there is just no CVC to ask for up front.
      .catch(() => live && setPreview(null));
    return () => {
      live = false;
    };
  }, [code, interval]);

  const charge = preview?.charge_agorot ?? null;
  const asksCvc = !!preview && preview.charge_agorot > 0 && !!preview.card && !!preview.publishable_key && !cvcFailed;

  async function finish() {
    // Read the paid switch back now rather than wait for the webhook.
    await api("/billing/sync", { method: "POST" }).catch(() => {});
    onDone({ kind: "changed", planName: name });
  }

  // The press is the consent: its request carries the acceptance (§14).
  async function confirm() {
    setBusy(true);
    setFrameBusy(true);
    setError(null);
    try {
      let pending = pendingRef.current;
      if (!pending) {
        const res = await postCheckout(code, interval, { accepted: true, locale });
        if (res.updated) {
          await finish();
          return;
        }
        if (!res.pending || !res.payment) throw new Error("the switch neither applied nor waits on a payment");
        if (!res.payment.client_secret) {
          // Nothing to confirm here: the provider's own invoice page takes it.
          setHostedUrl(res.payment.hosted_invoice_url);
          setError(serverErrorText(t, null));
          return;
        }
        pending = {
          clientSecret: res.payment.client_secret,
          paymentMethod: res.payment.payment_method,
          publishableKey: res.publishable_key ?? preview?.publishable_key ?? null,
        };
        pendingRef.current = pending;
        setHostedUrl(res.payment.hosted_invoice_url);
      }

      const handle = cvcRef.current;
      const stripe = handle?.stripe ?? (pending.publishableKey ? await stripeFor(pending.publishableKey, locale) : null);
      if (!stripe) throw new Error("payment script unavailable");
      setVerifying(true);
      // With the card's CVC, and the bank's 3-D Secure challenge if it asks.
      const result = await stripe.confirmCardPayment(pending.clientSecret, {
        ...(pending.paymentMethod ? { payment_method: pending.paymentMethod } : {}),
        ...(handle ? { payment_method_options: { card: { cvc: handle.cvc } } } : {}),
      });
      if (result.error) {
        console.error("[checkout] switch payment refused", result.error);
        setError(
          payErrorText(t, {
            type: result.error.type,
            code: result.error.code,
            declineCode: result.error.decline_code,
            message: result.error.message,
          }),
        );
        return;
      }
      const status = result.paymentIntent?.status;
      if (status !== "succeeded" && status !== "processing") throw new Error(`payment ${status ?? "unknown"}`);
      pendingRef.current = null;
      await finish();
    } catch (err) {
      setError(serverErrorText(t, err));
    } finally {
      setBusy(false);
      setVerifying(false);
      setFrameBusy(false);
    }
  }

  const button = busy
    ? t(verifying ? "plat.checkout.switchVerifying" : "plat.common.updating")
    : t("plat.checkout.switchTo", { plan: name });

  return (
    <>
      <div className="rounded-2xl bg-[var(--sunken)] px-4 py-3 text-[0.84rem] leading-6 text-[var(--ink-2)]" aria-live="polite">
        {preview === undefined ? (
          <Skeleton w="60%" h={16} />
        ) : charge !== null ? (
          <p className="font-semibold text-[var(--ink)]">
            {charge > 0
              ? t.rich("plat.checkout.switchChargeToday", { amount: <bdi className="font-bold">{money(charge)}</bdi> })
              : t("plat.checkout.switchNoCharge")}
          </p>
        ) : null}
        {q.ends_trial ? (
          <p className="mt-1">{t("plat.checkout.endsTrialNotice")}</p>
        ) : (
          <p className="mt-1">{t.rich("plat.checkout.changeNotice", { amount: <bdi>{money(q.period_charge_agorot)}</bdi>, cadence })}</p>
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

      {preview && preview.charge_agorot > 0 && !preview.card ? (
        <p role="alert" className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
          {t("plat.checkout.switchNoCard")}
        </p>
      ) : null}

      {asksCvc && preview?.card && preview.publishable_key ? (
        <div className="mt-4">
          <SavedCardCvc
            publishableKey={preview.publishable_key}
            card={preview.card}
            disabled={busy}
            onReady={(handle) => {
              cvcRef.current = handle;
            }}
            onComplete={setCvcComplete}
            onFailed={() => setCvcFailed(true)}
          />
          <p className="mt-2 text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.switchPaidOnly")}</p>
        </div>
      ) : null}
      {cvcFailed ? (
        <p className="mt-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">{t("plat.checkout.switchFormFailed")}</p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
      {error && hostedUrl ? (
        <a
          href={hostedUrl}
          className="mt-2 inline-block text-[0.8125rem] font-medium text-[var(--accent-brand)] underline underline-offset-2"
        >
          {t("plat.checkout.switchOpenInvoice")}
        </a>
      ) : null}

      <div className="mt-4">
        <ConsentLine textKey="plat.checkout.consent.switch" plan={name} />
      </div>
      <PillButton
        className="mt-2.5"
        busy={busy}
        disabled={busy || preview === undefined || (asksCvc && !cvcComplete) || (!!preview && preview.charge_agorot > 0 && !preview.card)}
        onClick={() => void confirm()}
      >
        {button}
      </PillButton>
      <p className="mt-3 text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.savedCardNote")}</p>
    </>
  );
}

/** A new subscription: the form, the plan card and what it includes. */
function NewSubscription({
  quote: q,
  name,
  code,
  interval,
  returnUrl,
  onDone,
}: {
  quote: Quote;
  name: string;
  code: string;
  interval: Cycle;
  returnUrl: string;
  onDone: (done: PlanCheckoutDone) => void;
}) {
  const t = useT();
  const [opening, setOpening] = useState(true);
  const [error, setError] = useState<TKey | null>(null);
  /** The server would not open the form here (no publishable key): the hosted page is the way. */
  const [hostedOnly, setHostedOnly] = useState(false);
  const [session, setSession] = useState<(PaymentSession & { id: string }) | null>(null);
  const [live, setLive] = useState<StripeCheckoutSession | null>(null);
  const [attempt, setAttempt] = useState(0);
  // One checkout per opening: React's development double effect reuses the
  // request in flight rather than opening (and expiring) a second.
  const pending = useRef<{ attempt: number; request: Promise<CheckoutResponse> } | null>(null);

  const trialDays = live?.recurring?.trial?.trialPeriodDays ?? (q.trial_end ? q.trial_days : null);
  const trial = !!q.trial_end;
  const dueToday = q.charge_today_agorot ?? q.period_charge_agorot;

  // The form loads as the dialog opens; nothing is accepted by opening it.
  useEffect(() => {
    let current = true;
    if (pending.current?.attempt !== attempt) {
      pending.current = { attempt, request: postCheckout(code, interval, { returnUrl }) };
    }
    setOpening(true);
    setError(null);
    pending.current.request
      .then((res) => {
        if (!current) return;
        if (res.client_secret && res.publishable_key && res.checkout_id) {
          setSession({ id: res.checkout_id, clientSecret: res.client_secret, publishableKey: res.publishable_key });
        } else if (res.url) {
          window.location.href = res.url;
        } else {
          throw new Error("no checkout form or page in the response");
        }
      })
      .catch((err) => {
        if (!current) return;
        // Without a publishable key the server offers only its hosted page,
        // whose press is the consent and must carry it.
        if (err instanceof ApiError && err.meta?.field === "accepted_terms") setHostedOnly(true);
        else setError(checkoutError(err));
      })
      .finally(() => {
        if (current) setOpening(false);
      });
    return () => {
      current = false;
    };
  }, [code, interval, attempt]);

  // The hosted page: its press is the consent, sent with the request.
  async function hostedPage() {
    setSession(null);
    setOpening(true);
    setError(null);
    try {
      const res = await postCheckout(code, interval, { hosted: true, accepted: true });
      if (!res.url) throw new Error("no checkout page");
      window.location.href = res.url;
    } catch (err) {
      setError(checkoutError(err));
      setOpening(false);
    }
  }

  const button = trial ? "start_trial" : "pay";
  const consentKey: TKey = trial ? "plat.checkout.consent.startFree" : "plat.checkout.consent.pay";
  const payLabel = (amount: string) => (trial ? t("plat.checkout.startFree") : t("plat.checkout.payNow", { amount }));
  const hostedConsent = <ConsentLine textKey="plat.checkout.consent.hosted" />;

  // The pay press, recorded as consent before the payment is confirmed.
  async function recordConsent() {
    if (!session) throw new Error("no checkout");
    await api("/billing/checkout/consent", {
      method: "POST",
      json: { session_id: session.id, plan_code: code, interval, button, locale: t.locale },
    });
  }

  return (
    <div className="grid gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-x-8">
      <PlanCard quote={q} name={name} live={live} trialDays={trialDays} className="lg:col-start-2 lg:row-start-1" />

      <section className="flex flex-col lg:col-start-1 lg:row-span-2 lg:row-start-1 lg:border-e lg:border-[var(--line)] lg:pe-8">
        <h3 className="text-[1.5rem] font-extrabold leading-tight text-[var(--ink)] sm:text-[1.75rem]">
          {t(trial ? "plat.checkout.verifyHeading" : "plat.checkout.purchaseHeading")}
        </h3>
        <p className="mt-2 text-[0.9rem] leading-relaxed text-[var(--ink-2)]">
          {trial ? t("plat.checkout.verifyLead") : t("plat.checkout.purchaseLead", { plan: name })}
        </p>

        <div className="mt-6">
          <p className="text-[0.9375rem] font-bold text-[var(--ink)]">{t("plat.checkout.paymentDetails")}</p>
          <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
            {trialDays
              ? t("plat.checkout.noChargeTrial", { days: trialDays })
              : t("plat.checkout.chargedTodayLine", { amount: formatAgorot(dueToday, t.locale) ?? "" })}
          </p>
          {session ? (
            <PaymentForm
              layout="tabs"
              session={session}
              amountAgorot={dueToday}
              payLabel={payLabel}
              consent={<ConsentLine textKey={consentKey} />}
              fallbackConsent={hostedConsent}
              beforeConfirm={recordConsent}
              onSession={(s) => setLive(s)}
              onPaid={() => onDone({ kind: "paid", planName: name })}
              onFallback={() => void hostedPage()}
            />
          ) : (
            <TabsShell
              loading={opening ? t("plat.checkout.formLoading") : null}
              message={hostedOnly && !opening ? t("plat.checkout.formFailed") : null}
              error={error ? t(error) : null}
              consent={hostedOnly ? hostedConsent : <ConsentLine textKey={consentKey} />}
              action={
                hostedOnly ? (
                  <TabsButton disabled={opening} onClick={() => void hostedPage()}>
                    {t("plat.checkout.openPaymentPage")}
                  </TabsButton>
                ) : error ? (
                  <TabsButton onClick={() => setAttempt((n) => n + 1)}>{t("plat.common.tryAgain")}</TabsButton>
                ) : (
                  <TabsButton disabled>{payLabel(formatAgorot(dueToday, t.locale) ?? "")}</TabsButton>
                )
              }
            />
          )}
        </div>
      </section>

      <Included quote={q} className="lg:col-start-2 lg:row-start-2" />
    </div>
  );
}

/**
 * The plan card. The year's charge is the live session's next invoice once it
 * has loaded (it is what the provider will take), the quote's until then; the
 * monthly figure is the headline, the yearly total explained beneath it.
 */
function PlanCard({
  quote: q,
  name,
  live,
  trialDays,
  className,
}: {
  quote: Quote;
  name: string;
  live: StripeCheckoutSession | null;
  trialDays: number | null;
  className: string;
}) {
  const t = useT();
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale);
  const date = (iso: string) => formatIsraelDate(iso, t.locale);
  const recurring = live?.recurring;
  const divisor = live?.minorUnitsAmountDivisor || 100;
  const liveNext =
    recurring && live?.currency.toLowerCase() === "ils" && recurring.dueNext.total.minorUnitsAmount > 0
      ? Math.round((recurring.dueNext.total.minorUnitsAmount * 100) / divisor)
      : null;
  const period = liveNext ?? q.period_charge_agorot;
  const annual = q.interval === "annual";
  const perMonth = period === null ? q.per_month_agorot : annual ? Math.round(period / 12) : period;

  return (
    <div className={`rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-4 sm:p-5 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <BrandLockup size={26} />
        <span className="rounded-full bg-[var(--tint-brand)] px-3 py-1 text-[0.75rem] font-bold text-[var(--accent-brand-strong)]">
          {t("plat.checkout.planTitle", { plan: name })}
        </span>
      </div>

      {trialDays ? (
        <>
          <div className="mt-4 flex justify-center">
            <span className="inline-flex items-center gap-2 rounded-xl bg-[var(--color-ok-soft)] px-5 py-2.5 text-[1.125rem] font-bold text-[var(--color-ok)]">
              <Crown size={20} variant="Bold" />
              {t("plat.checkout.trialHeadline")}
            </span>
          </div>
          <p className="mt-3 text-center text-[0.84rem] font-semibold text-[var(--color-ok)]">
            {t("plat.checkout.trialFree", { days: trialDays })}
          </p>
          <p className="mt-3 text-center text-[0.8125rem] text-[var(--ink-2)]">
            {t("plat.checkout.afterTrialStarts", { days: trialDays, plan: name })}
          </p>
        </>
      ) : null}

      <p className={`${trialDays ? "mt-1" : "mt-4"} text-center text-[var(--ink)]`}>
        <bdi className="text-[1.375rem] font-extrabold">{money(perMonth)}</bdi>{" "}
        <span className="text-[0.8125rem] text-[var(--ink-2)]">{t("plat.checkout.perMonthShort")}</span>
      </p>
      <p className="mt-0.5 text-center text-[0.78rem] text-[var(--muted)]">
        {annual ? t.rich("plat.checkout.yearlyTotal", { total: <bdi>{money(period)}</bdi> }) : t("plat.checkout.monthlyNote")}
        {annual && q.saving ? (
          <>
            {" "}
            {t.rich("plat.checkout.savingPerYear", {
              saving: <bdi>{money(q.saving.agorot_per_year)}</bdi>,
              percent: <bdi>{q.saving.percent}%</bdi>,
            })}
          </>
        ) : null}
      </p>

      {/* FR-BIL-016 / §14: the exact charge and its date, VAT and the
          cancellation right, on the screen that takes the card. */}
      <div className="mt-4 space-y-1.5 border-t border-[var(--line)] pt-3 text-[0.75rem] leading-5 text-[var(--muted)]">
        {q.trial_end ? (
          <p className="text-[var(--ink-2)]">
            {t.rich("plat.checkout.firstCharge", { amount: <bdi>{money(period)}</bdi>, date: <bdi>{date(q.first_charge_at)}</bdi> })}
          </p>
        ) : (
          <p className="text-[var(--ink-2)]">
            {t("plat.checkout.chargedToday")}: <bdi className="font-bold">{money(q.charge_today_agorot ?? period)}</bdi>.{" "}
            {t.rich("plat.checkout.nextChargeOn", { date: <bdi>{date(q.renews_at)}</bdi> })}
          </p>
        )}
        {q.net_agorot !== null && q.vat_agorot !== null ? (
          <p>
            {t.rich("plat.checkout.vatBreakdown", {
              total: <bdi>{money(q.period_charge_agorot)}</bdi>,
              net: <bdi>{money(q.net_agorot)}</bdi>,
              vat: <bdi>{money(q.vat_agorot)}</bdi>,
              rate: <bdi>{q.vat_rate_percent}%</bdi>,
            })}
          </p>
        ) : null}
        <p>{t("plat.checkout.cancelTerms", { trialNote: q.trial_end ? t("plat.checkout.trialNote") : "" })}</p>
      </div>
    </div>
  );
}

/** "מה כלול בחבילה?" — the plan's own highlights, from the live plan row. */
function Included({ quote: q, className }: { quote: Quote; className: string }) {
  const t = useT();
  const { byCode } = usePlans();
  const plan = byCode(q.plan_code);
  const lines = plan ? planHighlights(plan, t.locale) : [];
  const shown = lines.length
    ? lines
    : [
        t("plat.plans.hoursPerMonth", { hours: formatHours(q.quota_seconds, t.locale) }),
        t("plat.plans.sessionUpTo", { length: formatSessionLength(q.max_session_seconds, t.locale) }),
        q.seats_included === 1 ? t("plat.plans.oneUser") : t("plat.plans.upToUsers", { n: q.seats_included }),
      ];
  return (
    <div className={`rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-4 sm:p-5 ${className}`}>
      <p className="text-[1rem] font-bold text-[var(--ink)]">{t("plat.checkout.included")}</p>
      <ul className="mt-3 grid gap-2.5">
        {shown.map((line) => (
          <li key={line} className="flex items-start gap-2.5 text-[0.875rem] leading-5 text-[var(--ink-2)]">
            <FilledCheck />
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A brand disc with a white tick. */
function FilledCheck() {
  return (
    <svg width={20} height={20} viewBox="0 0 20 20" aria-hidden="true" className="shrink-0 text-[var(--accent-brand)]">
      <circle cx="10" cy="10" r="10" fill="currentColor" />
      <path d="M6 10.3 8.6 12.8 14 7.4" fill="none" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
