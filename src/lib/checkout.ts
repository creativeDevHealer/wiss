"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { Cycle } from "./usePlans";

/**
 * The payment dialog, opened from anywhere. FR-BIL-010, FR-BIL-003.
 *
 * A plan's call to action, the paywall, the plan-choice prompt, onboarding and
 * the top-up card all ask for the same dialog over the screen they are on,
 * instead of sending the page to /checkout. The dialog itself
 * (components/billing/CheckoutDialogHost) is mounted once by the root layout;
 * this is the request it reads, and the notice it sends when something was
 * paid so the screens that show the plan, the quota or the invoices re-read
 * them. /checkout stays as the deep link (an email, the server's `next`) and
 * renders the same content as a page.
 */

export type CheckoutRequest =
  | {
      kind: "plan";
      plan: string;
      interval: Cycle;
      /** The workspace already pays: the dialog opens on the compact switch, not the wide order. */
      switching?: boolean;
    }
  | {
      kind: "topup";
      hours: number;
      /** The price shown before the server answers; the server's own figure replaces it. */
      amountAgorot: number;
      /** ISO instant the hours stop counting (the end of the Israeli month). */
      expiresAt: string | null;
    };

let current: CheckoutRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Opens the payment dialog over the current screen. */
export function openCheckout(request: CheckoutRequest) {
  current = request;
  emit();
}

export function closeCheckout() {
  current = null;
  emit();
}

/** The dialog's request, or null while it is closed. */
export function useCheckoutRequest(): CheckoutRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => null,
  );
}

/**
 * The plan and cycle of a /checkout link (`/checkout?plan=pro&interval=annual`),
 * or null when the link goes anywhere else — so a `next` URL from the server
 * opens the dialog when it is a checkout, and is followed otherwise.
 */
export function checkoutTarget(href: string | null | undefined): { plan: string; interval: Cycle } | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href, "https://app.invalid");
  } catch {
    return null;
  }
  const plan = url.searchParams.get("plan");
  if (url.pathname !== "/checkout" || !plan) return null;
  return { plan, interval: url.searchParams.get("interval") === "annual" ? "annual" : "monthly" };
}

/**
 * What was just paid, said to whichever screens are listening. The provider's
 * webhook applies it, usually within seconds, so the dialog says it more than
 * once while that lands.
 */
const BILLING_CHANGED = "wiss:billing-changed";

export function announceBillingChanged() {
  window.dispatchEvent(new Event(BILLING_CHANGED));
}

export function useBillingChanged(onChange: () => void) {
  useEffect(() => {
    window.addEventListener(BILLING_CHANGED, onChange);
    return () => window.removeEventListener(BILLING_CHANGED, onChange);
  }, [onChange]);
}

/**
 * The query parameter a redirect-based payment method comes back with: the
 * form sends the customer back to the page they paid on, marked, and the
 * dialog host says the payment was received there.
 */
export const PAID_PARAM = "paid";
