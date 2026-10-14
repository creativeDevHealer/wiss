"use client";

// The pure entry: Stripe.js loads when a payment form first needs it, not on
// every page that bundles this file (the dialog host is in the root layout).
import { loadStripe } from "@stripe/stripe-js/pure";
import {
  type Appearance,
  type Stripe,
  type StripeCheckoutConfirmResult,
  type StripeCheckoutElementsSdk,
  type StripeCheckoutExpressCheckoutElementOptions,
  type StripeCheckoutLoadActionsSuccess,
  type StripeCheckoutPaymentElementOptions,
  type StripeCheckoutSession,
  type StripeExpressCheckoutElementConfirmEvent,
} from "@stripe/stripe-js";
import { useEffect, useRef, useState } from "react";
import { CreditCard, Lock } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { payErrorText } from "@/lib/payment-errors";
import { formatAgorot } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import { PillButton, useFrameBusy } from "./CheckoutSheet";

/**
 * This site's payment form, on a checkout the server opened. FR-BIL-014.
 *
 * Stripe Elements on the Checkout Session (`ui_mode: "elements"`, see
 * adapters/psp.ts): the session owns the price, the trial and what the webhook
 * applies; this file is layout. Card data is typed into the provider's frames
 * and never reaches this application. Two layouts, after the reference the
 * owner chose (LabelCRM):
 *
 * - "compact" — quick options first. Apple Pay and Google Pay where the device
 *   really offers them (the Express Checkout Element), and our own "תשלום
 *   בכרטיס אשראי" button; the card form is built only when that is pressed. A
 *   device with no wallet (no wallet in `ready`, a load error, or nothing
 *   after six seconds) opens straight onto the card form, so nobody is shown a
 *   lone button that reveals the only option there is.
 * - "tabs" — one Payment Element, tabs in the order Apple Pay, Google Pay,
 *   card; Stripe draws a wallet tab only where the device has it and selects
 *   the first, so a wallet is preselected where there is one. One button
 *   confirms whichever tab is selected. It is live as soon as the form is, so
 *   pressing it with a field empty makes Stripe mark that field.
 *
 * The frames take the site's tokens — read from the live CSS when the form
 * mounts, and again when the theme changes — its typeface, and the interface
 * language; Link is off throughout. Stripe refuses to confirm a session whose
 * total the page never read, so the form reads it and hands the live session
 * up (`onSession`) for the dialog to show its figures.
 *
 * Consent (§14, billing-consent.ts): where the press commits to the terms, the
 * dialog passes the line naming the button (`consent`, shown right above it)
 * and `beforeConfirm`, which records the press. It runs before every
 * confirmation — the button and a wallet's own sheet alike — and when it
 * fails nothing is confirmed: the form says so, and a wallet sheet is closed.
 *
 * A refusal is shown in Stripe's own words, already in the interface language.
 * Paid, the form says so through `onPaid`. When the provider's script cannot
 * load (an ad blocker), its place offers the hosted page through `onFallback`.
 */

export interface PaymentSession {
  clientSecret: string;
  publishableKey: string;
}

/** Stripe.js in the interface language, loaded once per key and language. */
const loaders = new Map<string, Promise<Stripe | null>>();
export function stripeFor(key: string, locale: "he" | "en"): Promise<Stripe | null> {
  const id = `${key}:${locale}`;
  let loader = loaders.get(id);
  if (!loader) {
    // No test-mode developer pill floating over the dialog.
    loader = loadStripe(key, { locale, developerTools: { assistant: { enabled: false } } });
    // A failed load (blocked, offline) may succeed later; do not cache it.
    loader.catch(() => loaders.delete(id));
    loaders.set(id, loader);
  }
  return loader;
}

/**
 * One Checkout instance per session. Mounting again with the same session —
 * React's development double effect — reuses it and only builds the elements
 * again, rather than initialising the session twice.
 */
interface Sdk {
  checkout: StripeCheckoutElementsSdk;
  actions: Promise<StripeCheckoutLoadActionsSuccess>;
}
const sdks = new Map<string, Sdk>();

