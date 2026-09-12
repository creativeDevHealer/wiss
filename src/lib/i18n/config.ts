/**
 * Interface-language configuration. C22, NFR-002, NFR-004, ADR-06.
 *
 * Plain module — no React, no server-only imports — so the root layout, the
 * middleware, route handlers and client components all read the same facts.
 *
 * The interface language is `users.ui_locale`, mirrored into the `wiss_locale`
 * cookie by GET /me and PATCH /profile so the root layout can set
 * `<html lang dir>` before any client code runs. It is independent of the
 * transcription language (NFR-004), which lives in preferences and per meeting.
 */

export const LOCALES = ["he", "en"] as const;
export type Locale = (typeof LOCALES)[number];

/** Hebrew first: RTL is the default document direction (ADR-06). */
export const DEFAULT_LOCALE: Locale = "he";

/** Read by the root layout; written by the API from users.ui_locale. */
export const LOCALE_COOKIE = "wiss_locale";

export function isLocale(value: unknown): value is Locale {
  return value === "he" || value === "en";
}

export function dirFor(locale: Locale): "rtl" | "ltr" {
  return locale === "he" ? "rtl" : "ltr";
}

/** The BCP 47 tag for Intl formatting; dates default to Asia/Jerusalem (§18.3). */
export const INTL_LOCALE: Record<Locale, string> = { he: "he-IL", en: "en-GB" };

/** The endonym, so the switch reads correctly whichever language is active. */
export const LOCALE_NAME: Record<Locale, string> = { he: "עברית", en: "English" };
