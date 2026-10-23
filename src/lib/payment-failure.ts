/**
 * What a payment-form failure may say, and nothing more. [billing]
 *
 * A Stripe error's message (and any serialised error object) can carry the
 * checkout's client secret, an email address or card details, so neither is
 * ever logged or rendered. The diagnosis is the STAGE that failed plus a
 * value from the explicit allowlists below — a shape check alone is not an
 * allowlist: `cs_live_…_secret_…` is a perfectly shaped token. A value not
 * on a list is reported as null and the label falls back to the stage alone.
 *
 * Pure and dependency-free, shared by the form and its unit tests.
 */

/** Stripe's enumerated error.type values. */
const KNOWN_TYPES = new Set([
  "api_error",
  "api_connection_error",
  "authentication_error",
  "card_error",
  "idempotency_error",
  "invalid_request_error",
  "rate_limit_error",
  "validation_error",
]);

/**
 * The error codes a checkout LOAD can produce (not the decline codes —
 * payment-errors.ts owns those). Short and deliberately incomplete: an
 * unknown code reads as null, never as itself.
 */
const KNOWN_CODES = new Set([
  "resource_missing",
  "parameter_invalid_empty",
  "parameter_unknown",
  "payment_intent_invalid_parameter",
  "setup_intent_invalid_parameter",
  "secret_key_required",
  "api_key_expired",
  "platform_api_key_expired",
  "testmode_charges_only",
  "livemode_mismatch",
  "session_expired",
  "checkout_session_expired",
]);

/** Error constructor names the SDK actually throws. */
const KNOWN_NAMES = new Set(["Error", "TypeError", "IntegrationError", "StripeError", "AbortError"]);

export function safeErrorFields(err: unknown): { name: string | null; type: string | null; code: string | null } {
  const o = (err ?? {}) as { name?: unknown; type?: unknown; code?: unknown };
  const from = (v: unknown, list: Set<string>) => (typeof v === "string" && list.has(v) ? v : null);
  return { name: from(o.name, KNOWN_NAMES), type: from(o.type, KNOWN_TYPES), code: from(o.code, KNOWN_CODES) };
}

/** The short on-screen reason: the stage, plus an allowlisted code when there is one. */
export function failureLabel(stage: string, err?: unknown): string {
  const f = safeErrorFields(err);
  const code = f.code ?? f.type ?? f.name;
  return code ? `${stage} (${code})` : stage;
}