/**
 * The site's typeface, served from /fonts with CORS (next.config.ts) so the
 * provider's frames can load it. An absolute URL: a relative one would resolve
 * against the frame's own origin.
 */
export const FONT_FAMILY = "Talent FS";
export const fonts = () => [
  { family: FONT_FAMILY, src: `url(${window.location.origin}/fonts/TalentFS-400.woff2)`, weight: "400", display: "swap" },
];

/**
 * The Appearance API object from the site's tokens. Colours are resolved by
 * the browser (a token may be a color-mix) and read back as sRGB through a
 * one-pixel canvas, which every frame accepts. Floating labels, and tabs and
 * fields that select in the brand colour, as in the reference.
 */
function wissAppearance(): Appearance {
  const { surface, field, ink, muted, faint, edge, line, brand, brandSoft, tint, ring, danger, ok } = wissColors();

  return {
    theme: "stripe",
    labels: "floating",
    variables: {
      fontFamily: `"${FONT_FAMILY}", "Segoe UI", "Arial Hebrew", "Noto Sans Hebrew", system-ui, sans-serif`,
      fontSizeBase: "14px",
      fontWeightNormal: "400",
      fontWeightMedium: "400",
      fontWeightBold: "700",
      colorPrimary: brand,
      colorBackground: surface,
      colorText: ink,
      colorTextSecondary: muted,
      colorTextPlaceholder: faint,
      colorDanger: danger,
      colorSuccess: ok,
      iconColor: muted,
      borderRadius: "12px",
      spacingUnit: "4px",
      gridRowSpacing: "12px",
    },
    rules: {
      ".Tab": { border: `1px solid ${line}`, boxShadow: "none", padding: "12px 14px", backgroundColor: surface },
      ".Tab:hover": { borderColor: brandSoft },
      ".Tab--selected": { borderColor: brand, backgroundColor: tint, boxShadow: `0 0 0 1px ${brand}` },
      ".Tab--selected:hover": { borderColor: brand },
      ".Tab--selected:focus": { borderColor: brand, boxShadow: `0 0 0 1px ${brand}, 0 0 0 4px ${ring}` },
      ".TabLabel--selected": { color: brand },
      ".TabIcon--selected": { fill: brand, color: brand },
      // The `.field` of globals.css: tinted, a 3:1 edge, a brand ring on focus.
      ".Input": { backgroundColor: field, border: `1px solid ${edge}`, boxShadow: "none" },
      ".Input:focus": { backgroundColor: surface, borderColor: brand, boxShadow: `0 0 0 3px ${ring}` },
      ".Input--invalid": { borderColor: danger, boxShadow: "none" },
      ".Error": { fontSize: "12px" },
    },
  };
}

/**
 * The site's colour tokens as sRGB values, which every Stripe frame accepts:
 * resolved by the browser (a token may be a color-mix) and read back through
 * a one-pixel canvas.
 */
