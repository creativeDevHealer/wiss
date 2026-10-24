/**
 * Browser-storage consent. NFR-044, Privacy Protection Law Amendment 13.
 *
 * Two categories:
 *
 *   necessary    the sign-in cookies, the in-progress recording in IndexedDB,
 *                and the consent cookie itself — the service cannot work, or
 *                cannot remember the visitor's answer, without them. Never
 *                gated.
 *   preferences  the theme, the sidebar widths and the other conveniences kept
 *                in localStorage, and the plan-choice "later" kept in
 *                sessionStorage. Nice to have, not needed: written only after
 *                the visitor agrees, and removed from both stores when they
 *                withdraw.
 *
 * The choice is kept in a first-party cookie, `wiss_consent`, as
 * "v1.p1.<epoch seconds>" (p1 = preferences allowed, p0 = necessary only), for
 * 180 days, after which preferences require a new choice in storage settings.
 * Storage settings open only on request. Nothing is recorded before the
 * visitor answers: the banner itself writes nothing until a button is pressed.
 *
 * Every non-essential write in the client goes through `canStore`. The full
 * inventory of what is stored is `STORAGE` in lib/legal.ts, which /privacy
 * renders; a key added here must be added there.
 *
 * Client-safe: no server imports. On the server every check reads "no consent".
 */

export type ConsentCategory = "necessary" | "preferences";

export interface ConsentState {
  version: 1;
  /** Preference storage allowed. */
  preferences: boolean;
  /** When the choice was made, epoch seconds. */
  decidedAt: number;
}

export const CONSENT_COOKIE = "wiss_consent";
export const CONSENT_MAX_AGE_SECONDS = 180 * 24 * 3600;

/**
 * The browser-storage keys in the "preferences" category. Cleared on
 * withdrawal, and each disclosed in lib/legal.ts. Every write of one of these
 * must go through `canStore("preferences")`. All live in localStorage except
 * "wiss.planChoice.later", which lives in sessionStorage.
 */
export const PREFERENCE_KEYS = [
  "wiss.theme",
  "wiss.layout.v2",
  "wiss.player.rate",
  "wiss.player.skipSilence",
  "wiss.transcript.confidence",
  "wiss.transcript.fillers",
  "wiss.dismissed.calendar_connect",
  "wiss.record.display-explained",
  "wiss.quotaBanner.dismissed",
  "wiss.planChoice.later",
] as const;

/** Fired on window when the choice changes. */
export const CONSENT_CHANGED_EVENT = "wiss:consent-changed";
/** Fired on window to reopen the choice (the footer's "storage settings" link). */
export const CONSENT_OPEN_EVENT = "wiss:consent-open";

export function parseConsent(raw: string | null | undefined): ConsentState | null {
  if (!raw) return null;
  const m = /^v1\.p([01])\.(\d{1,12})$/.exec(raw.trim());
  if (!m) return null;
  const decidedAt = Number(m[2]);
  // An answer older than the cookie's own lifetime is no answer.
  if (Date.now() / 1000 - decidedAt > CONSENT_MAX_AGE_SECONDS) return null;
  return { version: 1, preferences: m[1] === "1", decidedAt };
}

export function serializeConsent(state: Pick<ConsentState, "preferences" | "decidedAt">): string {
  return `v1.p${state.preferences ? 1 : 0}.${Math.floor(state.decidedAt)}`;
}

/** One cookie's value from a Cookie header / document.cookie string. */
export function readCookie(cookies: string, name: string): string | null {
  for (const part of cookies.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

function rawCookie(): string | null {
  if (typeof document === "undefined") return null;
  try {
    return readCookie(document.cookie, CONSENT_COOKIE);
  } catch {
    return null;
  }
}

/** The visitor's answer, or null if they have not given one (or it lapsed). */
export function readConsent(): ConsentState | null {
  return parseConsent(rawCookie());
}

/** Whether storage in `category` may be written now. */
export function canStore(category: ConsentCategory): boolean {
  if (category === "necessary") return true;
  return readConsent()?.preferences === true;
}

/**
 * Records the visitor's answer. Allowing preferences stores the current theme
 * straight away (so the next load does not flash); declining removes every
 * preference key already present, in localStorage and sessionStorage alike.
 */
export function writeConsent(preferences: boolean): ConsentState {
  const state: ConsentState = { version: 1, preferences, decidedAt: Math.floor(Date.now() / 1000) };
  if (typeof document === "undefined") return state;
  const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
  document.cookie =
    `${CONSENT_COOKIE}=${serializeConsent(state)}; Path=/; Max-Age=${CONSENT_MAX_AGE_SECONDS}; SameSite=Lax${secure}`;
  if (preferences) persistCurrentPreferences();
  else clearPreferenceStorage();
  window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT));
  return state;
}

/**
 * Withdrawal: every preference key goes from both stores. Each store in its own
 * try, so one that is blocked cannot leave the other behind; and every key from
 * each, so a key that moves between the two is still cleared.
 */
function clearPreferenceStorage(): void {
  try {
    for (const key of PREFERENCE_KEYS) window.localStorage.removeItem(key);
  } catch {
    /* storage blocked; nothing was written either */
  }
  try {
    for (const key of PREFERENCE_KEYS) window.sessionStorage.removeItem(key);
  } catch {
    /* storage blocked; nothing was written either */
  }
}

function persistCurrentPreferences(): void {
  try {
    const theme = document.documentElement.getAttribute("data-theme");
    window.localStorage.setItem("wiss.theme", theme === "dark" || theme === "light" ? theme : "system");
  } catch {
    /* storage blocked; the account still carries the theme */
  }
}

/** For useSyncExternalStore: re-render when the choice changes, in this tab or another. */
export function subscribeConsent(onChange: () => void): () => void {
  const onStorage = () => onChange();
  window.addEventListener(CONSENT_CHANGED_EVENT, onChange);
  window.addEventListener("focus", onStorage);
  return () => {
    window.removeEventListener(CONSENT_CHANGED_EVENT, onChange);
    window.removeEventListener("focus", onStorage);
  };
}

/** A stable snapshot (the raw cookie value) for useSyncExternalStore. */
export function consentSnapshot(): string | null {
  return rawCookie();
}

/** Opens inline privacy settings without covering the current page with a banner. */
export function openConsentSettings(): void {
  if (typeof window !== "undefined") window.location.assign("/privacy#storage-settings");
}
