"use client";

// The pure entry: Stripe.js loads when a payment form first needs it, not on
// every page that bundles this file (the dialog host is in the root layout).
import { loadStripe } from "@stripe/stripe-js/pure";
import {
  type Appearance,
  type Stripe,
  type StripeCheckoutConfirmResult,
  type StripeCheckoutElementsSdk,
  type StripeCheckoutLoadActionsSuccess,
  type StripeCheckoutSession,
  type StripeExpressCheckoutElementConfirmEvent,
} from "@stripe/stripe-js";
import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ShieldTick } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { Spinner } from "@/components/ui/Spinner";
import { formatAgorot } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { SheetFooterContext } from "./CheckoutSheet";

/**
 * This site's payment form, on a checkout the server opened. FR-BIL-014.
 *
 * Wiss's own form around the provider's fields: Apple Pay and Google Pay first,
 * where the device offers them (the provider's Express Checkout Element), then
 * the card fields (its Payment Element) and Wiss's own pay button. Both are
 * Stripe Elements on the Checkout Session (`ui_mode: "elements"`, see
 * adapters/psp.ts), so the session still owns the price, the trial and the
 * subscription, and the webhook still applies what was bought. Card data is
 * typed into the provider's frames and never reaches this application.
 *
 * The frames are styled from the site's own tokens — read from the live CSS
 * when the form mounts, since the provider takes values rather than variables,
 * and read again when the theme changes — in the interface language, with the
 * site's typeface. Only what a card needs is asked: no country or postal code
 * where the card does not require one, no Link.
 *
 * The amount on the pay button is the session's own total, read from the
 * provider — the provider refuses to confirm a session whose total the page
 * never showed, and it keeps the button and the charge in agreement. Until it
 * arrives, the server's figure stands in.
 *
 * Paid, the form says so through `onPaid`; a declined card or a failed check
 * stays here with a sentence of ours. When the provider's script cannot load
 * (an ad blocker stops it), its place offers the hosted page through
 * `onFallback`.
 */

export interface PaymentSession {
  clientSecret: string;
  publishableKey: string;
}

/** Stripe.js in the interface language, loaded once per key and language. */
const loaders = new Map<string, Promise<Stripe | null>>();
function stripeFor(key: string, locale: "he" | "en"): Promise<Stripe | null> {
  const id = `${key}:${locale}`;
  let loader = loaders.get(id);
  if (!loader) {
    loader = loadStripe(key, { locale });
    // A failed load (blocked, offline) may succeed later; do not cache it.
    loader.catch(() => loaders.delete(id));
    loaders.set(id, loader);
  }
  return loader;
}

/**
 * One Checkout instance per session. Mounting again with the same session —
 * React's development double effect, a sheet reopened — reuses it and only
 * builds the elements again, rather than initialising the session twice.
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
const FONT_FAMILY = "Talent FS";
const fonts = () => [
  { family: FONT_FAMILY, src: `url(${window.location.origin}/fonts/TalentFS-400.woff2)`, weight: "400", display: "swap" },
];

/**
 * The Appearance API object from the site's tokens. Colours are resolved by
 * the browser (a token may be a color-mix) and read back as sRGB through a
 * one-pixel canvas, which every frame accepts.
 */
function wissAppearance(): Appearance {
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
  const root = getComputedStyle(document.documentElement);
  const fieldRadius = root.getPropertyValue("--radius-field").trim() || "6px";

  const surface = color("--surface");
  const field = color("--field-bg");
  const ink = color("--ink");
  const ink2 = color("--ink-2");
  const muted = color("--muted");
  const faint = color("--faint");
  const edge = color("--line-strong");
  const line = color("--line");
  const brand = color("--accent-brand");
  const focus = color("--color-brand-400");
  const ring = color("--tint-brand-strong");
  const danger = color("--color-danger");
  const ok = color("--color-ok");
  probe.remove();

  return {
    theme: "stripe",
    labels: "above",
    variables: {
      fontFamily: `"${FONT_FAMILY}", "Segoe UI", "Arial Hebrew", "Noto Sans Hebrew", system-ui, sans-serif`,
      fontSizeBase: "15px",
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
      // The wallet buttons take the radius of Wiss's buttons; fields their own, below.
      borderRadius: "12px",
      spacingUnit: "4px",
      gridRowSpacing: "14px",
      gridColumnSpacing: "12px",
    },
    rules: {
      // The `.field` of globals.css: tinted, a 3:1 edge, a brand ring on focus.
      ".Input": {
        backgroundColor: field,
        border: `1px solid ${edge}`,
        borderRadius: fieldRadius,
        boxShadow: "none",
        padding: "10px 14px",
        fontSize: "14px",
      },
      ".Input:focus": { backgroundColor: surface, borderColor: focus, boxShadow: `0 0 0 3px ${ring}` },
      ".Input--invalid": { borderColor: danger, boxShadow: "none" },
      ".Label": { color: ink2, fontSize: "13px", fontWeight: "400", marginBottom: "6px" },
      ".Error": { fontSize: "12px" },
      ".Tab": { border: `1px solid ${line}`, boxShadow: "none", backgroundColor: surface },
      ".Tab--selected": { borderColor: brand, boxShadow: `0 0 0 1px ${brand}` },
      ".Block": { backgroundColor: field, borderColor: line, boxShadow: "none" },
    },
  };
}

