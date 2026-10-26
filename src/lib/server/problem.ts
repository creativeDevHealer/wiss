import "server-only";
import { NextResponse } from "next/server";

/**
 * Errors. §16.1 and appendix 25.1.
 *
 * Two closed sets, deliberately kept apart:
 *
 *   FAILURE_CODES  why a *session* stopped. Stored in sessions.failure_code and
 *                  shown in the workspace. Provider strings are mapped into
 *                  this set at the adapter boundary and never surfaced raw.
 *
 *   ProblemCode    why an *HTTP request* failed. Returned as RFC 9457 problem
 *                  details with a stable `code`.
 *
 * Messages are never sent pre-translated. The client localises from the code —
 * `detail` is for the operator reading a log, not for the user reading a screen.
 */

// ---------------------------------------------------------------------------
// Session failure codes. Appendix 25.1
// ---------------------------------------------------------------------------
export const FAILURE_CODES = {
  consent_required: { retryable: false, stage: "dispatch" },
  dispatch_timeout: { retryable: true, stage: "dispatch" },
  join_timeout: { retryable: false, stage: "join" },
  not_admitted: { retryable: false, stage: "join" },
  meeting_locked: { retryable: false, stage: "join" },
  invalid_join_url: { retryable: false, stage: "dispatch" },
  removed_by_host: { retryable: false, stage: "capture" },
  platform_unsupported: { retryable: false, stage: "dispatch" },
  media_unreadable: { retryable: false, stage: "ingest" },
  media_empty: { retryable: false, stage: "ingest" },
  quota_exceeded: { retryable: "after_topup", stage: "capture" },
  asr_failed: { retryable: true, stage: "transcribe" },
  asr_timeout: { retryable: true, stage: "transcribe" },
  llm_failed: { retryable: true, stage: "summarise" },
  llm_invalid_output: { retryable: true, stage: "summarise" },
  stage_timeout: { retryable: true, stage: "any" },
  cancelled_by_user: { retryable: false, stage: "any" },
  /** Unclassified. Every occurrence is a bug in this table. */
  internal_error: { retryable: true, stage: "any" },
  // [pipeline] FR-CAP-007: the host never started the meeting, so the bot had
  // nothing to be admitted to — distinct from being left in a waiting room.
  host_absent: { retryable: false, stage: "join" },
  // [pipeline] §7.1: summarising swept after three re-enqueues.
  llm_timeout: { retryable: true, stage: "summarise" },
  // [pipeline] FR-CAP-030: an upload over the 500 MB limit reached storage anyway.
  media_too_large: { retryable: false, stage: "ingest" },
  // [meetings] A past calendar meeting nobody recorded, opened from the lists
  // (POST /calendar/events/:id/session). Nothing was captured; nothing resumes.
  not_recorded: { retryable: false, stage: "capture" },
  // [capture] The bot was let in, but nobody else came: an empty room is not
  // a meeting to transcribe. Said as such, not as "no speech".
  no_one_joined: { retryable: false, stage: "capture" },
} as const;

export type FailureCode = keyof typeof FAILURE_CODES;

export function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && value in FAILURE_CODES;
}

/**
 * Maps whatever a provider said into the closed set. An unrecognised string
 * becomes `internal_error` and is logged with the original, because a provider
 * string reaching a user's screen is a leak of our vendor choice and usually
 * untranslated English.
 */
export function toFailureCode(raw: unknown, fallback: FailureCode = "internal_error"): FailureCode {
  if (isFailureCode(raw)) return raw;
  return fallback;
}

// ---------------------------------------------------------------------------
// HTTP problem details. RFC 9457.
// ---------------------------------------------------------------------------
export type ProblemCode =
  | "validation_failed"
  | "unauthenticated"
  | "mfa_required"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "idempotency_mismatch"
  | "rate_limited"
  | "quota_exceeded"
  | "payment_required"
  | "plan_required"
  | "unsupported_media_type"
  | "payload_too_large"
  | "not_configured"
  | "internal_error"
  // [meetings] a resource the caller could once read, now deleted (410).
  | "gone"
  // [pipeline] FR-CAP-041: recording responsibility not yet accepted (403).
  | "consent_required"
  // [account] FR-AUTH-002: the address has not been proven yet (403, C3).
  | "email_unverified"
  // [account] a sensitive action needs a sign-in from the last few minutes (403).
  | "reauth_required"
  // [account] FR-AUTH-008: the account is inside its deletion grace window (403).
  | "account_deleted";

