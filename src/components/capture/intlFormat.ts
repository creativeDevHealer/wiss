import { INTL_LOCALE, type Locale } from "@/lib/i18n/config";

/**
 * Locale-aware date shapes the capture, delivery and shell surfaces need that
 * lib/format.ts does not provide (C22, §18.3). Always Asia/Jerusalem, in the
 * interface language (he-IL / en-GB). Durations, full dates and times come
 * from lib/format.ts with a locale argument.
 *
 * The Hebrew output is what these screens rendered before, so a Hebrew-
 * interface user sees no change.
 */

const TZ = "Asia/Jerusalem";

function asDate(value: string | Date): Date {
  return typeof value === "string" ? new Date(value) : value;
}

/** "01.10.2026" / "01/10/2026" — the quota reset date. */
export function fmtShortDate(iso: string | Date, locale: Locale): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    timeZone: TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(asDate(iso));
}

/** A calendar row: "שבת ה-12, 14:30" / "Sat 12, 14:30". */
export function fmtEventWhen(iso: string | Date, locale: Locale): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    timeZone: TZ,
    weekday: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(asDate(iso));
}

/** A month's name, 0-based: "ספטמבר" / "September". */
export function monthName(month: number, locale: Locale): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], { month: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, month, 15)),
  );
}

/** Sunday-first weekday headers: "א׳ … ש׳" / "Sun … Sat". */
export function weekdayHeaders(locale: Locale): string[] {
  const fmt = new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    weekday: locale === "he" ? "narrow" : "short",
    timeZone: "UTC",
  });
  // 2026-09-06 was a Sunday.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2026, 8, 6 + i, 12))));
}