/**
 * The session's total due now, in agorot — read from the fields the provider
 * requires a page to show before it confirms — or its own formatted amount for
 * a currency other than the shekel.
 */
function sessionTotal(session: StripeCheckoutSession): { agorot: number } | { text: string } {
  const total = session.total.total;
  if (session.currency.toLowerCase() === "ils" && session.minorUnitsAmountDivisor > 0) {
    return { agorot: Math.round((total.minorUnitsAmount * 100) / session.minorUnitsAmountDivisor) };
  }
  return { text: total.amount };
}

/** The confirmation's refusal, in a sentence of ours. */
function confirmErrorKey(error: Extract<StripeCheckoutConfirmResult, { type: "error" }>["error"]): TKey {
  if (error.code !== "paymentFailed") return "plat.checkout.payError.generic";
  switch (error.paymentFailed.declineCode) {
    case "insufficient_funds":
      return "plat.checkout.payError.insufficientFunds";
    case "expired_card":
      return "plat.checkout.payError.expiredCard";
    case "incorrect_cvc":
    case "invalid_cvc":
      return "plat.checkout.payError.incorrectCvc";
    case "authentication_required":
      return "plat.checkout.payError.authentication";
    case "processing_error":
      return "plat.checkout.payError.processing";
    default:
      return "plat.checkout.payError.declined";
  }
}

