"use client";

import { useCallback, useEffect, useState } from "react";
import { marketingAllowed, trackMarketing, isConfirmedTrial } from "@/lib/marketing";
import { Close, TickCircle } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import {
  PAID_PARAM,
  announceBillingChanged,
  closeCheckout,
  onPaidNotice,
  returnPathOf,
  useCheckoutRequest,
  type CheckoutRequest,
} from "@/lib/checkout";
import { lastValidDay, refreshQuotaStatus } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api, useStore } from "@/lib/store";
import { CheckoutFrame, PillButton } from "./CheckoutSheet";
import { PaymentForm, formatTotal, type PaymentSession, type sessionTotal } from "./PaymentForm";
import { PlanCheckout } from "./PlanCheckout";

/**
 * The payment dialog, over whatever screen asked for it (lib/checkout.ts).
 * Mounted once by the root layout, so it outlives a navigation started with
 * it (onboarding hands over to the dashboard and opens it in the same step).
 *
 * A plan: PlanCheckout — the wide order summary for a new subscription, the
 * compact switch for a workspace already paying. Hours: the compact payment
 * dialog, quick options first. Each draws its own frame (CheckoutFrame).
 * Either way, success is said in a compact dialog, the plan and quota are
 * re-read while the provider's webhook lands, and a notice stays on screen
 * after the dialog closes.
 *
 * A payment method that has to leave the page (a bank redirect) comes back to
 * the page it left, marked with ?paid=; the same notice is said there.
 */

type Paid = { for: CheckoutRequest | null; frame: string; title: string; body: string };

/**
 * Re-reads the plan, the quota and the billing screens. The subscription is
 * read back from the provider first (POST /billing/sync): the webhook waits on
 * the job queue, and re-reading alone kept the old plan on screen. The later
 * re-reads still cover a top-up, which only its webhook applies.
 */
function useSettle() {
  const { refresh, user } = useStore();
  return useCallback((kind: CheckoutRequest["kind"]) => {
    const run = () => {
      void refresh();
      refreshQuotaStatus();
      announceBillingChanged();
      if (kind === "plan" && marketingAllowed()) void api<{ subscription: { status: string; trial_end: string | null } | null }>("/billing/subscription").then(({ subscription }) => {
        if (isConfirmedTrial(subscription)) trackMarketing("StartTrial", "/onboarding", `${user.id}:${subscription!.trial_end}`);
      }).catch(() => {});
    };
    void api("/billing/sync", { method: "POST" })
      .catch(() => {})
      .then(run);
    for (const ms of [3000, 8000, 20000, 45000, 75000]) window.setTimeout(run, ms);
  }, [refresh, user.id]);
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
      frame: "",
      title: t("plat.checkout.paidTitle"),
      body: t(kind === "plan" ? "plat.billing.flashCheckout" : "plat.billing.flashTopup"),
    });
    settle(kind);
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A page that finished a purchase after a redirect says so here.
  useEffect(
    () =>
      onPaidNotice((kind) => {
        setNotice({
          for: null,
          frame: "",
          title: t("plat.checkout.paidTitle"),
          body: t(kind === "plan" ? "plat.billing.flashCheckout" : "plat.billing.flashTopup"),
        });
        settle(kind);
      }),
    [t, settle],
  );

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

  function succeed(frame: string, title: string, body: string) {
    settle(request?.kind ?? "topup");
    // The opener finishes the purchase itself (onboarding moves on to the
    // dashboard): the dialog closes, and the notice carries the news.
    if (request?.kind === "plan" && request.onPaid) {
      setNotice({ for: null, frame, title, body });
      closeCheckout();
      request.onPaid();
      return;
    }
    setPaid({ for: request, frame, title, body });
  }

  return (
    <>
      {!request ? null : shownPaid ? (
        <CheckoutFrame title={shownPaid.frame} onClose={close}>
          <PaidState paid={shownPaid} onClose={close} />
        </CheckoutFrame>
      ) : request.kind === "plan" ? (
        <PlanCheckout
          // A different plan or cycle is a different checkout.
          key={`${request.plan}:${request.interval}`}
          plan={request.plan}
          interval={request.interval}
          trialDisclosure={request.trialDisclosure}
          hint={request.switching ? "change" : "new"}
          variant="dialog"
          returnUrl={request.returnTo ?? returnHere("plan")}
          onClose={close}
          onDone={(done) =>
            done.kind === "changed"
              ? succeed(
                  t("plat.checkout.switchTitle"),
                  t("plat.checkout.changedTitle", { plan: done.planName }),
                  t("plat.checkout.changedBody"),
                )
              : succeed(
                  t("plat.checkout.secureTitle"),
                  t("plat.checkout.paidTitle"),
                  t("plat.checkout.paidPlanBody", { plan: done.planName }),
                )
          }
        />
      ) : (
        <TopUpCheckout
          request={request}
          onClose={close}
          onPaid={() => succeed(t("plat.checkout.secureTitle"), t("plat.checkout.paidTitle"), t("plat.billing.flashTopup"))}
        />
      )}
      {notice ? <PaidNotice notice={notice} onDismiss={() => setNotice(null)} /> : null}
    </>
  );
}

