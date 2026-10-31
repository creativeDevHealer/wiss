/** Wiss-only, consent-gated Meta image pixel. No third-party script can read the app DOM. */
import { readCookie } from "./consent";

export const WISS_PIXEL_ID = "3473514812844970";
export const MARKETING_COOKIE = "wiss_marketing";
export const MARKETING_CHANGED = "wiss:marketing-changed";
const MAX_AGE = 180 * 86400;
const pending = new Set<HTMLImageElement>();
const sent = new Set<string>();
export type MarketingEvent = "PageView" | "CompleteRegistration" | "StartTrial";

export function parseMarketingConsent(raw: string | null, now = Date.now()): boolean | null {
  const match = /^v1\.([01])\.(\d+)$/.exec(raw ?? "");
  if (!match || now / 1000 - Number(match[2]) > MAX_AGE || Number(match[2]) > now / 1000 + 60) return null;
  return match[1] === "1";
}
export function marketingSnapshot(): string | null {
  return typeof document === "undefined" ? null : readCookie(document.cookie, MARKETING_COOKIE);
}
export function marketingAllowed(): boolean { return parseMarketingConsent(marketingSnapshot()) === true; }
export function subscribeMarketing(fn: () => void): () => void {
  window.addEventListener(MARKETING_CHANGED, fn);
  window.addEventListener("focus", fn);
  return () => { window.removeEventListener(MARKETING_CHANGED, fn); window.removeEventListener("focus", fn); };
}
export function writeMarketingConsent(allow: boolean): void {
  const domain = /^(app\.|www\.)?wiss\.co\.il$/.test(location.hostname) ? "; Domain=wiss.co.il" : "";
  document.cookie = `${MARKETING_COOKIE}=v1.${allow ? 1 : 0}.${Math.floor(Date.now()/1000)}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}${domain}`;
  if (!allow) {
    sent.clear();
    try { localStorage.removeItem("wiss.marketing.sent"); } catch { /* blocked storage */ }
    for (const name of ["_fbp", "_fbc"]) document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${domain}`;
  }
  window.dispatchEvent(new Event(MARKETING_CHANGED));
}
/** Consent-gated attribution, shared between the landing and app subdomains. */
export function marketingAttribution(): { fbp?: string; fbc?: string } {
  if (!marketingAllowed() || !/^(app\.|www\.)?wiss\.co\.il$/.test(location.hostname)) return {};
  const set = (name: string, value: string) => {
    document.cookie = `${name}=${value}; Path=/; Domain=wiss.co.il; Max-Age=7776000; SameSite=Lax; Secure`;
  };
  let fbp = readCookie(document.cookie, "_fbp");
  if (!/^fb\.1\.\d+\.\d+$/.test(fbp ?? "")) {
    fbp = `fb.1.${Date.now()}.${Math.floor(Math.random() * 2147483647)}`;
    set("_fbp", fbp);
  }
  let fbc = readCookie(document.cookie, "_fbc");
  const click = new URLSearchParams(location.search ?? "").get("fbclid");
  if (click && /^[A-Za-z0-9_-]{5,500}$/.test(click) && !fbc?.endsWith(`.${click}`)) {
    fbc = `fb.1.${Date.now()}.${click}`;
    set("_fbc", fbc);
  }
  return { fbp: fbp!, ...(/^fb\.1\.\d+\.[A-Za-z0-9_-]{5,500}$/.test(fbc ?? "") ? { fbc: fbc! } : {}) };
}

/** Only public acquisition routes. Query strings, fragments and private meeting paths never leave Wiss. */
export function marketingPage(pathname: string): string | null {
  return ["/", "/register", "/login", "/onboarding"].includes(pathname) ? pathname : null;
}
/**
 * The address a public page is actually served from: the landing on
 * wiss.co.il, everything else on app.wiss.co.il (middleware redirects there).
 * The server's CAPI source_url (lib/meta-capi-rules) must be this same value.
 */
export function marketingPageUrl(page: string): string {
  return page === "/" ? "https://wiss.co.il/" : `https://app.wiss.co.il${page}`;
}
export function metaEventUrl(event: MarketingEvent, pathname: string, timestamp = Date.now()): string | null {
  const page = marketingPage(pathname);
  if (!page || !["PageView", "CompleteRegistration", "StartTrial"].includes(event)) return null;
  const q = new URLSearchParams({ id: WISS_PIXEL_ID, ev: event, dl: marketingPageUrl(page), noscript: "1", ts: String(timestamp) });
  return `https://www.facebook.com/tr?${q}`;
}
/** No email, account ID, form values, recordings, transcripts, query strings or referrer. */
export function trackMarketing(
  event: MarketingEvent,
  pathname: string,
  dedupKey?: string,
  opts: { eventId?: string; onSent?: () => void } = {},
): boolean {
  if (!marketingAllowed() || !/^(app\.|www\.)?wiss\.co\.il$/.test(location.hostname)) return false;
  const base = metaEventUrl(event, pathname);
  if (!base) return false;
  const url = new URL(base);
  for (const [name, value] of Object.entries(marketingAttribution())) url.searchParams.set(name, value);
  // Meta's own deduplication key: an opaque server id (a trial's row id or the
  // signed registration marker), never personal data.
  if (opts.eventId && /^(?:[0-9A-Z]{26}|registration-[0-9a-f]{64})$/.test(opts.eventId)) url.searchParams.set("eid", opts.eventId);
  const key = dedupKey ? `${event}:${dedupKey}` : null;
  let remembered: string[] = [];
  try { remembered = JSON.parse(localStorage.getItem("wiss.marketing.sent") ?? "[]"); if (!Array.isArray(remembered)) remembered = []; } catch { /* blocked */ }
  if (key && (sent.has(key) || remembered.includes(key))) return false;
  if (key) sent.add(key);
  const pixel = new Image(1, 1);
  pixel.referrerPolicy = "no-referrer";
  pending.add(pixel);
  pixel.onload = () => {
    pending.delete(pixel);
    opts.onSent?.();
    if (key && marketingAllowed()) {
      try { localStorage.setItem("wiss.marketing.sent", JSON.stringify([...new Set([...remembered, key])].slice(-50))); } catch { /* blocked */ }
    }
  };
  pixel.onerror = () => { pending.delete(pixel); if (key) sent.delete(key); };
  pixel.src = url.toString();
  return true;
}
/** The subscription is server-confirmed; a URL marker or checkout click is never a conversion. */
export function isConfirmedTrial(subscription: { status?: string; trial_end?: string | null } | null | undefined, now = Date.now()): boolean {
  return subscription?.status === "trialing" && !!subscription.trial_end && Date.parse(subscription.trial_end) > now;
}