export function PaymentForm({
  session,
  amountAgorot,
  payLabel,
  returnUrl,
  onPaid,
  onFallback,
}: {
  session: PaymentSession;
  /** The server's figure for what is charged now, shown until the provider's total arrives. */
  amountAgorot: number | null;
  /** The pay button's words around the amount: "לתשלום ₪25", or the trial's own. */
  payLabel: (amount: string) => string;
  /** Where a payment method that leaves the page comes back to; a path is on this site. */
  returnUrl: string;
  onPaid: () => void;
  onFallback: () => void;
}) {
  const t = useT();
  const footer = useContext(SheetFooterContext);
  const [walletHost, setWalletHost] = useState<HTMLDivElement | null>(null);
  const [cardHost, setCardHost] = useState<HTMLDivElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [wallets, setWallets] = useState(false);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<TKey | null>(null);
  const [total, setTotal] = useState<ReturnType<typeof sessionTotal> | null>(null);
  const actionsRef = useRef<StripeCheckoutLoadActionsSuccess | null>(null);
  const sdkRef = useRef<StripeCheckoutElementsSdk | null>(null);
  // Read when the payment completes, not when the form is built.
  const onPaidRef = useRef(onPaid);
  const returnUrlRef = useRef(returnUrl);
  useEffect(() => {
    onPaidRef.current = onPaid;
    returnUrlRef.current = returnUrl;
  }, [onPaid, returnUrl]);
  const { clientSecret, publishableKey } = session;
  const locale = t.locale === "en" ? "en" : "he";

  async function pay(expressEvent?: StripeExpressCheckoutElementConfirmEvent) {
    const actions = actionsRef.current;
    if (!actions) return;
    setPaying(true);
    setError(null);
    let result: StripeCheckoutConfirmResult;
    try {
      result = await actions.confirm({
        // Cards and wallets finish here; a bank redirect comes back marked.
        redirect: "if_required",
        returnUrl: new URL(returnUrlRef.current, window.location.href).toString(),
        ...(expressEvent ? { expressCheckoutConfirmEvent: expressEvent } : {}),
      });
    } catch {
      setError("plat.checkout.payError.generic");
      setPaying(false);
      return;
    }
    if (result.type === "success") {
      // The button stays busy: the dialog moves on to its paid state.
      onPaidRef.current();
      return;
    }
    setError(confirmErrorKey(result.error));
    setPaying(false);
  }
  // The wallet sheet confirms through the element's own event, built once.
  const payRef = useRef(pay);
  useEffect(() => {
    payRef.current = pay;
  });

  useEffect(() => {
    if (!walletHost || !cardHost) return;
    let cancelled = false;
    let teardown: (() => void) | null = null;
    setState("loading");
    setWallets(false);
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
            // Our skeleton stands in while the frames load.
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
        sdkRef.current = checkout;
        checkout.on("change", (s) => {
          if (!cancelled) setTotal(sessionTotal(s));
        });

        const express = checkout.createExpressCheckoutElement({
          buttonHeight: 48,
          buttonTheme: { applePay: "black", googlePay: "black" },
          buttonType: { applePay: "plain", googlePay: "plain" },
          layout: { maxColumns: 2, maxRows: 1, overflow: "never" },
          paymentMethodOrder: ["apple_pay", "google_pay"],
          paymentMethods: {
            applePay: "auto",
            googlePay: "auto",
            link: "never",
            paypal: "never",
            amazonPay: "never",
            klarna: "never",
          },
        });
        const card = checkout.createPaymentElement({
          layout: "tabs",
          // The wallets are the express buttons above; the card form is only the card.
          wallets: { applePay: "never", googlePay: "never", link: "never" },
          // Country and postal code only where the card requires them.
          fields: { billingDetails: { address: "if_required" } },
        });
        express.on("ready", (e) => {
          const m = e.availablePaymentMethods;
          if (!cancelled) setWallets(!!m && (m.applePay || m.googlePay));
        });
        express.on("loaderror", () => !cancelled && setWallets(false));
        express.on("confirm", (e) => void payRef.current(e));
        card.on("ready", () => !cancelled && setState("ready"));
        card.on("loaderror", () => !cancelled && setState("failed"));
        express.mount(walletHost);
        card.mount(cardHost);
        teardown = () => {
          express.destroy();
          card.destroy();
        };
        return sdk.actions.then((actions) => {
          if (cancelled) return;
          actionsRef.current = actions;
          setTotal(sessionTotal(actions.getSession()));
        });
      })
      .catch(() => {
        if (!cancelled) setState("failed");
      });
    return () => {
      cancelled = true;
      actionsRef.current = null;
      sdkRef.current = null;
      teardown?.();
    };
  }, [clientSecret, publishableKey, locale, walletHost, cardHost]);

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

  if (state === "failed") {
    return (
      <div role="alert" className="space-y-3 rounded-xl bg-[var(--sunken)] px-4 py-4 text-[0.875rem] leading-6 text-[var(--ink-2)]">
        <p>{t("plat.checkout.formFailed")}</p>
        <Button size="sm" variant="secondary" onClick={onFallback}>
          {t("plat.checkout.openPaymentPage")}
        </Button>
      </div>
    );
  }

  const ready = state === "ready";
  const amount =
    total && "text" in total ? total.text : (formatAgorot(total ? total.agorot : amountAgorot, t.locale) ?? "");
  const action = (
    <div className="space-y-2">
      {error ? (
        <p role="alert" className="rounded-lg bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          {t(error)}
        </p>
      ) : null}
      <Button
        block
        size="lg"
        disabled={!ready || paying}
        aria-busy={paying}
        onClick={() => void pay()}
        icon={paying ? <Spinner size={16} /> : null}
      >
        {paying ? t("plat.checkout.paying") : <bdi>{payLabel(amount)}</bdi>}
      </Button>
      <p className="flex items-center justify-center gap-1.5 text-[0.75rem] leading-5 text-[var(--muted)]">
        <ShieldTick size={14} className="shrink-0" />
        {t("plat.checkout.secureNote")}
      </p>
    </div>
  );

  return (
    <div className="space-y-4" aria-busy={!ready}>
      {!ready ? (
        <div role="status" aria-label={t("plat.checkout.formLoading")} className="space-y-4">
          <Skeleton w="100%" h={48} r={12} />
          <Skeleton w="35%" h={12} />
          <Skeleton w="100%" h={44} r={6} />
          <div className="grid grid-cols-2 gap-3">
            <Skeleton w="100%" h={44} r={6} />
            <Skeleton w="100%" h={44} r={6} />
          </div>
        </div>
      ) : null}
      {/* The provider mounts its frames here. Laid out even while loading — a
          frame mounted into a hidden box measures itself at zero width — but
          folded away until the card form is ready, so nothing jumps. */}
      <div className={ready ? "space-y-4" : "pointer-events-none h-0 overflow-hidden opacity-0"}>
        <div ref={setWalletHost} />
        {wallets ? (
          <div className="flex items-center gap-3 text-[0.75rem] text-[var(--muted)]" aria-hidden="true">
            <span className="h-px flex-1 bg-[var(--line)]" />
            {t("plat.checkout.orCard")}
            <span className="h-px flex-1 bg-[var(--line)]" />
          </div>
        ) : null}
        <div ref={setCardHost} />
      </div>
      {footer ? createPortal(action, footer) : action}
    </div>
  );
}
