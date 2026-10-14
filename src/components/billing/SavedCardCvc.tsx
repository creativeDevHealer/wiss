"use client";

import type { Stripe, StripeCardCvcElement } from "@stripe/stripe-js";
import { useEffect, useRef, useState } from "react";
import { CreditCard } from "@/components/icons";
import { Skeleton } from "@/components/ui/Skeleton";
import { useT } from "@/lib/i18n/client";
import { FONT_FAMILY, fonts, stripeFor, wissColors } from "./PaymentForm";

/**
 * The saved card a plan switch charges, with its CVC asked again. FR-BIL-014.
 *
 * The card is shown as the provider holds it (brand •••• last4); the CVC is
 * Stripe's own cardCvc field (classic Elements) — typed into its frame, never
 * into this page — styled as one of our fields. The dialog confirms the
 * switch's payment with it (stripe.confirmCardPayment, with
 * `payment_method_options.card.cvc`), which also opens the bank's 3-D Secure
 * challenge when it asks for one.
 *
 * `onReady` hands over what the confirmation needs; `onComplete` says when the
 * field holds a full CVC; `onFailed` when the provider's script cannot load.
 */

export interface CvcHandle {
  stripe: Stripe;
  cvc: StripeCardCvcElement;
}

const BRANDS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
  diners: "Diners",
  jcb: "JCB",
  unionpay: "UnionPay",
  isracard: "Isracard",
};

export function cardLabel(card: { brand: string | null; last4: string | null }): string {
  const brand = card.brand ? (BRANDS[card.brand] ?? card.brand) : "";
  return `${brand} •••• ${card.last4 ?? "····"}`.trim();
}

export function SavedCardCvc({
  publishableKey,
  card,
  disabled,
  onReady,
  onComplete,
  onFailed,
}: {
  publishableKey: string;
  card: { brand: string | null; last4: string | null };
  disabled: boolean;
  onReady: (handle: CvcHandle | null) => void;
  onComplete: (complete: boolean) => void;
  onFailed: () => void;
}) {
  const t = useT();
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  const [focused, setFocused] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const callbacks = useRef({ onReady, onComplete, onFailed });
  useEffect(() => {
    callbacks.current = { onReady, onComplete, onFailed };
  });
  const elementRef = useRef<StripeCardCvcElement | null>(null);
  const locale = t.locale === "en" ? "en" : "he";

  useEffect(() => {
    if (!host) return;
    let cancelled = false;
    let cvc: StripeCardCvcElement | null = null;
    stripeFor(publishableKey, locale)
      .then((stripe) => {
        if (cancelled) return;
        if (!stripe) throw new Error("payment script unavailable");
        const c = wissColors();
        const elements = stripe.elements({ fonts: fonts(), locale });
        cvc = elements.create("cardCvc", {
          placeholder: "CVC",
          style: {
            base: {
              color: c.ink,
              fontFamily: `"${FONT_FAMILY}", "Segoe UI", system-ui, sans-serif`,
              fontSize: "15px",
              "::placeholder": { color: c.faint },
            },
            invalid: { color: c.danger },
          },
        });
        cvc.on("ready", () => {
          if (cancelled) return;
          setReady(true);
          callbacks.current.onReady({ stripe, cvc: cvc! });
        });
        cvc.on("change", (e) => {
          setInvalid(!!e.error);
          callbacks.current.onComplete(e.complete);
        });
        cvc.on("focus", () => setFocused(true));
        cvc.on("blur", () => setFocused(false));
        cvc.mount(host);
        elementRef.current = cvc;
      })
      .catch(() => {
        if (!cancelled) callbacks.current.onFailed();
      });
    return () => {
      cancelled = true;
      cvc?.destroy();
      elementRef.current = null;
      callbacks.current.onReady(null);
    };
  }, [host, publishableKey, locale]);

  useEffect(() => {
    elementRef.current?.update({ disabled });
  }, [disabled]);

  return (
    <div className="space-y-3">
      <p className="flex items-center gap-2 text-[0.875rem] text-[var(--ink)]">
        <CreditCard size={17} className="shrink-0 text-[var(--muted)]" />
        {t.rich("plat.checkout.switchCard", { card: <bdi dir="ltr">{cardLabel(card)}</bdi> })}
      </p>
      <div>
        <span className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("plat.checkout.switchCvc")}</span>
        <div className="relative">
          {!ready ? <Skeleton w="100%" h={44} r={12} /> : null}
          {/* The field's own frame inside our `.field` box: our edge, ring and tint. */}
          <div
            data-cvc-field=""
            className={`${ready ? "" : "absolute inset-0 opacity-0"} max-w-[10rem] rounded-xl border px-3.5 py-3 transition ${
              invalid
                ? "border-[var(--color-danger)]"
                : focused
                  ? "border-[var(--color-brand-400)] bg-[var(--surface)] shadow-[0_0_0_3px_var(--tint-brand-strong)]"
                  : "border-[var(--line-strong)] bg-[var(--field-bg)]"
            }`}
          >
            <div ref={setHost} dir="ltr" />
          </div>
        </div>
        <p className="mt-1.5 text-[0.75rem] leading-5 text-[var(--muted)]">{t("plat.checkout.switchCvcHint")}</p>
      </div>
    </div>
  );
}
