"use client";

import { useCallback, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Close, TickCircle } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import {
  PAID_PARAM,
  announceBillingChanged,
  closeCheckout,
  useCheckoutRequest,
  type CheckoutRequest,
} from "@/lib/checkout";
import { planName } from "@/lib/plans";
import { formatAgorot, lastValidDay, refreshQuotaStatus } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api, useStore } from "@/lib/store";
import { CheckoutSheet, SheetFooterContext } from "./CheckoutSheet";
import { PaymentForm, type PaymentSession } from "./PaymentForm";
import { PlanCheckout } from "./PlanCheckout";

/**
 * The payment dialog, over whatever screen asked for it (lib/checkout.ts).
 * Mounted once by the root layout, so it outlives a navigation started with
 * it (onboarding hands over to the dashboard and opens it in the same step).
 *
 * A plan: PlanCheckout — the summary, the terms, then the payment form for a
 * new subscription or the switch button for a workspace already paying. Hours:
 * the order, then the payment form. Either way, success is said in the dialog,
 * the plan and quota are re-read while the provider's webhook lands, and a
 * notice stays on screen after the dialog closes.
 *
 * A payment method that has to leave the page (a bank redirect) comes back to
 * the page it left, marked with ?paid=; the same notice is said there.
 */

type Paid = { for: CheckoutRequest | null; title: string; body: string };

/** Re-reads the plan, the quota and the billing screens now and while the webhook lands. */
function useSettle() {
  const { refresh } = useStore();
  return useCallback(() => {
    const run = () => {
      void refresh();
      refreshQuotaStatus();
      announceBillingChanged();
    };
    run();
    for (const ms of [3000, 8000, 20000]) window.setTimeout(run, ms);
  }, [refresh]);
}

/** This page, marked as the place a redirected payment returns to. */
function returnHere(kind: CheckoutRequest["kind"]): string {
  const url = new URL(window.location.href);
  url.searchParams.set(PAID_PARAM, kind);
  url.hash = "";
  return url.toString();
}

