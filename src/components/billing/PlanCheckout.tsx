"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { preconnect } from "react-dom";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { closeCheckout, returnPathOf } from "@/lib/checkout";
import { matchesTrialDisclosure, type TrialDisclosure } from "@/lib/trial-disclosure";
import { planName } from "@/lib/plans";
import { formatDate } from "@/lib/format";
import { formatAgorot, type Cycle } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { payErrorText } from "@/lib/payment-errors";
import { ApiError, api } from "@/lib/store";
import { CheckoutFrame, PillButton, useFrameBusy } from "./CheckoutSheet";
import { InlineShell, PayButton, PaymentForm, stripeFor, type PaymentSession } from "./PaymentForm";
import { SavedCardCvc, type CvcHandle } from "./SavedCardCvc";
import { CheckoutPromises, RefundAssurance } from "./CheckoutAssurance";

/**
 * Buying a plan. Spec §14, FR-BIL-010, -011, -013, -014, -016.
 *
 * One component for the payment dialog that every plan button opens
 * (CheckoutDialogHost) and for /checkout, the deep link that renders the same
 * thing as a page — so the two cannot drift apart.
 *
 * Everything is one compact card (CheckoutFrame). A new subscription — the
 * onboarding trial's paywall above all — is a single column: the header says
 * what today costs ("לא תחויבו היום" for a trial), and a short renewal
 * amount and first-charge date sit beside the consent and confirm button. If
 * matching trial terms were displayed on the preceding offer page (onboarding's
 * "how it works"), the dialog does not repeat them. The
 * payment form stacks the device's wallet over the card, then the consent
 * line and the one button, the cancellation terms one tap away, and four
 * things the customer can count on. A purchase paid today has the same shape
 * with its own wording, so a trial and a purchase read alike. The figures are
 * the live Checkout Session's once it has loaded, the server's quote
 * (GET /billing/checkout/quote) until then; both come from the plan row it
 * charges from.
 *
 * A workspace that already pays switches plan in the same card: no card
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

const quotePath = (plan: string, interval: Cycle) =>
  `/billing/checkout/quote?plan_code=${encodeURIComponent(plan)}&interval=${interval}`;

/**
 * A quote the screen behind the dialog fetched moments ago (onboarding's
 * trial step shows its terms from it) is reused once when the dialog opens,
 * so opening does not wait on the same request again. Older than this, the
 * dialog asks afresh; either way the server re-checks every figure when it
 * opens the checkout.
 */
const QUOTE_REUSE_MS = 5 * 60_000;
const recentQuotes = new Map<string, { at: number; quote: Promise<unknown> }>();

/**
 * GET /billing/checkout/quote for a screen that may open the dialog next,
 * kept for it. Stripe.js starts loading at the same time, so the payment
 * form does not wait for the script after the press.
 */
export function prefetchCheckoutQuote<T>(plan: string, interval: Cycle, locale: "he" | "en"): Promise<T> {
  const id = `${plan}:${interval}`;
  const quote = api<T>(quotePath(plan, interval));
  recentQuotes.set(id, { at: Date.now(), quote });
  quote.catch(() => {
    if (recentQuotes.get(id)?.quote === quote) recentQuotes.delete(id);
  });
  const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if (publishableKey) {
    preconnect("https://api.stripe.com", { crossOrigin: "anonymous" });
    stripeFor(publishableKey, locale).catch(() => {});
  }
  return quote;
}

