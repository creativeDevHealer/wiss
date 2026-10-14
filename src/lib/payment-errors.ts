import type { TKey } from "./i18n/translate";

/**
 * A refused payment, in a sentence of ours. FR-BIL-014.
 *
 * The provider says why in a few codes — from the server (a PspError's meta:
 * `psp_code`, `decline_code`, and a plan switch's `outcome`) and from Stripe.js
 * (a confirmation's `code` and `decline_code`). Each reason that tells the
 * customer what to do gets its own line; any other refusal shows the
 * provider's own message, already in the interface language, and only with
 * no message at all the generic line.
 *
 * Wrong wording is the failure this exists for: on 14 October Radar blocked a
 * plan switch and the dialog told the customer to update a card that was fine.
 */
export type PayErrorKind =
  | "blocked"
  | "insufficient_funds"
  | "incorrect_cvc"
  | "expired_card"
  | "authentication"
  | "processing"
  | "declined";

export interface PayErrorInput {
  /** StripeError.type: card_error, invalid_request_error, … */
  type?: string | null;
  /** StripeError.code / the server's psp_code: card_declined, incorrect_cvc, … */
  code?: string | null;
  declineCode?: string | null;
  /** The charge's risk outcome: "blocked" when Radar stopped it. */
  outcome?: string | null;
}

/** Decline codes that mean the payment provider's own checks stopped it. */
const BLOCKED = new Set(["fraudulent", "merchant_blacklist", "highest_risk_level", "elevated_risk_level"]);
const AUTHENTICATION = new Set([
  "authentication_required",
  "payment_intent_authentication_failure",
  "setup_intent_authentication_failure",
  "card_not_enrolled",
]);

export function payErrorKind(e: PayErrorInput): PayErrorKind | null {
  const code = e.code ?? null;
  const decline = e.declineCode ?? null;
  if (e.outcome === "blocked" || (decline && BLOCKED.has(decline))) return "blocked";
  if (decline === "insufficient_funds" || code === "insufficient_funds") return "insufficient_funds";
  if (decline === "incorrect_cvc" || decline === "invalid_cvc" || code === "incorrect_cvc" || code === "invalid_cvc") {
    return "incorrect_cvc";
  }
  if (decline === "expired_card" || code === "expired_card") return "expired_card";
  if ((decline && AUTHENTICATION.has(decline)) || (code && AUTHENTICATION.has(code))) return "authentication";
  if (decline === "processing_error" || code === "processing_error") return "processing";
  if (code === "card_declined" || code === "paymentFailed" || e.type === "card_error" || decline) return "declined";
  return null;
}

export const PAY_ERROR_KEYS: Record<PayErrorKind, TKey> = {
  blocked: "plat.checkout.payError.blocked",
  insufficient_funds: "plat.checkout.payError.insufficientFunds",
  incorrect_cvc: "plat.checkout.payError.incorrectCvc",
  expired_card: "plat.checkout.payError.expiredCard",
  authentication: "plat.checkout.payError.authentication",
  processing: "plat.checkout.payError.processing",
  declined: "plat.checkout.payError.declined",
};

/**
 * The sentence to show: ours for a reason we name, else the provider's own
 * message, else the generic line.
 */
export function payErrorText(
  t: (key: TKey) => string,
  e: PayErrorInput & { message?: string | null },
): string {
  const kind = payErrorKind(e);
  if (kind) return t(PAY_ERROR_KEYS[kind]);
  return e.message?.trim() || t("plat.checkout.payError.generic");
}