export function CheckoutDialogHost() {
  const t = useT();
  const request = useCheckoutRequest();
  const settle = useSettle();
  const [paid, setPaid] = useState<Paid | null>(null);
  const [notice, setNotice] = useState<Paid | null>(null);
  // The paid state belongs to the request it was reached in; a new one starts clean.
  const shownPaid = paid && paid.for === request ? paid : null;

  // Back from a redirected payment: say so here, and clean the address.
  useEffect(() => {
    let url: URL;
    try {
      url = new URL(window.location.href);
    } catch {
      return;
    }
    const kind = url.searchParams.get(PAID_PARAM);
    if (kind !== "plan" && kind !== "topup") return;
    url.searchParams.delete(PAID_PARAM);
    window.history.replaceState(window.history.state, "", url.toString());
    setNotice({
      for: null,
      title: t("plat.checkout.paidTitle"),
      body: t(kind === "plan" ? "plat.billing.flashCheckout" : "plat.billing.flashTopup"),
    });
    settle();
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = useCallback(() => {
    if (paid && paid.for === request) setNotice(paid);
    setPaid(null);
    closeCheckout();
  }, [paid, request]);

  // Paid: the dialog says so for a moment, then the notice carries on.
  useEffect(() => {
    if (!shownPaid) return;
    const timer = window.setTimeout(close, 3500);
    return () => window.clearTimeout(timer);
  }, [shownPaid, close]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function succeed(title: string, body: string) {
    setPaid({ for: request, title, body });
    settle();
  }

  const title = !request
    ? ""
    : request.kind === "topup"
      ? t("plat.billing.topup.title")
      : t("plat.checkout.planTitle", { plan: planName(request.plan, null, t.locale) ?? request.plan });

  return (
    <>
      <CheckoutSheet open={!!request} onClose={close} title={title}>
        {!request ? null : shownPaid ? (
          <PaidState paid={shownPaid} onClose={close} />
        ) : request.kind === "plan" ? (
          <PlanCheckout
            // A different plan or cycle is a different checkout.
            key={`${request.plan}:${request.interval}`}
            plan={request.plan}
            interval={request.interval}
            variant="dialog"
            returnUrl={returnHere("plan")}
            onDone={(done) =>
              done.kind === "changed"
                ? succeed(t("plat.checkout.changedTitle", { plan: done.planName }), t("plat.checkout.changedBody"))
                : succeed(t("plat.checkout.paidTitle"), t("plat.checkout.paidPlanBody", { plan: done.planName }))
            }
          />
        ) : (
          <TopUpCheckout
            request={request}
            onPaid={() => succeed(t("plat.checkout.paidTitle"), t("plat.billing.flashTopup"))}
          />
        )}
      </CheckoutSheet>
      {notice ? <PaidNotice notice={notice} onDismiss={() => setNotice(null)} /> : null}
    </>
  );
}

function PaidState({ paid, onClose }: { paid: Paid; onClose: () => void }) {
  const t = useT();
  const footer = useContext(SheetFooterContext);
  const done = (
    <Button block size="lg" variant="secondary" onClick={onClose}>
      {t("plat.checkout.done")}
    </Button>
  );
  return (
    <div role="status" className="flex flex-col items-center px-2 py-8 text-center animate-pop-in">
      <span className="grid size-14 place-items-center rounded-full bg-[var(--color-ok-soft)] text-[var(--color-ok)]">
        <TickCircle size={30} variant="Bold" />
      </span>
      <p className="mt-4 text-[1.125rem] font-extrabold text-[var(--ink)]">{paid.title}</p>
      <p className="mt-1.5 max-w-sm text-[0.875rem] leading-6 text-[var(--muted)]">{paid.body}</p>
      {footer ? createPortal(done, footer) : <div className="mt-6 w-full">{done}</div>}
    </div>
  );
}

/** What stays on screen after the dialog: the payment was received. */
function PaidNotice({ notice, onDismiss }: { notice: Paid; onDismiss: () => void }) {
  const t = useT();
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 start-4 end-4 z-[90] mx-auto flex max-w-md items-start gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-ok)_35%,transparent)] bg-[var(--surface)] px-4 py-3 shadow-[var(--shadow-pop)] animate-pop-in sm:end-auto"
    >
      <TickCircle size={18} variant="Bold" className="mt-0.5 shrink-0 text-[var(--color-ok)]" />
      <div className="min-w-0 flex-1">
        <p className="text-[0.8125rem] font-bold text-[var(--ink)]">{notice.title}</p>
        <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">{notice.body}</p>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.dismiss")}
        className="grid size-7 shrink-0 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
      >
        <Close size={16} />
      </button>
    </div>
  );
}

type TopUpRequest = Extract<CheckoutRequest, { kind: "topup" }>;
type TopUpResponse = {
  url: string | null;
  client_secret?: string | null;
  publishable_key?: string | null;
  amount_agorot?: number;
  expires_at?: string;
};

/**
 * One checkout per opened dialog. React's development double effect would
 * otherwise ask twice at once, and the provider refuses a second concurrent
 * request under the same idempotency key.
 */
const topUps = new WeakMap<TopUpRequest, Promise<TopUpResponse>>();

const TOPUP_ERRORS: Record<string, TKey> = {
  forbidden: "plat.billing.topup.adminsOnly",
  price_unavailable: "plat.billing.topup.noRate",
  not_configured: "plat.billing.errors.not_configured",
  psp_unreachable: "plat.billing.errors.psp_unreachable",
  psp_refused: "plat.billing.errors.psp_refused",
};

