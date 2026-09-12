import type { TKey } from "./translate";

/**
 * RFC 9457 problem codes → the dictionary key that explains them. The server
 * never sends pre-translated text (problem.ts); the client localises from the
 * stable `code`, here, once.
 */
const KNOWN = new Set([
  "network",
  "validation_failed",
  "unauthenticated",
  "mfa_required",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "plan_required",
  "quota_exceeded",
  "payment_required",
  "not_configured",
  "email_unverified",
  "reauth_required",
  "account_deleted",
  "payload_too_large",
  "unsupported_media_type",
  "internal_error",
]);

export function problemKey(code: string | null | undefined): TKey {
  return (code && KNOWN.has(code) ? `errors.${code}` : "errors.generic") as TKey;
}
