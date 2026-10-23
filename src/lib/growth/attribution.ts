/**
 * First-party acquisition attribution. [growth]
 *
 * The record travels as an encoded value in the navigation itself — a beacon
 * body on the landing pages, a `?attr=` parameter the register page carries
 * into POST /auth/register and through the OAuth redirect into the callback —
 * and is stored server-side exactly once, at signup. Deliberately NO cookie
 * and no browser storage: the product's privacy inventory (lib/legal.ts)
 * promises no measurement cookies, and this measurement keeps that promise.
 * The cost is honest and accepted: attribution survives one navigation chain
 * (ad click → landing → register), not a return visit days later.
 *
 * Privacy lines, in order of importance:
 *   - First-party only. No external pixel ever sees these values.
 *   - Pseudonymous: a per-page-load random id, UTM labels, the referrer's
 *     HOST (not the full URL) and the landing path. No IP, no user agent,
 *     no fingerprint, nothing persisted in the browser.
 *   - The encoded value round-trips through the visitor's browser, so
 *     everything here is parsed as hostile input: length-clamped,
 *     charset-filtered, closed field set.
 *
 * "Unknown" is a value, not an absence: an account with no attribution is
 * counted under source null and shown as its own row — never folded into a
 * named source and never dropped.
 *
 * Kept free of "server-only" so the unit tests and the client components can
 * share it.
 */

/** The query-string / body field the encoded record travels in. */
export const GROWTH_ATTR_PARAM = "attr";

export interface Attribution {
  /** Random id minted per page load; de-duplicates one load's beacons, nothing more. */
  visitorId: string | null;
  source: string | null; // utm_source
  medium: string | null; // utm_medium
  campaign: string | null; // utm_campaign
  content: string | null; // utm_content
  term: string | null; // utm_term
  /** Referrer host only (e.g. "www.google.com"), never the full URL. */
  referrerHost: string | null;
  /** First path seen on our site (e.g. "/welcome"), query stripped. */
  landingPath: string | null;
  /** ISO timestamp of the first touch, as the browser reported it. */
  firstTouchAt: string | null;
}

export const EMPTY_ATTRIBUTION: Attribution = {
  visitorId: null,
  source: null,
  medium: null,
  campaign: null,
  content: null,
  term: null,
  referrerHost: null,
  landingPath: null,
  firstTouchAt: null,
};

/** A label kept at most this long; longer input is cut, not refused. */
const MAX_LABEL = 100;
const MAX_PATH = 200;

/** Printable, no quotes/backslashes/angle brackets; enough for every real UTM. */
function cleanLabel(value: unknown, max = MAX_LABEL): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\-_. /+():|]/gu, "")
    .slice(0, max)
    .trim();
  return cleaned || null;
}

function cleanVisitorId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^[a-z0-9-]{8,64}$/.test(value) ? value : null;
}

function cleanIso(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function cleanPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.split("?")[0].split("#")[0].slice(0, MAX_PATH);
  return path.startsWith("/") ? path : null;
}

function cleanHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const host = value.trim().toLowerCase().slice(0, MAX_LABEL);
  return /^[a-z0-9.-]+$/.test(host) && host.includes(".") ? host : null;
}

/**
 * Parses an encoded attribution value (URI-encoded JSON). Anything malformed
 * degrades to the empty attribution — a broken value must never break signup.
 */
export function parseEncodedAttribution(raw: string | undefined | null): Attribution {
  if (!raw) return EMPTY_ATTRIBUTION;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return EMPTY_ATTRIBUTION;
  }
  if (!parsed || typeof parsed !== "object") return EMPTY_ATTRIBUTION;
  const o = parsed as Record<string, unknown>;
  return {
    visitorId: cleanVisitorId(o.v),
    source: cleanLabel(o.s),
    medium: cleanLabel(o.m),
    campaign: cleanLabel(o.c),
    content: cleanLabel(o.n),
    term: cleanLabel(o.t),
    referrerHost: cleanHost(o.r),
    landingPath: cleanPath(o.p),
    firstTouchAt: cleanIso(o.a),
  };
}

/** The wire form of a touch, compact keys to stay small in a URL. */
export function encodeAttribution(attr: Attribution): string {
  const o: Record<string, string> = {};
  if (attr.visitorId) o.v = attr.visitorId;
  if (attr.source) o.s = attr.source;
  if (attr.medium) o.m = attr.medium;
  if (attr.campaign) o.c = attr.campaign;
  if (attr.content) o.n = attr.content;
  if (attr.term) o.t = attr.term;
  if (attr.referrerHost) o.r = attr.referrerHost;
  if (attr.landingPath) o.p = attr.landingPath;
  if (attr.firstTouchAt) o.a = attr.firstTouchAt;
  return encodeURIComponent(JSON.stringify(o));
}

/**
 * Builds a first-touch record from a landing URL and referrer, client-side.
 * Our own hosts never count as a referrer (an internal hop is not a source).
 */
export function attributionFromLanding(opts: {
  visitorId: string;
  url: URL;
  referrer: string;
  now?: Date;
}): Attribution {
  const { url, referrer } = opts;
  let referrerHost: string | null = null;
  if (referrer) {
    try {
      const host = new URL(referrer).hostname.toLowerCase();
      const own = url.hostname.toLowerCase();
      const isOwn =
        host === own || host.endsWith(".wiss.co.il") || host === "wiss.co.il" || host.endsWith(".localhost");
      referrerHost = isOwn ? null : cleanHost(host);
    } catch {
      referrerHost = null;
    }
  }
  return {
    visitorId: cleanVisitorId(opts.visitorId),
    source: cleanLabel(url.searchParams.get("utm_source")),
    medium: cleanLabel(url.searchParams.get("utm_medium")),
    campaign: cleanLabel(url.searchParams.get("utm_campaign")),
    content: cleanLabel(url.searchParams.get("utm_content")),
    term: cleanLabel(url.searchParams.get("utm_term")),
    referrerHost,
    landingPath: cleanPath(url.pathname),
    firstTouchAt: (opts.now ?? new Date()).toISOString(),
  };
}

/**
 * Whether the record carries any acquisition signal at all. A touch with
 * neither UTM nor an external referrer is still a visit — an unknown one.
 */
export function hasSource(attr: Attribution): boolean {
  return !!(attr.source || attr.medium || attr.campaign || attr.referrerHost);
}

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

/**
 * The UTM parameters of the current page, re-encoded for carrying onto the
 * next link (the landing CTAs point at app.wiss.co.il, another origin, so
 * nothing but the URL itself can carry the source across). Returns a
 * `utm_a=b&utm_c=d` string, or "" when the page has none.
 */
export function sourceParamsFrom(url: URL): string {
  const out = new URLSearchParams();
  for (const key of UTM_KEYS) {
    const value = cleanLabel(url.searchParams.get(key));
    if (value) out.set(key, value);
  }
  return out.toString();
}

/**
 * The single label the dashboard groups by: utm_source first, else the
 * referrer host, else null — which the UI must present as "unknown", its own
 * row, never as zero and never merged into a named source.
 */
export function sourceKey(attr: { source: string | null; referrerHost: string | null }): string | null {
  return attr.source ?? attr.referrerHost ?? null;
}