/** Hours for this calendar month: the order, then the payment form. FR-BIL-003. */
function TopUpCheckout({ request, onPaid }: { request: TopUpRequest; onPaid: () => void }) {
  const t = useT();
  const [session, setSession] = useState<PaymentSession | null>(null);
  const [amount, setAmount] = useState(request.amountAgorot);
  const [expiresAt, setExpiresAt] = useState(request.expiresAt);
  const [error, setError] = useState<TKey | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let pending = attempt === 0 ? topUps.get(request) : undefined;
    if (!pending) {
      pending = api<TopUpResponse>("/billing/topup", { method: "POST", json: { hours: request.hours } });
      topUps.set(request, pending);
    }
    pending
      .then((res) => {
        if (!live) return;
        // The server's figures are the charge; they replace the card's.
        if (typeof res.amount_agorot === "number") setAmount(res.amount_agorot);
        if (res.expires_at) setExpiresAt(res.expires_at);
        if (res.client_secret && res.publishable_key) {
          setSession({ clientSecret: res.client_secret, publishableKey: res.publishable_key });
        } else if (res.url) {
          window.location.href = res.url;
        } else {
          throw new Error("no checkout form or page");
        }
      })
      .catch((err) => {
        if (!live) return;
        const code = err instanceof ApiError ? ((err.meta?.code as string | undefined) ?? err.code) : "";
        setError(TOPUP_ERRORS[code] ?? "plat.billing.topup.failed");
      });
    return () => {
      live = false;
    };
  }, [request, attempt]);

  async function hostedPage() {
    setSession(null);
    try {
      const res = await api<TopUpResponse>("/billing/topup", { method: "POST", json: { hours: request.hours, hosted: true } });
      if (!res.url) throw new Error("no checkout page");
      window.location.href = res.url;
    } catch {
      setError("plat.billing.topup.failed");
    }
  }

  const money = formatAgorot(amount, t.locale) ?? "";

  return (
    <section aria-labelledby="topup-title">
      <h3 id="topup-title" className="text-[1.0625rem] font-extrabold text-[var(--ink)]">
        {request.hours === 1
          ? t("plat.checkout.topupItemOne")
          : t.rich("plat.checkout.topupItem", { hours: <bdi>{request.hours}</bdi> })}
      </h3>
      <div className="mt-4 rounded-xl bg-[var(--sunken)] px-4 py-3">
        <div className="flex items-baseline justify-between">
          <span className="text-[0.875rem] text-[var(--muted)]">{t("plat.checkout.chargedToday")}</span>
          <span className="text-[1.5rem] font-extrabold text-[var(--ink)]">
            <bdi>{money}</bdi>
          </span>
        </div>
        {/* FR-BIL-003: stated before purchase, not after. */}
        <p className="mt-1 text-[0.8125rem] font-semibold leading-6 text-[var(--ink)]">
          {expiresAt
            ? t.rich("plat.billing.topup.validUntil", { date: <bdi>{lastValidDay(expiresAt, t.locale)}</bdi> })
            : null}{" "}
          {t("plat.plans.topupExpiry")}
        </p>
        <p className="mt-2 border-t border-[var(--line)] pt-2 text-[0.75rem] text-[var(--muted)]">
          {t("plat.checkout.topupVat")}
        </p>
      </div>
      <p className="mt-3 text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.billing.topup.cardSaved")}</p>

      <div className="mt-5">
        {error ? (
          <div role="alert" className="space-y-3 rounded-xl bg-[var(--color-danger-soft)] px-4 py-3 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
            <p>{t(error)}</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setError(null);
                setAttempt((n) => n + 1);
              }}
            >
              {t("plat.common.tryAgain")}
            </Button>
          </div>
        ) : session ? (
          <PaymentForm
            session={session}
            amountAgorot={amount}
            payLabel={(total) => t("plat.checkout.payNow", { amount: total })}
            returnUrl={returnHere("topup")}
            onPaid={onPaid}
            onFallback={() => void hostedPage()}
          />
        ) : (
          <div className="space-y-4" role="status" aria-label={t("plat.checkout.formLoading")}>
            <Skeleton w="100%" h={48} r={12} />
            <Skeleton w="35%" h={12} />
            <Skeleton w="100%" h={44} r={6} />
          </div>
        )}
      </div>
    </section>
  );
}
