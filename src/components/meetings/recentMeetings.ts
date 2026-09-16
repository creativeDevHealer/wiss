/**
 * The dashboard's "Recent meetings" and My Meetings: the sessions that already
 * happened, and the past calendar meetings the bot never joined, as one list
 * newest first.
 *
 * Pure and client-safe, so the rules — which calendar meetings count, the
 * window they are read from, the filters they answer and where they sit among
 * the sessions — are tested without a browser.
 */
import { CALENDAR_TZ, dayKey, syncWindowStart } from "@/lib/calendar";
import { searchKey } from "@/lib/server/hebrew";

/** GET /calendar/events refuses a window wider than this. */
const RANGE_MAX_MS = 62 * 86_400_000;

/** A meeting as GET /calendar/events lists it — the fields this list reads. */
export interface CalendarEventRow {
  id: string;
  title: string | null;
  starts_at: string;
  is_all_day: boolean;
  dispatched_session_id: string | null;
  platform?: string | null;
  ends_at?: string | null;
}

/** A past calendar meeting with no session of its own. */
export interface PastCalendarMeeting {
  id: string;
  title: string;
  startsAt: string;
  /** The calendar's meeting platform, when the listing carries it (My Meetings' platform filter). */
  platform?: string | null;
  /** When it ends, when the listing carries it; null when the calendar gave no end. */
  endsAt?: string | null;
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
    .map((e) => ({
      id: e.id,
      title: e.title ?? "",
      startsAt: e.starts_at,
      ...(e.platform !== undefined ? { platform: e.platform } : {}),
      ...(e.ends_at !== undefined ? { endsAt: e.ends_at } : {}),
    }));
}

/**
 * Whether a past calendar meeting can be opened as a meeting page: it is over
 * — its end, or its start where the calendar gave no end, is behind us. POST
 * /calendar/events/:id/session applies the same rule and refuses one still
 * running, which the bot may yet be sent to.
 */
export function meetingEnded(meeting: PastCalendarMeeting, now: Date = new Date()): boolean {
  const end = Date.parse(meeting.endsAt ?? meeting.startsAt);
  return Number.isFinite(end) && end <= now.getTime();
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

/**
 * Whether a past calendar meeting answers My Meetings' filters — the very
 * query GET /sessions is sent — read as the server reads a bot meeting that
 * failed before it recorded: the title search on the §9.4 search key (from two
 * letters), the "failed" status, the bot source, its calendar platform, its
 * start for the date range, and no duration (0 s, as the server counts a
 * session without one). A folder (or "unfiled"), favourites, a tag or a
 * participant is something only a session can have, so any of them leaves it out.
 */
export function matchesArchiveFilters(meeting: PastCalendarMeeting, params: Readonly<Record<string, string>>): boolean {
  if (params.folder_id || params.favorite || params.tag || params.participant) return false;

  const statuses = [...(params.status ?? "").split(","), params.status_group ?? ""].filter(Boolean);
  if (statuses.length && !statuses.includes("failed")) return false;
  if (params.source && params.source !== "bot") return false;
  if (params.platform && params.platform !== meeting.platform) return false;

  const at = Date.parse(meeting.startsAt);
  if (params.from && !(at >= Date.parse(params.from))) return false;
  if (params.to && !(at <= Date.parse(params.to))) return false;
  if (params.min_duration && Number(params.min_duration) > 0) return false;
  if (params.max_duration && Number(params.max_duration) < 0) return false;

  const q = params.q?.trim() ?? "";
  if (q.length >= 2) {
    const key = searchKey(q);
    if (key && !searchKey(meeting.title).includes(key)) return false;
  }
  return true;
}

/**
 * My Meetings' list: the sessions in the order the server pages them, each
 * calendar meeting placed before the first session that started before it.
 * Until the last page is in (`complete` false), a meeting older than every
 * loaded session waits — the next page may begin with sessions newer than it —
 * so rows already shown never move as more pages load. A meeting listed twice
 * shows once.
 */
export function interleaveRecent<S extends { id: string; startedAt: string }>(
  sessions: readonly S[],
  meetings: readonly PastCalendarMeeting[],
  complete: boolean,
): RecentItem<S>[] {
  const at = (iso: string) => Date.parse(iso) || 0;
  const pending = [...new Map(meetings.map((m) => [m.id, m])).values()].sort((a, b) => at(b.startsAt) - at(a.startsAt));
  const items: RecentItem<S>[] = [];
  let next = 0;
  const place = (m: PastCalendarMeeting) => items.push({ kind: "calendar", key: `event:${m.id}`, at: m.startsAt, meeting: m });
  for (const s of sessions) {
    while (next < pending.length && at(pending[next].startsAt) > at(s.startedAt)) place(pending[next++]);
    items.push({ kind: "session", key: `session:${s.id}`, at: s.startedAt, session: s });
  }
  if (complete) while (next < pending.length) place(pending[next++]);
  return items;
}

/** The recency headings the list is grouped under, as the existing app shows them. */
export type RecentGroup = "today" | "yesterday" | "week" | "month" | "earlier";

const DAY_MS = 86_400_000;

/** A day key ("2026-09-14") as a whole number of days, for differences. */
function dayNumber(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/**
 * The heading a meeting goes under: today, yesterday, the rest of this
 * Sunday-to-Saturday week, the rest of this month, or earlier.
 *
 * The days are counted in the zone given — Asia/Jerusalem by default, which
 * is what the server renders; a mounted client passes the viewer's own zone,
 * so a meeting at half past midnight is under "today" for whoever was in it.
 */
export function recentGroup(at: string, now: Date = new Date(), tz: string = CALENDAR_TZ): RecentGroup {
  const today = dayKey(now, tz);
  const day = dayKey(at, tz);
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
  tz: string = CALENDAR_TZ,
): { group: RecentGroup; items: T[] }[] {
  const groups: { group: RecentGroup; items: T[] }[] = [];
  for (const item of items) {
    const group = recentGroup(item.at, now, tz);
    const last = groups[groups.length - 1];
    if (last && last.group === group) last.items.push(item);
    else groups.push({ group, items: [item] });
  }
  return groups;
}
