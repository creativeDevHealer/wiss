import "server-only";
import { auditStrict, type AuditEntry } from "./audit";
import { problem } from "./problem";
import { translate } from "../i18n/translate";
import type { Locale } from "../i18n/config";

/**
 * Consent to the terms and the privacy policy at checkout. Spec §14.
 *
 * The consent is the press that commits the customer, not a box ticked
 * earlier, and each press that can commit is preceded on screen by one line
 * naming that button ("בלחיצה על „לתשלום” אני מאשר/ת את תנאי השימוש…"):
 *
 * - The plan switch, and the provider's hosted page: the press sends
 *   POST /billing/checkout itself, so that request is the consent and it
 *   carries `accepted_terms: true`; the server stamps `terms_accepted_at`.
 * - This site's payment form for a new subscription: the checkout is opened
 *   when the dialog opens — before anyone has accepted anything, so with no
 *   acceptance on it — and the pay press records the consent here first
 *   (POST /billing/checkout/consent), at the server's time. Only once that row
 *   is written does the form confirm the payment.
 *
 * The audit row is the evidence, so its write fails loudly (auditStrict): no
 * row, no payment.
 */

/** The buttons whose press is recorded as consent through the payment form. */
export const CONSENT_BUTTONS = ["pay", "start_trial"] as const;
export type ConsentButton = (typeof CONSENT_BUTTONS)[number];

/** The line shown above each of those buttons — one dictionary key per button. */
export const CONSENT_TEXT_KEYS: Record<ConsentButton, string> = {
  pay: "plat.checkout.consent.pay",
  start_trial: "plat.checkout.consent.startFree",
};

/**
 * Whether POST /billing/checkout must carry the acceptance itself: when the
 * request is the committing press — a plan switch (it charges at once) or the
 * provider's hosted page (the customer leaves for it). A checkout for this
 * site's form is only opened, and its pay press records the consent.
 */
export function termsRequiredAtCheckout(input: { hosted: boolean; publishableKey: boolean; change: boolean }): boolean {
  const embedded = !input.hosted && input.publishableKey;
  return input.change || !embedded;
}

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

/** The consent line exactly as shown, rendered from the dictionary the client used. */
export function consentText(button: ConsentButton, locale: Locale): string {
  return translate(locale, CONSENT_TEXT_KEYS[button], {
    terms: translate(locale, "plat.checkout.termsLink"),
    privacy: translate(locale, "plat.checkout.privacyLink"),
  });
}

/**
 * The audit row for a pay press, from the request body. Throws a 422 for a
 * body that does not name a checkout session, a plan, a cycle and a button.
 */
export function consentEntry(
  who: { workspaceId: string; userId: string; ip: string | null; userAgent: string | null },
  body: Record<string, unknown>,
  now: Date,
): AuditEntry {
  const sessionId = typeof body.session_id === "string" ? body.session_id : "";
  if (!SESSION_ID.test(sessionId)) throw problem.validation("session_id is not a checkout session.", { field: "session_id" });
  const planCode = typeof body.plan_code === "string" ? body.plan_code : "";
  if (!planCode || planCode.length > 40) throw problem.validation("plan_code is required.", { field: "plan_code" });
  const interval = body.interval === "annual" ? "annual" : body.interval === "monthly" ? "monthly" : null;
  if (!interval) throw problem.validation("interval must be monthly or annual.", { field: "interval" });
  const button = (CONSENT_BUTTONS as readonly unknown[]).includes(body.button) ? (body.button as ConsentButton) : null;
  if (!button) throw problem.validation("button is not a consent button.", { field: "button" });
  const locale: Locale = body.locale === "en" ? "en" : "he";
  return {
    workspaceId: who.workspaceId,
    actorUserId: who.userId,
    action: "billing.terms_accepted",
    // target_id is char(26), sized for the app's own ULIDs; a Stripe session id
    // ("cs_live_…", ~66 chars) is refused there (22001) and failed every
    // payment. The id lives in the metadata instead.
    targetType: "checkout_session",
    targetId: null,
    ip: who.ip,
    userAgent: who.userAgent,
    metadata: {
      session_id: sessionId,
      plan_code: planCode,
      interval,
      button,
      text_key: CONSENT_TEXT_KEYS[button],
      text: consentText(button, locale),
      locale,
      accepted_at: now.toISOString(),
    },
  };
}

/**
 * Records a pay press as consent. Rejects when the row cannot be written —
 * the caller answers with an error and the form does not confirm.
 */
export async function recordTermsConsent(
  entry: AuditEntry,
  write: (entry: AuditEntry) => Promise<void> = auditStrict,
): Promise<{ recorded: true; accepted_at: string }> {
  await write(entry);
  return { recorded: true, accepted_at: String(entry.metadata?.accepted_at) };
}

/** The line above the plan-switch button, naming it with the plan. */
export const SWITCH_CONSENT_KEY = "plat.checkout.consent.switch";

/** A plan's name as the interface shows it: the dictionary's, else the row's label. */
export function shownPlanName(code: string, displayName: string, locale: Locale): string {
  const key = `plat.plans.copy.${code}.name`;
  const name = translate(locale, key);
  return name === key ? displayName : name;
}

/**
 * The audit row for a plan-switch press. The press sends the switch itself
 * (POST /billing/checkout with `accepted_terms`), so this is written before
 * the provider is asked for anything — and, being the record, strictly.
 */
export function switchConsentEntry(
  who: { workspaceId: string; userId: string; ip: string | null; userAgent: string | null },
  input: { subscriptionId: string; planCode: string; planName: string; interval: string; locale: Locale },
  now: Date,
): AuditEntry {
  return {
    workspaceId: who.workspaceId,
    actorUserId: who.userId,
    action: "billing.terms_accepted",
    // The subscription id is longer than target_id (char(26)); it is in the metadata.
    targetType: "subscription",
    targetId: null,
    ip: who.ip,
    userAgent: who.userAgent,
    metadata: {
      subscription_id: input.subscriptionId,
      plan_code: input.planCode,
      interval: input.interval,
      button: "switch",
      text_key: SWITCH_CONSENT_KEY,
      text: translate(input.locale, SWITCH_CONSENT_KEY, {
        plan: input.planName,
        terms: translate(input.locale, "plat.checkout.termsLink"),
        privacy: translate(input.locale, "plat.checkout.privacyLink"),
      }),
      locale: input.locale,
      accepted_at: now.toISOString(),
    },
  };
}
