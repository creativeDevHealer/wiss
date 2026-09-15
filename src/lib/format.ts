import type { SessionSource, SessionStatus } from "./types";
import { DEFAULT_LOCALE, INTL_LOCALE, type Locale } from "./i18n/config";
import { meetingsEn, meetingsHe } from "./i18n/dictionaries/areas/meetings";

/**
 * Labels and formatters every area imports. C14, C22, NFR-004.
 *
 * Each function takes an optional trailing `locale`, Hebrew by default, so
 * callers written before the English interface keep compiling and keep
 * rendering exactly what they did. Client callers pass `useT().locale`; server
 * callers pass getLocale() or the recipient's users.ui_locale. The default is
 * deliberately not read from the document: a client component is rendered on
 * the server too, and the two renders must agree.
 *
 * The words live in the meetings dictionary (t("mtg.source.…") and friends);
 * this module reads them directly so an unknown code can fall back instead of
 * rendering a raw key. Dates are Asia/Jerusalem (§18.3) in he-IL / en-GB.
 */

const TZ = "Asia/Jerusalem";
const MTG = { he: meetingsHe, en: meetingsEn } as const;

type Group = "source" | "status" | "failure" | "notification";
function table(group: Group, locale: Locale): Readonly<Record<string, string>> {
  return (MTG[locale] ?? MTG.he)[group] as Readonly<Record<string, string>>;
}

function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}

// One formatter per locale and shape: the archive formats hundreds of rows.
const formatters = new Map<string, Intl.DateTimeFormat>();
function dateFormat(locale: Locale, key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `${locale}:${key}`;
  let f = formatters.get(id);
  if (!f) {
    f = new Intl.DateTimeFormat(INTL_LOCALE[locale] ?? INTL_LOCALE.he, { timeZone: TZ, ...options });
    formatters.set(id, f);
  }
  return f;
}

/** Every duration in the product is formatted through here, never inline. */
export function formatDuration(totalSeconds: number, locale: Locale = DEFAULT_LOCALE): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const words = (MTG[locale] ?? MTG.he).format;
  if (h > 0) return fill(words.durationHours, { h, m, mm: String(m).padStart(2, "0") });
  return fill(words.durationMinutes, { m });
}

/** A position in a recording, m:ss. The same in every language. */
export function formatClock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

export function formatDate(iso: string, locale: Locale = DEFAULT_LOCALE): string {
  return dateFormat(locale, "date", { day: "numeric", month: "long" }).format(new Date(iso));
}

/** "14 September 2026" / "14 בספטמבר 2026" — the meeting page's date line. */
export function formatLongDate(iso: string, locale: Locale = DEFAULT_LOCALE): string {
  return dateFormat(locale, "longdate", { day: "numeric", month: "long", year: "numeric" }).format(new Date(iso));
}

export function formatDateTime(iso: string, locale: Locale = DEFAULT_LOCALE): string {
  return dateFormat(locale, "datetime", {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function formatTime(iso: string, locale: Locale = DEFAULT_LOCALE): string {
  return dateFormat(locale, "time", { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

/** "Saturday 12 September" / "יום שבת, 12 בספטמבר" — the dashboard's heading. */
export function formatDayHeading(date: Date | string, locale: Locale = DEFAULT_LOCALE): string {
  return dateFormat(locale, "day", { weekday: "long", day: "numeric", month: "long" }).format(new Date(date));
}

/** A plain number in the interface language's conventions (1.5, 1,200). */
export function formatNumber(value: number, locale: Locale = DEFAULT_LOCALE, maximumFractionDigits = 1): string {
  return new Intl.NumberFormat(INTL_LOCALE[locale] ?? INTL_LOCALE.he, { maximumFractionDigits }).format(value);
}

/** Hebrew labels, kept for callers that index them directly. Prefer sourceLabel(). */
export const SOURCE_LABEL: Record<SessionSource, string> = { ...meetingsHe.source };

export function sourceLabel(source: string, locale: Locale = DEFAULT_LOCALE): string {
  return table("source", locale)[source] ?? source;
}

/** [meetings] C14: a label for every one of the thirteen states (Hebrew; prefer statusLabel()). */
export const STATUS_LABEL: Record<SessionStatus, string> = { ...meetingsHe.status };

/**
 * [meetings] The label for a status string off the wire. A status this build
 * does not know is named as unknown — never shown as another state (the
 * workspace used to render anything unrecognised as "ready").
 */
export function statusLabel(status: string, locale: Locale = DEFAULT_LOCALE): string {
  return table("status", locale)[status] ?? (MTG[locale] ?? MTG.he).format.unknownStatus;
}

/**
 * Closed set of failure reasons (TDD §25.1). The interface localises from the
 * code — a raw provider string is never surfaced. Hebrew; prefer failureMessage().
 */
export const FAILURE_LABEL: Record<string, string> = { ...meetingsHe.failure };

/**
 * The user-facing message for a failure code.
 *
 * An unknown code falls back to the generic message rather than rendering the
 * code itself: appendix 25.1 is closed, so anything outside it is a bug in the
 * table — and a raw code on screen is untranslatable.
 */
export function failureMessage(code: string | null | undefined, locale: Locale = DEFAULT_LOCALE): string {
  const t = table("failure", locale);
  if (!code) return t.internal_error;
  return t[code] ?? t.internal_error;
}

/**
 * Notification codes → the words a person reads.
 *
 * The server stores codes, never pre-translated copy (§16.1: the client
 * localises from a stable code). The feed used to print the code itself, so a
 * user saw "quota.exhausted". A body is either a code in this table or free
 * text — usually a meeting's title — which is shown as it is.
 *
 * Hebrew, kept for callers that index it; prefer notificationText(code, locale).
 * New codes go into the meetings dictionary's `notification` group, both languages.
 */
export const NOTIFICATION_TEXT: Record<string, string> = { ...meetingsHe.notification };

export function notificationText(code: string, locale: Locale = DEFAULT_LOCALE): string {
  return table("notification", locale)[code] ?? code;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