function takeRecentQuote(plan: string, interval: Cycle): Promise<Quote> | null {
  const id = `${plan}:${interval}`;
  const hit = recentQuotes.get(id);
  recentQuotes.delete(id);
  return hit && Date.now() - hit.at < QUOTE_REUSE_MS ? (hit.quote as Promise<Quote>) : null;
}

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
  trialDisclosure,
  returnUrl,
  onDone,
  onClose = closeCheckout,
}: {
  plan: string;
  interval: Cycle;
  variant: "page" | "dialog";
  /** Which title to show while the quote loads: a switch's, or a purchase's. */
  hint?: "new" | "change";
  trialDisclosure?: TrialDisclosure;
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
    (takeRecentQuote(code, interval) ?? api<Quote>(quotePath(code, interval)))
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
  const frame = (title: string, node: ReactNode, subtitle?: ReactNode) =>
    variant === "dialog" ? (
      <CheckoutFrame title={title} subtitle={subtitle} onClose={onClose} fullOnMobile>
        {node}
      </CheckoutFrame>
    ) : (
      <div className="mx-auto max-w-[460px]">{node}</div>
    );

  const mode = quote?.mode ?? hint;
  if (quote === undefined) {
    return frame(t(mode === "change" ? "plat.checkout.switchTitle" : "plat.checkout.orderSummary"), <PlanCheckoutSkeleton />);
  }

  if (!quote || quote.blocked) {
    return frame(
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
      t("plat.checkout.switchTitle"),
      <SwitchPlan quote={quote} name={name} code={code} interval={interval} onDone={onDone} />,
      <>
        <bdi>{name}</bdi> · {billed}
      </>,
    );
  }

  const trial = !!quote.trial_end;
  return frame(
    trial ? t("plat.checkout.trialTitle") : t("plat.checkout.planTitle", { plan: name }),
    <NewSubscription
      quote={quote}
      termsAlreadyShown={variant === "dialog" && matchesTrialDisclosure(trialDisclosure, quote)}
      name={name}
      code={code}
      interval={interval}
      returnUrl={returnUrl}
      onDone={onDone}
    />,
    trial
      ? t("plat.checkout.trialSubtitle")
      : t("plat.checkout.chargedTodayLine", {
          amount: formatAgorot(quote.charge_today_agorot ?? quote.period_charge_agorot, t.locale) ?? "",
        }),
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

/**
 * A new subscription, in the compact dialog: the payment form as stacked
 * rows with the device's wallet first, a short price/date/cancellation summary
 * beside the existing consent and confirm button (omitted when the offer page
 * already showed the same terms), detailed terms one tap away, and what the
 * customer can count on. The figures are the live Checkout Session's once it
 * has loaded, the server's quote (GET /billing/checkout/quote) until then.
 */
function NewSubscription({
  quote: q,
  termsAlreadyShown,
  name,
  code,
  interval,
  returnUrl,
  onDone,
}: {
  quote: Quote;
  termsAlreadyShown: boolean;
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
  const [attempt, setAttempt] = useState(0);
  // One checkout per opening: React's development double effect reuses the
  // request in flight rather than opening (and expiring) a second.
  const pending = useRef<{ attempt: number; request: Promise<CheckoutResponse> } | null>(null);

  const trial = !!q.trial_end;
  const dueToday = q.charge_today_agorot ?? q.period_charge_agorot;
  const money = (agorot: number | null | undefined) => formatAgorot(agorot, t.locale) ?? "";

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
  // The pay press, recorded as consent before the payment is confirmed.
  async function recordConsent() {
    if (!session) throw new Error("no checkout");
    await api("/billing/checkout/consent", {
      method: "POST",
      json: { session_id: session.id, plan_code: code, interval, button, locale: t.locale },
    });
  }

  const cadence = t(q.interval === "annual" ? "plat.checkout.cadenceAnnual" : "plat.checkout.cadenceMonthly");
  const hasDifferentFirstCharge = trial && q.first_charge_agorot !== q.period_charge_agorot;
  const renewal = t(
    trial
      ? hasDifferentFirstCharge ? "plat.checkout.compactTrialFirstCharge" : "plat.checkout.compactTrialTerms"
      : "plat.checkout.compactPaidTerms",
    {
      amount: money(q.period_charge_agorot),
      first: money(q.first_charge_agorot),
      cadence,
      date: formatDate(trial ? q.first_charge_at : q.renews_at, t.locale),
    },
  );
  // Keep the material terms next to every confirming action, including the
  // hosted fallback. This shares the existing consent area; no extra step.
  // When the offer page already showed these exact terms ("how it works" in
  // onboarding, matched by matchesTrialDisclosure), the dialog does not repeat them.
  const consentWithBilling = (textKey: TKey) => (
    <div className="space-y-2">
      {termsAlreadyShown ? null : (
        <div className="text-center text-[13px] leading-5 text-[var(--ink-2)]" data-checkout-price="">
          <p className="font-medium text-[var(--ink)]">
            <bdi>{name}</bdi> · {trial
              ? t("plat.checkout.compactTrialToday", { amount: money(dueToday), days: q.trial_days ?? 0 })
              : t("plat.checkout.chargedTodayLine", { amount: money(dueToday) })}
          </p>
          <p>{renewal}</p>
        </div>
      )}
      <ConsentLine textKey={textKey} />
    </div>
  );
  const hostedConsent = consentWithBilling("plat.checkout.consent.hosted");

  return (
    <div>
      <CheckoutPromises trial={trial} />
      <p className="mb-3 text-center text-[0.78rem] leading-5 text-[var(--muted)]">{t("plat.checkout.debitUnsupported")}</p>
      {session ? (
        <PaymentForm
          layout="accordion"
          session={session}
          amountAgorot={dueToday}
          payLabel={payLabel}
          consent={consentWithBilling(consentKey)}
          fallbackConsent={hostedConsent}
          beforeConfirm={recordConsent}
          onPaid={() => onDone({ kind: "paid", planName: name })}
          onFallback={() => void hostedPage()}
        />
      ) : (
        <InlineShell
          loading={opening ? t("plat.checkout.formLoading") : null}
          message={hostedOnly && !opening ? t("plat.checkout.formFailed") : null}
          error={error ? t(error) : null}
          consent={hostedOnly ? hostedConsent : consentWithBilling(consentKey)}
          action={
            hostedOnly ? (
              <PayButton disabled={opening} onClick={() => void hostedPage()}>
                {t("plat.checkout.openPaymentPage")}
              </PayButton>
            ) : error ? (
              <PayButton onClick={() => setAttempt((n) => n + 1)}>{t("plat.common.tryAgain")}</PayButton>
            ) : (
              <PayButton disabled>{payLabel(money(dueToday))}</PayButton>
            )
          }
        />
      )}

      {/* The cancellation right and the VAT split (§14), one tap away. */}
      <details className="group mt-3 text-center text-[0.78rem] leading-5 text-[var(--muted)]">
        <summary className="cursor-pointer list-none font-medium text-[var(--accent-brand)] underline underline-offset-2 [&::-webkit-details-marker]:hidden">
          {t("plat.checkout.cancelDisclosure")}
        </summary>
        <div className="mt-2 space-y-1.5 text-start">
          <p>{t("plat.checkout.cancelTerms", { trialNote: trial ? t("plat.checkout.trialNote") : "" })}</p>
          {!termsAlreadyShown && q.net_agorot !== null && q.vat_agorot !== null ? (
            <p>
              {t.rich("plat.checkout.vatBreakdown", {
                total: <bdi>{money(q.period_charge_agorot)}</bdi>,
                net: <bdi>{money(q.net_agorot)}</bdi>,
                vat: <bdi>{money(q.vat_agorot)}</bdi>,
                rate: <bdi>{q.vat_rate_percent}%</bdi>,
              })}
            </p>
          ) : null}
        </div>
      </details>

      <RefundAssurance className="mt-4" />
    </div>
  );
}
