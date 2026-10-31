/**
 * Meta Conversions API: what may be sent, and exactly what is sent. [growth]
 *
 * Pure, so every rule is tested directly. The server side (lib/server/
 * metaCapi.ts) only loads the rows, calls decideCapiSend at send time, and
 * posts buildCapiBody.
 */

export type CapiEventName = "CompleteRegistration" | "StartTrial";

/** Meta rejects website events older than seven days. */
export const CAPI_MAX_EVENT_AGE_MS = 7 * 86_400_000;

/**
 * The page each conversion happens on, on the app origin that serves it, and
 * the same `dl` the pixel reports (marketingPageUrl in lib/marketing; a unit
 * test holds the two equal). Pinned by a check constraint on meta_capi_events.
 */
export const CAPI_SOURCE_URL: Record<CapiEventName, string> = {
  CompleteRegistration: "https://app.wiss.co.il/register",
  StartTrial: "https://app.wiss.co.il/onboarding",
};

const FBP = /^fb\.1\.\d{10,16}\.\d{1,20}$/;
const FBC = /^fb\.1\.\d{10,16}\.[A-Za-z0-9_-]{5,500}$/;
const EVENT_ID = /^(?:registration-[0-9a-f]{64}|[0-9A-Z]{26})$/;

export function cleanFbp(v: unknown): string | null {
  return typeof v === "string" && FBP.test(v) ? v : null;
}
export function cleanFbc(v: unknown): string | null {
  return typeof v === "string" && FBC.test(v) ? v : null;
}
export function cleanUserAgent(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 512) : null;
}

export interface CapiConsent {
  granted: boolean;
  decidedAt: Date;
  fbp: string | null;
  fbc: string | null;
  userAgent: string | null;
}

export interface CapiCandidate {
  eventName: CapiEventName;
  eventId: string;
  eventTime: Date;
  livemode: boolean;
  /** The account's email is listed in ADMIN_EMAILS or TEST_ACCOUNT_EMAILS. */
  testAccount: boolean;
}

export interface CapiSettings {
  /** META_CAPI_TEST_EVENT_CODE: test accounts' events go to Test Events only. */
  testEventCode: string | null;
  /**
   * META_CAPI_ALLOW_PRIOR_EVENTS (default off): also send a conversion that
   * happened up to seven days BEFORE the user's explicit consent. Off, only
   * conversions at or after the consent are sent.
   */
  allowPriorEvents: boolean;
}

export type CapiDecision =
  | { send: true; testEventCode: string | null }
  | { send: false; status: "skipped" | "cancelled"; reason: string };

/**
 * Whether this conversion may be sent now. Called at send time, with the
 * consent as it stands then, so a revocation always wins.
 */
export function decideCapiSend(
  c: CapiCandidate,
  consent: CapiConsent | null,
  settings: CapiSettings,
  now = Date.now(),
): CapiDecision {
  if (!EVENT_ID.test(c.eventId)) return { send: false, status: "skipped", reason: "bad_event_id" };
  if (!consent) return { send: false, status: "skipped", reason: "no_consent" };
  if (!consent.granted) return { send: false, status: "cancelled", reason: "consent_revoked" };
  const at = c.eventTime.getTime();
  if (at > now + 60_000) return { send: false, status: "skipped", reason: "future_event" };
  if (now - at > CAPI_MAX_EVENT_AGE_MS) return { send: false, status: "skipped", reason: "too_old" };
  if (!settings.allowPriorEvents && at < consent.decidedAt.getTime()) {
    return { send: false, status: "skipped", reason: "before_consent" };
  }
  if (!consent.fbp && !consent.fbc) return { send: false, status: "skipped", reason: "no_browser_ids" };
  // Test accounts and provider test mode reach Meta only as Test Events.
  if (c.testAccount || !c.livemode) {
    if (!c.testAccount) return { send: false, status: "skipped", reason: "provider_test_mode" };
    if (!settings.testEventCode) return { send: false, status: "skipped", reason: "test_account" };
    return { send: true, testEventCode: settings.testEventCode };
  }
  return { send: true, testEventCode: null };
}

/**
 * The request body, minus the access token. Only these fields ever leave
 * Wiss: event name, original time, the pixel's event id, the public page,
 * and the browser's own Meta ids and user agent. No email, phone, name, IP,
 * account id, or anything from meetings.
 */
export function buildCapiBody(c: CapiCandidate, consent: CapiConsent, testEventCode: string | null) {
  const userData: Record<string, string> = {};
  if (consent.fbp) userData.fbp = consent.fbp;
  if (consent.fbc) userData.fbc = consent.fbc;
  if (consent.userAgent) userData.client_user_agent = consent.userAgent;
  return {
    data: [
      {
        event_name: c.eventName,
        event_time: Math.floor(c.eventTime.getTime() / 1000),
        event_id: c.eventId,
        action_source: "website",
        event_source_url: CAPI_SOURCE_URL[c.eventName],
        user_data: userData,
      },
    ],
    ...(testEventCode ? { test_event_code: testEventCode } : {}),
  };
}

export type CapiOutcome =
  | { kind: "sent"; eventsReceived: number; fbtraceId: string | null }
  | { kind: "rejected"; reason: string; fbtraceId: string | null }
  | { kind: "retry"; reason: string };

/**
 * Meta's reply, classified: accepted (events_received ≥ 1), a permanent
 * rejection (4xx other than throttling; retrying cannot help), or worth
 * retrying (429, 5xx, network). Only codes and trace ids are kept, never the
 * reply's free text.
 */
export function classifyCapiResponse(status: number, body: unknown): CapiOutcome {
  const b = (body && typeof body === "object" ? body : {}) as {
    events_received?: unknown;
    fbtrace_id?: unknown;
    error?: { code?: unknown; error_subcode?: unknown; type?: unknown; fbtrace_id?: unknown; is_transient?: unknown };
  };
  const trace = typeof b.fbtrace_id === "string" ? b.fbtrace_id : typeof b.error?.fbtrace_id === "string" ? b.error.fbtrace_id : null;
  if (status >= 200 && status < 300) {
    const received = typeof b.events_received === "number" ? b.events_received : 0;
    return received >= 1
      ? { kind: "sent", eventsReceived: received, fbtraceId: trace }
      : { kind: "rejected", reason: "events_received_0", fbtraceId: trace };
  }
  const code = typeof b.error?.code === "number" ? b.error.code : null;
  const sub = typeof b.error?.error_subcode === "number" ? b.error.error_subcode : null;
  const reason = `http_${status}${code !== null ? `_code_${code}` : ""}${sub !== null ? `_${sub}` : ""}`;
  if (status === 429 || status >= 500 || b.error?.is_transient === true) return { kind: "retry", reason };
  return { kind: "rejected", reason, fbtraceId: trace };
}
