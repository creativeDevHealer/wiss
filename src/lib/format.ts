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
 * rendering a raw key.
 *
 * Every date function also takes an optional trailing time zone, Asia/Jerusalem
 * (§18.3) by default, in he-IL / en-GB. The default is what the server renders
 * and what every caller written before viewer zones still gets; a client that
 * has mounted passes the viewer's own zone (lib/useViewerZone.ts) so a person
 * reads a meeting's time on their own clock. Nothing the server decides — bot
 * dispatch, job schedules, quota periods, the calendar sync window — is
 * formatted through a viewer zone.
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

// One formatter per locale, shape and zone: the archive formats hundreds of rows.
const formatters = new Map<string, Intl.DateTimeFormat>();
function dateFormat(
  locale: Locale,
  key: string,
  options: Intl.DateTimeFormatOptions,
  tz: string = TZ,
): Intl.DateTimeFormat {
  const id = `${locale}:${key}:${tz}`;
  let f = formatters.get(id);
  if (!f) {
    const tag = INTL_LOCALE[locale] ?? INTL_LOCALE.he;
    try {
      f = new Intl.DateTimeFormat(tag, { timeZone: tz, ...options });
    } catch {
      // A zone name this engine does not know (a stale browser id): Jerusalem,
      // exactly as this module read dates before zones were passed at all.
      f = new Intl.DateTimeFormat(tag, { timeZone: TZ, ...options });
    }
    formatters.set(id, f);
  }
  return f;
}

function asDate(value: string | Date): Date {
  return typeof value === "string" ? new Date(value) : value;
}

// The calendar day a moment falls on in a zone, as "2026-09-14" — en-CA writes
// exactly that order. Only "today" and "yesterday" are read from it, so it is
// never shown; lib/calendar.ts keeps the same shape for the rail's days.
const dayKeys = new Map<string, Intl.DateTimeFormat>();
function dayKeyIn(at: Date, tz: string): string {
  let f = dayKeys.get(tz);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
    try {
      f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, ...options });
    } catch {
      f = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, ...options });
    }
    dayKeys.set(tz, f);
  }
  return f.format(at);
}

/** The day before a day key, by the calendar — never "24 hours earlier", which a daylight-saving change moves. */
function dayBefore(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const at = new Date(Date.UTC(y, m - 1, d - 1));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

/** Whether a moment is today or yesterday in `tz` — null for any other day. */
function relativeDay(at: Date, now: Date, tz: string): "today" | "yesterday" | null {
  const today = dayKeyIn(now, tz);
  const day = dayKeyIn(at, tz);
  if (day === today) return "today";
  return day === dayBefore(today) ? "yesterday" : null;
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

/**
 * "7 בספט׳ 2026" / "7 Sep 2026" — a date on its own, the short shape the app
 * we match writes in every row and every quiet label (a task's due date, a
 * search's range). The year is always there, as its rows show it.
 */
export function formatDate(iso: string | Date, locale: Locale = DEFAULT_LOCALE, tz: string = TZ): string {
  const text = dateFormat(locale, "date", { day: "numeric", month: "short", year: "numeric" }, tz).format(asDate(iso));
  // en-GB's short September is "Sept" in current CLDR; the app we match writes "Sep".
  return locale === "en" ? text.replace(/\bSept\b/, "Sep") : text;
}

/** "14 September 2026" / "14 בספטמבר 2026" — the meeting page's date line, in the long month. */
export function formatLongDate(iso: string | Date, locale: Locale = DEFAULT_LOCALE, tz: string = TZ): string {
  return dateFormat(locale, "longdate", { day: "numeric", month: "long", year: "numeric" }, tz).format(asDate(iso));
}

/**
 * "היום 22:58" / "אתמול 22:58" / "7 בספט׳ 2026" — a moment as the app we match
 * writes it: today and yesterday by name with the clock, 24-hour; any other day
 * as its date, with no time, so a row reads at a glance how recent it is.
 *
 * `now` is a parameter only so tests can stand still.
 */
export function formatDateTime(
  iso: string | Date,
  locale: Locale = DEFAULT_LOCALE,
  tz: string = TZ,
  now: Date = new Date(),
): string {
  const at = asDate(iso);
  const day = relativeDay(at, now, tz);
  if (!day) return formatDate(at, locale, tz);
  const words = (MTG[locale] ?? MTG.he).format;
  // Both languages put the word first ("אתמול 22:58", "Yesterday 22:58"); the
  // clock is left to the bidi algorithm, which reads it as one number either way.
  return `${day === "today" ? words.today : words.yesterday} ${formatTime(at, locale, tz)}`;
}

/**
 * "14 בספטמבר 2026 בשעה 22:58" / "14 September 2026 at 22:58" — a moment that
 * has to stand on its own, away from the day it is read on: a printed
 * document, or a dispatch still to come. Never "today", which a page kept open
 * overnight, or a printout read tomorrow, would make a lie.
 */
export function formatLongDateTime(iso: string | Date, locale: Locale = DEFAULT_LOCALE, tz: string = TZ): string {
  return dateFormat(
    locale,
    "longdatetime",
    { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
    tz,
  ).format(asDate(iso));
}

/** "22:58", always 24-hour — an engine that says "24:00" for midnight is pinned by hourCycle. */
export function formatTime(iso: string | Date, locale: Locale = DEFAULT_LOCALE, tz: string = TZ): string {
  return dateFormat(locale, "time", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, tz).format(asDate(iso));
}

/** "Saturday 12 September" / "יום שבת, 12 בספטמבר" — the dashboard's heading. */
export function formatDayHeading(date: Date | string, locale: Locale = DEFAULT_LOCALE, tz: string = TZ): string {
  return dateFormat(locale, "day", { weekday: "long", day: "numeric", month: "long" }, tz).format(asDate(date));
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
