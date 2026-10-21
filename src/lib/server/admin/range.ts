/**
 * The admin dashboard's date filter. [admin]
 *
 * One range feeds every metric and chart, so they can never disagree about
 * what "the period" is. The range is a pair of *Israeli civil days* (YYYY-MM-DD
 * in Asia/Jerusalem), inclusive on both ends; SQL turns each day into its UTC
 * instant with `($day::date)::timestamp at time zone 'Asia/Jerusalem'`, so DST
 * is Postgres's problem, not ours.
 *
 * Presets resolve against "today" in Asia/Jerusalem — the admin thinks in
 * Israeli days, like the quota period (app.quota_period).
 *
 * Kept free of "server-only" so the unit tests can import it directly.
 */

export const ADMIN_TZ = "Asia/Jerusalem";

export const ADMIN_PRESETS = ["today", "7d", "30d", "month"] as const;
export type AdminPreset = (typeof ADMIN_PRESETS)[number];

export interface AdminRange {
  /** First Israeli day of the range, YYYY-MM-DD, inclusive. */
  fromDay: string;
  /** Last Israeli day of the range, YYYY-MM-DD, inclusive. */
  toDay: string;
  /** The preset that produced the range, when one did. */
  preset: AdminPreset | null;
  /** Number of civil days covered. */
  days: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A range wider than this is refused rather than silently truncated. */
export const MAX_RANGE_DAYS = 400;

/** Today's civil date in `tz`, as YYYY-MM-DD (en-CA formats exactly that). */
export function todayIn(tz: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Date arithmetic on the ISO string itself, so no timezone can shift it. */
export function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + delta));
  return t.toISOString().slice(0, 10);
}

function spanDays(fromDay: string, toDay: string): number {
  const [fy, fm, fd] = fromDay.split("-").map(Number);
  const [ty, tm, td] = toDay.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
}

function isRealDay(day: string): boolean {
  if (!DAY.test(day)) return false;
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export class RangeError_ extends Error {}

/**
 * Resolves `preset` or `from`+`to` query parameters into an AdminRange.
 * No parameters means today. Invalid input throws RangeError_, which the
 * handler maps to a validation problem.
 */
export function resolveAdminRange(
  params: { preset?: string | null; from?: string | null; to?: string | null },
  now: Date = new Date(),
): AdminRange {
  const today = todayIn(ADMIN_TZ, now);

  if (params.from || params.to) {
    const fromDay = params.from ?? params.to!;
    const toDay = params.to ?? params.from!;
    if (!isRealDay(fromDay) || !isRealDay(toDay)) throw new RangeError_("from/to must be YYYY-MM-DD dates.");
    if (fromDay > toDay) throw new RangeError_("from must not be after to.");
    const days = spanDays(fromDay, toDay);
    if (days > MAX_RANGE_DAYS) throw new RangeError_(`Range is capped at ${MAX_RANGE_DAYS} days.`);
    return { fromDay, toDay, preset: null, days };
  }

  const preset = (params.preset ?? "today") as AdminPreset;
  if (!ADMIN_PRESETS.includes(preset)) throw new RangeError_("Unknown preset.");
  switch (preset) {
    case "today":
      return { fromDay: today, toDay: today, preset, days: 1 };
    case "7d":
      return { fromDay: addDays(today, -6), toDay: today, preset, days: 7 };
    case "30d":
      return { fromDay: addDays(today, -29), toDay: today, preset, days: 30 };
    case "month": {
      const fromDay = `${today.slice(0, 7)}-01`;
      return { fromDay, toDay: today, preset, days: spanDays(fromDay, today) };
    }
  }
}