function PaidState({ paid, onClose }: { paid: Paid; onClose: () => void }) {
  const t = useT();
  return (
    <div role="status" className="flex flex-col items-center px-2 pt-4 pb-2 text-center animate-pop-in">
      <span className="grid size-14 place-items-center rounded-full bg-[var(--color-ok-soft)] text-[var(--color-ok)]">
        <TickCircle size={30} variant="Bold" />
      </span>
      <p className="mt-4 text-[1.125rem] font-extrabold text-[var(--ink)]">{paid.title}</p>
      <p className="mt-1.5 max-w-sm text-[0.875rem] leading-6 text-[var(--muted)]">{paid.body}</p>
      <PillButton tone="outline" className="mt-6" onClick={onClose}>
        {t("plat.checkout.done")}
      </PillButton>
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

/**
 * Hours for this calendar month, in the compact dialog: the total in the
 * header, one line for what is bought and how long it counts (FR-BIL-003,
 * stated before purchase), then the quick options.
 */
function TopUpCheckout({ request, onPaid, onClose }: { request: TopUpRequest; onPaid: () => void; onClose: () => void }) {
  const t = useT();
  const [session, setSession] = useState<PaymentSession | null>(null);
  const [amount, setAmount] = useState(request.amountAgorot);
  const [expiresAt, setExpiresAt] = useState(request.expiresAt);
  const [total, setTotal] = useState<ReturnType<typeof sessionTotal> | null>(null);
  const [error, setError] = useState<TKey | null>(null);
  const [attempt, setAttempt] = useState(0);
  const locale = t.locale === "en" ? "en" : "he";

  useEffect(() => {
    let live = true;
    let pending = attempt === 0 ? topUps.get(request) : undefined;
    if (!pending) {
      pending = api<TopUpResponse>("/billing/topup", {
        method: "POST",
        // Set on the session: confirm() may not pass its own (see lib/checkout).
        json: { hours: request.hours, return_path: returnPathOf(returnHere("topup")) },
      });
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

  const shown = formatTotal(total, amount, locale);
  const until = expiresAt ? lastValidDay(expiresAt, t.locale) : "";

  return (
    <CheckoutFrame
      title={t("plat.checkout.secureTitle")}
      subtitle={<bdi>{t("plat.checkout.totalLine", { amount: shown })}</bdi>}
      onClose={onClose}
    >
      <p className="mb-4 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
        {request.hours === 1
          ? t("plat.checkout.topupLineOne", { date: until })
          : t.rich("plat.checkout.topupLine", { hours: <bdi>{request.hours}</bdi>, date: <bdi>{until}</bdi> })}
      </p>
      {error ? (
        <div role="alert" className="space-y-3 rounded-xl bg-[var(--color-danger-soft)] px-4 py-3 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          <p>{t(error)}</p>
          <PillButton
            tone="outline"
            onClick={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
          >
            {t("plat.common.tryAgain")}
          </PillButton>
        </div>
      ) : session ? (
        <PaymentForm
          layout="compact"
          session={session}
          amountAgorot={amount}
          payLabel={(value) => t("plat.checkout.payNow", { amount: value })}
          onSession={(_, read) => setTotal(read)}
          onPaid={onPaid}
          onFallback={() => void hostedPage()}
        />
      ) : (
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} />
          <span>{t("plat.checkout.quickLoading")}</span>
        </div>
      )}
    </CheckoutFrame>
  );
}
