/**
 * The calendar's days and times, and the rules for a meeting entered or edited
 * in Wiss. FR-CAP-001, FR-CAP-003, FR-INT-002, §8.1, §18.3
 *
 * Pure and client-safe, like meetingLinks.ts: the rail's month view and day
 * panel, the edit dialog, the calendar API and the sync worker all read these
 * definitions, so the day a meeting is drawn on, the time the dialog shows and
 * the time the server stores cannot disagree.
 *
 * A day or a time is named in a zone, and the zone is Asia/Jerusalem unless a
 * caller says otherwise: everything the server decides — the sync window, the
 * ranges a listing is asked for, a dispatch — is Jerusalem (§18.3), and so is
 * every render on the server. A client that has mounted passes the viewer's own
 * zone (lib/useViewerZone.ts) for the days it draws and the times it shows, and
 * then keeps the pair — the day a panel is opened on and the time typed in it —
 * in that same zone, so a saved meeting stays on the instant the user read.
 */
import { parseMeetingUrl, type MeetingPlatform } from "./server/meetingLinks";

export const CALENDAR_TZ = "Asia/Jerusalem";

const HOUR_MS = 3_600_000;

// ---------------------------------------------------------------------------
// Days and times in a zone — Asia/Jerusalem unless the caller names another
// ---------------------------------------------------------------------------

const PARTS_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
};

// One formatter per zone: a month view reads hundreds of instants.
const PARTS = new Map<string, Intl.DateTimeFormat>();
function partsIn(tz: string): Intl.DateTimeFormat {
  let f = PARTS.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...PARTS_OPTIONS });
    } catch {
      // A zone name this engine does not know: Jerusalem, as before zones were passed.
      f = new Intl.DateTimeFormat("en-GB", { timeZone: CALENDAR_TZ, ...PARTS_OPTIONS });
    }
    PARTS.set(tz, f);
  }
  return f;
}

interface WallClock {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClock(date: Date, tz: string): WallClock {
  const out: Record<string, number> = {};
  for (const part of partsIn(tz).formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  // `% 24`: an engine that still says "24" for midnight.
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute, second: out.second };
}

const pad = (n: number) => String(n).padStart(2, "0");

function asDate(value: string | Date): Date {
  return typeof value === "string" ? new Date(value) : value;
}

/** "2026-09-07": the calendar day a moment falls on, in `tz` (Jerusalem by default). */
export function dayKey(value: string | Date, tz: string = CALENDAR_TZ): string {
  const w = wallClock(asDate(value), tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** "23:00": the wall-clock time in `tz` (Jerusalem by default), always 24-hour. */
export function timeOfDay(value: string | Date, tz: string = CALENDAR_TZ): string {
  const w = wallClock(asDate(value), tz);
  return `${pad(w.hour)}:${pad(w.minute)}`;
}

/** The key of one day of a month grid; `month` is 0-based, as Date's is. */
export function dayKeyOf(year: number, month: number, day: number): string {
  return `${year}-${pad(month + 1)}-${pad(day)}`;
}

/** The year and 0-based month a moment falls in, in `tz` (Jerusalem by default). */
export function monthOf(value: string | Date, tz: string = CALENDAR_TZ): { year: number; month: number } {
  const w = wallClock(asDate(value), tz);
  return { year: w.year, month: w.month - 1 };
}

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A zone's offset from UTC at a moment, in milliseconds (Jerusalem's: two hours or three). */
function offsetAt(ms: number, tz: string): number {
  const w = wallClock(new Date(ms), tz);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The moment a day and wall-clock time name in `tz` (Jerusalem by default), as
 * an ISO string — or null when either is malformed. The second pass settles the
 * offset across a daylight-saving change; a time the spring change skips lands
 * an hour later.
 */
export function zonedToUtc(day: string, time: string, tz: string = CALENDAR_TZ): string | null {
  const d = DAY_KEY.exec(day);
  const t = TIME.exec(time);
  if (!d || !t) return null;
  const [year, month, date] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const probe = new Date(Date.UTC(year, month - 1, date));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== date) return null;
  const wall = Date.UTC(year, month - 1, date, Number(t[1]), Number(t[2]));
  let at = wall - offsetAt(wall, tz);
  const settled = wall - offsetAt(at, tz);
  if (settled !== at) at = settled;
  return new Date(at).toISOString();
}

/**
 * A day as a Date at noon UTC, for Intl formatting. Noon so the date itself
 * survives any zone within eleven hours of UTC — Jerusalem among them — but a
 * day key is already a local day, so name it with `formatDayHeading(…, "UTC")`
 * rather than re-reading it in a zone that could move it.
 */
export function dayDate(day: string): Date {
  const d = DAY_KEY.exec(day);
  return d ? new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), 12)) : new Date(Number.NaN);
}