export function wissColors() {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.appendChild(probe);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const color = (token: string) => {
    probe.style.color = `var(${token})`;
    const css = getComputedStyle(probe).color;
    if (!ctx) return css;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(2)})`;
  };

  const surface = color("--surface");
  const field = color("--field-bg");
  const ink = color("--ink");
  const muted = color("--muted");
  const faint = color("--faint");
  const edge = color("--line-strong");
  const line = color("--line");
  const brand = color("--accent-brand");
  const brandSoft = color("--color-brand-300");
  const tint = color("--tint-brand");
  const ring = color("--tint-brand-strong");
  const danger = color("--color-danger");
  const ok = color("--color-ok");
  probe.remove();
  return { surface, field, ink, muted, faint, edge, line, brand, brandSoft, tint, ring, danger, ok };
}

/**
 * The quick row: Apple Pay and Google Pay, nothing else, each only where the
 * device can pay with it. `plain` buttons carry only the logo — the worded
 * variants are in the browser's language, not ours.
 */
const EXPRESS_OPTIONS: StripeCheckoutExpressCheckoutElementOptions = {
  buttonHeight: 48,
  buttonTheme: { applePay: "black", googlePay: "black" },
  buttonType: { applePay: "plain", googlePay: "plain" },
  layout: { maxColumns: 2, maxRows: 1, overflow: "never" },
  paymentMethodOrder: ["apple_pay", "google_pay"],
  paymentMethods: { applePay: "auto", googlePay: "auto", link: "never", paypal: "never", amazonPay: "never", klarna: "never" },
};

/** Compact: the card form is the card only — the wallets have their buttons above it. */
const CARD_OPTIONS: StripeCheckoutPaymentElementOptions = {
  layout: "tabs",
  wallets: { applePay: "never", googlePay: "never", link: "never" },
  paymentMethodOrder: ["card"],
  // Country and postal code only where the card requires them.
  fields: { billingDetails: { address: "if_required" } },
};

/** Tabs: wallets first where the device has them, then the card. */
const TABS_OPTIONS: StripeCheckoutPaymentElementOptions = {
  layout: { type: "tabs" },
  paymentMethodOrder: ["apple_pay", "google_pay", "card"],
  wallets: { applePay: "auto", googlePay: "auto", link: "never" },
  fields: { billingDetails: { address: "if_required" } },
};

/** How long to wait for the wallet row before assuming none is coming. */
const WALLET_READY_TIMEOUT_MS = 6000;

/**
 * The session's total due now, in agorot — read from the fields Stripe
 * requires a page to show before it confirms — or its own formatted amount
 * for a currency other than the shekel.
 */
export function sessionTotal(session: StripeCheckoutSession): { agorot: number } | { text: string } {
  const total = session.total.total;
  if (session.currency.toLowerCase() === "ils" && session.minorUnitsAmountDivisor > 0) {
    return { agorot: Math.round((total.minorUnitsAmount * 100) / session.minorUnitsAmountDivisor) };
  }
  return { text: total.amount };
}

/** A total for display: the provider's when it has arrived, the server's until then. */
export function formatTotal(total: ReturnType<typeof sessionTotal> | null, fallbackAgorot: number | null, locale: "he" | "en") {
  if (total && "text" in total) return total.text;
  return formatAgorot(total ? total.agorot : fallbackAgorot, locale) ?? "";
}

/** The tabs layout's box, button and note, also drawn before there is a session. */
export function TabsShell({
  children,
  loading,
  message,
  error,
  consent,
  action,
}: {
  children?: React.ReactNode;
  loading?: string | null;
  message?: string | null;
  error?: string | null;
  /** The consent line, right above the button it names. */
  consent?: React.ReactNode;
  action: React.ReactNode;
}) {
  const t = useT();
  return (
    <>
      <div className="relative mt-3 min-h-[188px] rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-3 sm:p-4">
        {loading ? (
          <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 text-[0.84rem] text-[var(--muted)]">
            <Spinner size={16} />
            <span>{loading}</span>
          </div>
        ) : message ? (
          <p className="absolute inset-0 grid place-items-center px-6 text-center text-[0.84rem] leading-6 text-[var(--muted)]">{message}</p>
        ) : null}
        {children}
      </div>
      {error ? (
        <p role="alert" className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
      {/* On a phone the button rides the bottom edge while the form is on screen. */}
      <div className="sticky bottom-0 -mx-4 mt-5 bg-[var(--surface)] px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:mx-0 sm:px-0 lg:static lg:p-0">
        {consent ? <div className="mb-2.5">{consent}</div> : null}
        {action}
        <p className="mt-3 flex items-center justify-center gap-1.5 text-[0.78rem] text-[var(--muted)]">
          <Lock size={13} />
          <span>{t("plat.checkout.pciNote")}</span>
        </p>
      </div>
    </>
  );
}

/** The tabs layout's one button: brand-filled, a lock at its end. */
export function TabsButton({ busy, disabled, onClick, children }: { busy?: boolean; disabled?: boolean; onClick?: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={busy || undefined}
      className="inline-flex h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-[var(--color-brand-600)] text-[1rem] font-bold text-white shadow-[var(--shadow-lift)] transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] disabled:cursor-not-allowed disabled:opacity-60"
    >
      {busy ? <Spinner size={16} /> : null}
      <bdi>{children}</bdi>
      {busy ? null : <Lock size={16} />}
    </button>
  );
}

type WalletState = "pending" | "available" | "none";

export function PaymentForm({
  session,
  layout,
  amountAgorot,
  payLabel,
  onPaid,
  onFallback,
  onSession,
  consent,
  fallbackConsent,
  beforeConfirm,
}: {
  session: PaymentSession;
  layout: "compact" | "tabs";
  /** The server's figure for what is charged now, shown until the provider's total arrives. */
  amountAgorot: number | null;
  /** The confirm button's words around the amount due now. */
  payLabel: (amount: string) => string;
  onPaid: () => void;
  onFallback: () => void;
  /** The live session, each time it changes, with its total already read. */
  onSession?: (session: StripeCheckoutSession, total: ReturnType<typeof sessionTotal>) => void;
  /** The consent line naming the confirm button, shown right above it. */
  consent?: React.ReactNode;
  /** The consent line naming the hosted-page button, when the form cannot load. */
  fallbackConsent?: React.ReactNode;
  /** Records the press as consent; rejects when it could not. Nothing is confirmed then. */
  beforeConfirm?: () => Promise<void>;
}) {
  const t = useT();
  const setFrameBusy = useFrameBusy();
  const [walletHost, setWalletHost] = useState<HTMLDivElement | null>(null);
  const [cardHost, setCardHost] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [wallets, setWallets] = useState<WalletState>(layout === "tabs" ? "none" : "pending");
  const [cardRequested, setCardRequested] = useState(false);
  const [cardReady, setCardReady] = useState(false);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [total, setTotal] = useState<ReturnType<typeof sessionTotal> | null>(null);
  const actionsRef = useRef<StripeCheckoutLoadActionsSuccess | null>(null);
  const sdkRef = useRef<StripeCheckoutElementsSdk | null>(null);
  const payingRef = useRef(false);
  /** Set when the customer pressed the card button, so focus follows into the card number. */
  const focusCardRef = useRef(false);
  // Read when they are needed, not when the form is built.
  const onPaidRef = useRef(onPaid);
  const onSessionRef = useRef(onSession);
  const beforeConfirmRef = useRef(beforeConfirm);
  useEffect(() => {
    onPaidRef.current = onPaid;
    onSessionRef.current = onSession;
    beforeConfirmRef.current = beforeConfirm;
  }, [onPaid, onSession, beforeConfirm]);
  const { clientSecret, publishableKey } = session;
  const locale = t.locale === "en" ? "en" : "he";

  // Compact: no wallet on this device, and the card form is the checkout.
  const cardOpen = layout === "tabs" || cardRequested || wallets === "none";
  // Compact: the spinner holds until the wallet row has decided, so Apple Pay
  // never pops in above a card button already on screen.
  const settled = state === "ready" && wallets !== "pending";

  async function pay(expressEvent?: StripeExpressCheckoutElementConfirmEvent) {
    const actions = actionsRef.current;
    if (!actions || payingRef.current) return;
    payingRef.current = true;
    setPaying(true);
    setFrameBusy(true);
    setError(null);
    // The press is the consent: recorded first, or nothing is confirmed.
    if (beforeConfirmRef.current) {
      try {
        await beforeConfirmRef.current();
      } catch {
        expressEvent?.paymentFailed({ reason: "fail" });
        payingRef.current = false;
        setFrameBusy(false);
        setPaying(false);
        setError(t("plat.checkout.consentFailed"));
        return;
      }
    }
    let result: StripeCheckoutConfirmResult | null = null;
    // A throw (an IntegrationError, a network failure) is not a decline: it was
    // swallowed into the generic line, which hid the one sentence that says
    // what went wrong. Kept, logged, and shown under the generic line.
    let thrown: string | null = null;
    try {
      result = await actions.confirm({
        // Cards and wallets finish here; a bank redirect comes back to the
        // session's return_url, which the server set from this page's path.
        // No returnUrl here: Stripe refuses one when the session has its own.
        redirect: "if_required",
        ...(expressEvent ? { expressCheckoutConfirmEvent: expressEvent } : {}),
      });
    } catch (err) {
      console.error("[checkout] confirm threw", err);
      thrown = err instanceof Error && err.message ? err.message : String(err);
      result = null;
    }
    if (result?.type === "error") console.error("[checkout] confirm refused", result.error);
    payingRef.current = false;
    setFrameBusy(false);
    if (result?.type === "success") {
      // The button stays busy: the dialog moves on to its paid state.
      onPaidRef.current();
      return;
    }
    // Ours where the reason tells the customer what to do (payment-errors.ts);
    // otherwise Stripe's own sentence, already in the interface language.
    const generic = t("plat.checkout.payError.generic");
    const refused = result?.type === "error" ? result.error : null;
    setError(
      refused
        ? payErrorText(t, {
            code: refused.code,
            declineCode: refused.code === "paymentFailed" ? refused.paymentFailed.declineCode : null,
            message: refused.message,
          })
        : thrown
          ? `${generic} (${thrown})`
          : generic,
    );
    setPaying(false);
  }
  // The wallet confirms through the element's own event, wired once.
  const payRef = useRef(pay);
  useEffect(() => {
    payRef.current = pay;
  });

  // The session, and in the compact layout the wallet row.
  useEffect(() => {
    if (layout === "compact" && !walletHost) return;
    let cancelled = false;
    let teardown: (() => void) | null = null;
    let walletTimer: number | undefined;
    setState("loading");
    stripeFor(publishableKey, locale)
      .then((stripe) => {
        // Closed while the script loaded: build nothing nobody will see.
        if (cancelled) return;
        if (!stripe) throw new Error("payment script unavailable");
        const appearance = wissAppearance();
        let sdk = sdks.get(clientSecret);
        if (sdk) {
          sdk.checkout.changeAppearance(appearance);
        } else {
          const checkout = stripe.initCheckoutElementsSdk({
            clientSecret,
            // Our spinner stands in while the frames load.
            elementsOptions: { appearance, fonts: fonts(), loader: "never" },
          });
          const actions = checkout.loadActions().then((r) => {
            if (r.type === "error") throw new Error(r.error.message);
            return r.actions;
          });
          sdk = { checkout, actions };
          sdks.set(clientSecret, sdk);
          actions.catch(() => sdks.delete(clientSecret));
        }
        const { checkout } = sdk;
        const report = (s: StripeCheckoutSession) => {
          if (cancelled) return;
          const read = sessionTotal(s);
          setTotal(read);
          onSessionRef.current?.(s, read);
        };
        checkout.on("change", report);

        if (layout === "compact" && walletHost) {
          const express = checkout.createExpressCheckoutElement(EXPRESS_OPTIONS);
          express.on("ready", (e) => {
            const m = e.availablePaymentMethods;
            if (!cancelled) setWallets(m?.applePay || m?.googlePay ? "available" : "none");
          });
          express.on("loaderror", () => !cancelled && setWallets("none"));
          express.on("confirm", (e) => void payRef.current(e));
          express.mount(walletHost);
          walletTimer = window.setTimeout(() => setWallets((w) => (w === "pending" ? "none" : w)), WALLET_READY_TIMEOUT_MS);
          teardown = () => express.destroy();
        }
        return sdk.actions.then((actions) => {
          if (cancelled) return;
          actionsRef.current = actions;
          sdkRef.current = checkout;
          report(actions.getSession());
          setState("ready");
        });
      })
      .catch(() => {
        if (!cancelled) setState("failed");
      });
    return () => {
      cancelled = true;
      window.clearTimeout(walletTimer);
      actionsRef.current = null;
      sdkRef.current = null;
      teardown?.();
    };
  }, [clientSecret, publishableKey, locale, layout, walletHost]);

  // The card form, built only once the card path opens (always, in tabs).
  useEffect(() => {
    const sdk = sdkRef.current;
    if (state !== "ready" || !cardOpen || !sdk || !cardHost) return;
    const card = sdk.createPaymentElement(layout === "tabs" ? TABS_OPTIONS : CARD_OPTIONS);
    card.on("ready", () => {
      setCardReady(true);
      if (focusCardRef.current) card.focus();
    });
    card.on("loaderror", () => setState("failed"));
    card.mount(cardHost);
    return () => {
      card.destroy();
      setCardReady(false);
    };
  }, [state, cardOpen, cardHost, layout]);

  // The frames follow the theme when it changes under them.
  useEffect(() => {
    const restyle = () => sdkRef.current?.changeAppearance(wissAppearance());
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", restyle);
    const observer = new MutationObserver(restyle);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      media.removeEventListener("change", restyle);
      observer.disconnect();
    };
  }, []);

  const failed = (
    <div role="alert" className="space-y-3 rounded-2xl bg-[var(--sunken)] px-4 py-4 text-[0.875rem] leading-6 text-[var(--ink-2)]">
      <p>{t("plat.checkout.formFailed")}</p>
      {fallbackConsent}
      <Button size="sm" variant="secondary" onClick={onFallback}>
        {t("plat.checkout.openPaymentPage")}
      </Button>
    </div>
  );
  if (state === "failed") return failed;

  const amount = formatTotal(total, amountAgorot, locale);

  if (layout === "tabs") {
    return (
      <TabsShell
        loading={cardReady ? null : t("plat.checkout.formLoading")}
        error={error}
        consent={consent}
        action={
          <TabsButton busy={paying} disabled={!cardReady || paying} onClick={() => void pay()}>
            {paying ? t("plat.checkout.paying") : payLabel(amount)}
          </TabsButton>
        }
      >
        {/* Stripe mounts here; hidden, not unmounted, until its frame is ready. */}
        <div ref={setCardHost} className={cardReady ? "" : "invisible"} />
      </TabsShell>
    );
  }

  return (
    <div aria-busy={!settled}>
      {!settled ? (
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} />
          <span>{t("plat.checkout.quickLoading")}</span>
        </div>
      ) : null}
      {/* Stripe mounts into these nodes, so they exist from the start —
          collapsed, not hidden: the wallet row sizes its buttons from the
          container's width, which a hidden node reports as zero. */}
      <div className={settled ? "" : "pointer-events-none invisible h-0 overflow-hidden"}>
        <div ref={setWalletHost} />

        {wallets === "available" && !cardOpen ? (
          <PillButton
            tone="outline"
            className="mt-2.5"
            aria-expanded={false}
            onClick={() => {
              focusCardRef.current = true;
              setCardRequested(true);
            }}
          >
            <CreditCard size={18} />
            {t("plat.checkout.payByCard")}
          </PillButton>
        ) : null}

        {cardOpen && wallets === "available" ? (
          <div className="my-4 flex items-center gap-3" aria-hidden="true">
            <span className="h-px flex-1 bg-[var(--line)]" />
            <span className="text-[0.78rem] text-[var(--muted)]">{t("plat.checkout.orPayByCard")}</span>
            <span className="h-px flex-1 bg-[var(--line)]" />
          </div>
        ) : null}

        {cardOpen && !cardReady ? (
          <div role="status" className="flex items-center justify-center gap-2 py-6 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={16} />
            <span>{t("plat.checkout.cardLoading")}</span>
          </div>
        ) : null}
        <div ref={setCardHost} />

        {error ? (
          <p role="alert" className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}

        {cardOpen && consent ? <div className="mt-4">{consent}</div> : null}
        {cardOpen ? (
          <PillButton className={consent ? "mt-2.5" : "mt-4"} busy={paying} disabled={!cardReady || paying} onClick={() => void pay()}>
            <bdi>{paying ? t("plat.checkout.paying") : payLabel(amount)}</bdi>
          </PillButton>
        ) : null}

        <p className="mt-3 text-center text-[0.75rem] text-[var(--muted)]">{t("plat.checkout.processedBy")}</p>
      </div>
    </div>
  );
}