const STATUS: Record<ProblemCode, number> = {
  gone: 410,
  consent_required: 403,
  validation_failed: 422,
  unauthenticated: 401,
  mfa_required: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  idempotency_mismatch: 422,
  rate_limited: 429,
  quota_exceeded: 402,
  payment_required: 402,
  plan_required: 402,
  unsupported_media_type: 415,
  payload_too_large: 413,
  not_configured: 503,
  internal_error: 500,
  email_unverified: 403,
  reauth_required: 403,
  account_deleted: 403,
};

const TITLE: Record<ProblemCode, string> = {
  gone: "Deleted",
  consent_required: "Recording consent not yet accepted",
  validation_failed: "Request failed validation",
  unauthenticated: "Authentication required",
  mfa_required: "Second factor required",
  forbidden: "Not permitted",
  not_found: "Not found",
  conflict: "Conflicting state",
  idempotency_mismatch: "Idempotency key reused with a different request",
  rate_limited: "Too many requests",
  quota_exceeded: "Monthly quota exhausted",
  payment_required: "Payment required",
  plan_required: "Not included in this plan",
  unsupported_media_type: "Unsupported media type",
  payload_too_large: "Payload too large",
  not_configured: "Capability not configured",
  internal_error: "Internal error",
  email_unverified: "Email address not verified",
  reauth_required: "Recent sign-in required",
  account_deleted: "Account scheduled for deletion",
};

export class ProblemError extends Error {
  readonly code: ProblemCode;
  readonly status: number;
  readonly meta: Record<string, unknown>;

  constructor(code: ProblemCode, detail?: string, meta: Record<string, unknown> = {}) {
    super(detail ?? TITLE[code]);
    this.name = "ProblemError";
    this.code = code;
    this.status = STATUS[code];
    this.meta = meta;
  }
}

/** Shorthand constructors, so route code reads as prose. */
export const problem = {
  validation: (detail: string, meta?: Record<string, unknown>) =>
    new ProblemError("validation_failed", detail, meta),
  unauthenticated: (detail = "No valid session.") => new ProblemError("unauthenticated", detail),
  /** §20: signed in with a password or Google, and the account has a second factor. */
  mfaRequired: () =>
    new ProblemError("mfa_required", "This account uses two-step verification. Enter the code to continue."),
  forbidden: (detail = "The session exists but is not readable by this user.") =>
    new ProblemError("forbidden", detail),
  notFound: (what = "resource") => new ProblemError("not_found", `No such ${what}.`),
  conflict: (detail: string, meta?: Record<string, unknown>) =>
    new ProblemError("conflict", detail, meta),
  rateLimited: (retryAfterSeconds: number) =>
    new ProblemError("rate_limited", "Rate limit exceeded.", {
      retry_after_seconds: retryAfterSeconds,
    }),
  quotaExceeded: (requested: number, remaining: number, period: string) =>
    new ProblemError(
      "quota_exceeded",
      `Requested ${requested}s, ${remaining}s remaining in period ${period}.`,
      { requested_seconds: requested, remaining_seconds: remaining, period, topup_url: "/api/v1/billing/topup" },
    ),
  planRequired: (feature: string) =>
    new ProblemError("plan_required", `${feature} is not included in the current plan.`, {
      feature,
      upgrade_url: "/pricing",
    }),
  notConfigured: (capability: string) =>
    new ProblemError(
      "not_configured",
      `${capability} is not configured in this deployment.`,
      { capability },
    ),
  /** [pipeline] FR-CAP-041: capture refused until the account accepts consent responsibility. */
  consentRequired: (version: string) =>
    new ProblemError(
      "consent_required",
      "Accept responsibility for obtaining participants' consent before recording.",
      { consent_version: version, accept_url: "/api/v1/capture/consent" },
    ),
};

const TYPE_BASE = "https://errors.wiss.app";

/** Renders a ProblemError (or any thrown value) as an RFC 9457 response. */
export function problemResponse(err: unknown, instance?: string): NextResponse {
  const p =
    err instanceof ProblemError
      ? err
      : new ProblemError("internal_error", "Unhandled error.", {});

  // An unexpected throw is a bug: keep the operator detail in the log and give
  // the client the code alone, so an internal message never reaches a screen.
  if (!(err instanceof ProblemError)) {
    console.error("[problem] unhandled", err);
  }

  const body: Record<string, unknown> = {
    type: `${TYPE_BASE}/${p.code}`,
    title: TITLE[p.code],
    status: p.status,
    code: p.code,
  };
  if (p.status !== 500) body.detail = p.message;
  if (instance) body.instance = instance;
  if (Object.keys(p.meta).length) body.meta = p.meta;

  const headers: Record<string, string> = { "content-type": "application/problem+json" };
  if (p.code === "rate_limited" && typeof p.meta.retry_after_seconds === "number") {
    headers["retry-after"] = String(p.meta.retry_after_seconds);
  }

  return NextResponse.json(body, { status: p.status, headers });
}