/** A month grid, Sunday first: leading blanks, then 1…n, padded to whole weeks. */
export function monthCells(year: number, month: number): (number | null)[] {
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const lead = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const cells: (number | null)[] = [...Array<null>(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

/**
 * The instants bounding a Jerusalem month, for GET /calendar/events?from&to.
 * The window the server is asked for is Jerusalem's whoever is reading: the
 * rail draws the viewer's own days inside what this returns (UtilityRail.tsx).
 */
export function monthRange(year: number, month: number): { from: string; to: string } {
  const next = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
  return {
    from: zonedToUtc(dayKeyOf(year, month, 1), "00:00")!,
    to: zonedToUtc(dayKeyOf(next.year, next.month, 1), "00:00")!,
  };
}

// ---------------------------------------------------------------------------
// The sync window. §8.1
// ---------------------------------------------------------------------------

/**
 * Names the listing window below. A stored sync token is used only when it was
 * issued for this window (integrations.sync_window, 0046); changing the window
 * means changing this name, so the next sync lists the new window in full once.
 */
export const SYNC_WINDOW = "from-previous-month";

/**
 * The window a sync token is stored against: SYNC_WINDOW and the Jerusalem day
 * it was listed on. The window's end moves with the clock, but a token only
 * ever reports changes — a meeting that was past the end when the token was
 * issued, and every later occurrence of a recurring one, is never listed by it.
 * So the token lasts one day: the first sync of the next lists the window in
 * full again, and its end has moved with the day.
 */
export function syncWindowKey(now: Date = new Date()): string {
  return `${SYNC_WINDOW}@${dayKey(now)}`;
}

/**
 * Where a calendar listing starts: midnight in Jerusalem on the first of the
 * previous month. The month view shows meetings that already happened as well
 * as upcoming ones. Past meetings are shown and never dispatched (0046,
 * start_known_at).
 */
export function syncWindowStart(now: Date = new Date()): string {
  const { year, month } = monthOf(now);
  const prev = month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 };
  return zonedToUtc(dayKeyOf(prev.year, prev.month, 1), "00:00")!;
}

// ---------------------------------------------------------------------------
// Platforms
// ---------------------------------------------------------------------------

/** The platforms the bot joins — the dispatch scan's list (workers/calendar.ts). */
export const JOINABLE_PLATFORMS: readonly MeetingPlatform[] = ["zoom", "meet", "teams"];

export function isJoinable(platform: string | null | undefined): platform is MeetingPlatform {
  return !!platform && (JOINABLE_PLATFORMS as readonly string[]).includes(platform);
}

/** Product names, the same in every interface language — never a code such as "meet". */
const PLATFORM_NAME: Record<MeetingPlatform, string> = { meet: "Google Meet", zoom: "Zoom", teams: "Teams" };

export function platformName(platform: string | null | undefined): string | null {
  return isJoinable(platform) ? PLATFORM_NAME[platform] : null;
}

// ---------------------------------------------------------------------------
// Join intent, and what a sync keeps of the user's own edits. FR-CAP-005
// ---------------------------------------------------------------------------

/** §8.1 join_intent ← auto-join on ∧ a joinable platform ∧ not all-day ∧ not declined. */
export function eventJoinIntent(
  event: { platform: string | null; isAllDay: boolean; selfResponse: string | null },
  joinAll: boolean,
): boolean {
  return joinAll && isJoinable(event.platform) && !event.isAllDay && event.selfResponse !== "declined";
}

/** An event as the provider lists it, normalised. */
export interface ProviderEvent {
  title: string | null;
  startsAt: string;
  endsAt: string | null;
  conferenceUrl: string | null;
  platform: string | null;
  meetingKey: string | null;
  isAllDay: boolean;
  selfResponse: string | null;
}

/** The stored row a sync meets: its effective values, and which of them the user edited. */
export interface StoredEvent {
  title: string | null;
  startsAt: string;
  endsAt: string | null;
  conferenceUrl: string | null;
  platform: string | null;
  meetingKey: string | null;
  titleOverridden: boolean;
  timeOverridden: boolean;
  linkOverridden: boolean;
  hidden: boolean;
}

export interface MergedEvent {
  title: string | null;
  startsAt: string;
  endsAt: string | null;
  conferenceUrl: string | null;
  platform: string | null;
  meetingKey: string | null;
  joinIntent: boolean;
  /** The effective start changed: rescheduling and a fresh start_known_at hang on it. */
  moved: boolean;
}

/**
 * What a sync writes for one event: the provider's values, except where the
 * user edited the meeting in Wiss — its title, its time (start and end
 * together) or its link (with platform and meeting key). Wiss never writes an
 * edit back (FR-INT-002), so the provider's next listing still carries the old
 * value, and it must not win. A hidden meeting stays without a bot.
 */
export function mergeSyncedEvent(stored: StoredEvent | null, provider: ProviderEvent, joinAll: boolean): MergedEvent {
  const keepTitle = !!stored?.titleOverridden;
  const keepTime = !!stored?.timeOverridden;
  const keepLink = !!stored?.linkOverridden;
  const startsAt = keepTime ? stored!.startsAt : provider.startsAt;
  const platform = keepLink ? stored!.platform : provider.platform;
  return {
    title: keepTitle ? stored!.title : provider.title,
    startsAt,
    endsAt: keepTime ? stored!.endsAt : provider.endsAt,
    conferenceUrl: keepLink ? stored!.conferenceUrl : provider.conferenceUrl,
    platform,
    meetingKey: keepLink ? stored!.meetingKey : provider.meetingKey,
    joinIntent:
      !stored?.hidden &&
      eventJoinIntent({ platform, isAllDay: provider.isAllDay, selfResponse: provider.selfResponse }, joinAll),
    moved: !!stored && Date.parse(stored.startsAt) !== Date.parse(startsAt),
  };
}

// ---------------------------------------------------------------------------
// Entering and editing a meeting
// ---------------------------------------------------------------------------

export const EVENT_TITLE_MAX = 200;

/** A meeting added by hand, or one with no end, lasts an hour. */
export function defaultEnd(startsAt: string): string {
  return new Date(Date.parse(startsAt) + HOUR_MS).toISOString();
}

export interface MeetingFormErrors {
  title?: "required" | "too_long";
  time?: "required" | "invalid";
  /** meetingLinks.ts's codes: a supported host with no meeting in it, or another host. */
  link?: "invalid_join_url" | "platform_unsupported";
}

/**
 * The edit dialog's rules: a name, a time, and — if given — a Zoom, Meet or
 * Teams meeting link, classified exactly as the server classifies it.
 */
export function validateMeetingForm(input: { title: string; time: string; link: string }):
  | { ok: true; title: string; time: string; link: string | null; platform: MeetingPlatform | null }
  | { ok: false; errors: MeetingFormErrors } {
  const errors: MeetingFormErrors = {};
  const title = input.title.trim();
  if (!title) errors.title = "required";
  else if (title.length > EVENT_TITLE_MAX) errors.title = "too_long";

  const time = input.time.trim();
  if (!time) errors.time = "required";
  else if (!TIME.test(time)) errors.time = "invalid";

  const raw = input.link.trim();
  let link: string | null = null;
  let platform: MeetingPlatform | null = null;
  if (raw) {
    const parsed = parseMeetingUrl(raw);
    if (parsed.ok) {
      link = parsed.target.meetingUrl;
      platform = parsed.target.platform;
    } else {
      errors.link = parsed.code;
    }
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, title, time, link, platform };
}

export interface EventEdit {
  title?: string;
  startsAt?: string;
  /** null removes the link. */
  conferenceUrl?: string | null;
}

export interface EditedEvent {
  title: string | null;
  startsAt: string;
  endsAt: string;
  conferenceUrl: string | null;
  changed: { title: boolean; time: boolean; link: boolean };
}

/**
 * An edit applied to a stored meeting. Only a value that actually differs
 * counts as changed: saving the dialog untouched must not pin a synced
 * meeting's title against the provider's next rename. A new start keeps the
 * meeting's length (an hour when it has none).
 */
export function planEventEdit(
  current: { title: string | null; startsAt: string; endsAt: string | null; conferenceUrl: string | null },
  edit: EventEdit,
): EditedEvent {
  const titleChanged = edit.title !== undefined && edit.title !== (current.title ?? "");
  const timeChanged = edit.startsAt !== undefined && Date.parse(edit.startsAt) !== Date.parse(current.startsAt);
  const linkChanged = edit.conferenceUrl !== undefined && (edit.conferenceUrl ?? null) !== (current.conferenceUrl ?? null);

  const startsAt = timeChanged ? new Date(Date.parse(edit.startsAt!)).toISOString() : current.startsAt;
  const length = current.endsAt ? Date.parse(current.endsAt) - Date.parse(current.startsAt) : 0;
  const endsAt = timeChanged
    ? new Date(Date.parse(startsAt) + (length > 0 ? length : HOUR_MS)).toISOString()
    : (current.endsAt ?? defaultEnd(current.startsAt));

  return {
    title: titleChanged ? edit.title! : current.title,
    startsAt,
    endsAt,
    conferenceUrl: linkChanged ? (edit.conferenceUrl ?? null) : current.conferenceUrl,
    changed: { title: titleChanged, time: timeChanged, link: linkChanged },
  };
}
