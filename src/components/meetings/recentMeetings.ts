/**
 * The dashboard's "Recent meetings": the sessions that already happened, and
 * the past calendar meetings the bot never joined, as one list newest first.
 *
 * Pure and client-safe, so the rules — which calendar meetings count, and the
 * window they are read from — are tested without a browser.
 */
import { dayKey, syncWindowStart } from "@/lib/calendar";

/** GET /calendar/events refuses a window wider than this. */
const RANGE_MAX_MS = 62 * 86_400_000;

/** A meeting as GET /calendar/events lists it — the fields this list reads. */
export interface CalendarEventRow {
  id: string;
  title: string | null;
  starts_at: string;
  is_all_day: boolean;
  dispatched_session_id: string | null;
}

/** A past calendar meeting with no session of its own. */
export interface PastCalendarMeeting {
  id: string;
  title: string;
  startsAt: string;
}

export type RecentItem<S> =
  | { kind: "session"; key: string; at: string; session: S }
  | { kind: "calendar"; key: string; at: string; meeting: PastCalendarMeeting };

/**
 * Where past calendar meetings are read from: the calendar's own listing
 * window — midnight in Jerusalem on the first of the previous month — up to
 * now, never wider than the endpoint allows.
 */
export function pastMeetingsRange(now: Date = new Date()): { from: string; to: string } {
  const from = Math.max(Date.parse(syncWindowStart(now)), now.getTime() - RANGE_MAX_MS);
  return { from: new Date(from).toISOString(), to: now.toISOString() };
}

/**
 * The calendar meetings that belong in the list: already started, with a time
 * (not all-day), and never dispatched — a meeting the bot joined is already
 * there as its session, and must not show twice.
 */
export function pastCalendarMeetings(events: CalendarEventRow[], now: Date = new Date()): PastCalendarMeeting[] {
  return events
    .filter((e) => Date.parse(e.starts_at) < now.getTime() && !e.is_all_day && !e.dispatched_session_id)
    .map((e) => ({ id: e.id, title: e.title ?? "", startsAt: e.starts_at }));
}

/** Sessions and calendar meetings as one list, newest first, cut to `limit` rows. */
export function mergeRecent<S extends { id: string; startedAt: string }>(
  sessions: readonly S[],
  meetings: readonly PastCalendarMeeting[],
  limit: number,
): RecentItem<S>[] {
  const at = (iso: string) => Date.parse(iso) || 0;
  const items: RecentItem<S>[] = [
    ...sessions.map((s) => ({ kind: "session" as const, key: `session:${s.id}`, at: s.startedAt, session: s })),
    ...meetings.map((m) => ({ kind: "calendar" as const, key: `event:${m.id}`, at: m.startsAt, meeting: m })),
  ];
  return items.sort((a, b) => at(b.at) - at(a.at)).slice(0, limit);
}

/** The recency headings the list is grouped under, as the existing app shows them. */
export type RecentGroup = "today" | "yesterday" | "week" | "month" | "earlier";

const DAY_MS = 86_400_000;

/** A Jerusalem day key ("2026-09-14") as a whole number of days, for differences. */
function dayNumber(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/**
 * The heading a meeting goes under, in Jerusalem days: today, yesterday, the
 * rest of this Sunday-to-Saturday week, the rest of this month, or earlier.
 */
export function recentGroup(at: string, now: Date = new Date()): RecentGroup {
  const today = dayKey(now);
  const day = dayKey(at);
  const diff = dayNumber(today) - dayNumber(day);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  // 0 = Sunday, the first day of the week in Israel.
  const weekday = new Date(dayNumber(today) * DAY_MS).getUTCDay();
  if (diff <= weekday) return "week";
  if (today.slice(0, 7) === day.slice(0, 7)) return "month";
  return "earlier";
}

/**
 * The list, newest first, under its headings. A heading appears only when it
 * has meetings; the items keep the order they came in.
 */
export function groupRecent<T extends { at: string }>(
  items: readonly T[],
  now: Date = new Date(),
): { group: RecentGroup; items: T[] }[] {
  const groups: { group: RecentGroup; items: T[] }[] = [];
  for (const item of items) {
    const group = recentGroup(item.at, now);
    const last = groups[groups.length - 1];
    if (last && last.group === group) last.items.push(item);
    else groups.push({ group, items: [item] });
  }
  return groups;
}
