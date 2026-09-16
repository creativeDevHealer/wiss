import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupRecent,
  interleaveRecent,
  matchesArchiveFilters,
  meetingEnded,
  mergeRecent,
  pastCalendarMeetings,
  pastMeetingsRange,
  recentGroup,
  type CalendarEventRow,
} from "../../src/components/meetings/recentMeetings";

const event = (over: Partial<CalendarEventRow>): CalendarEventRow => ({
  id: "e1",
  title: "Label | Dev Weekly Meeting",
  starts_at: "2026-09-14T19:58:00Z",
  is_all_day: false,
  dispatched_session_id: null,
  ...over,
});

test("past meetings are read from the first of the previous Jerusalem month, up to now", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  // 1 August, midnight in Jerusalem (UTC+3 in summer).
  assert.deepEqual(pastMeetingsRange(now), { from: "2026-07-31T21:00:00.000Z", to: "2026-09-15T09:00:00.000Z" });
  // January reaches back into last year's December (UTC+2 in winter).
  assert.equal(pastMeetingsRange(new Date("2026-01-10T12:00:00Z")).from, "2025-11-30T22:00:00.000Z");
});

test("the window never exceeds the endpoint's 62 days", () => {
  // The last minute of each month that follows a 31-day month.
  for (const iso of ["2026-08-31T20:59:00Z", "2027-01-31T21:59:00Z", "2026-10-31T21:59:00Z", "2026-03-31T20:59:00Z"]) {
    const { from, to } = pastMeetingsRange(new Date(iso));
    assert.ok(Date.parse(to) - Date.parse(from) <= 62 * 86_400_000, iso);
  }
});

test("only meetings that already started, with a time and no bot, are kept", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  const kept = pastCalendarMeetings(
    [
      event({ id: "past" }),
      event({ id: "later", starts_at: "2026-09-15T10:00:00Z" }),
      event({ id: "now", starts_at: "2026-09-15T09:00:00Z" }),
      event({ id: "all-day", is_all_day: true }),
      event({ id: "joined", dispatched_session_id: "s1" }),
      event({ id: "untitled", title: null }),
    ],
    now,
  );
  assert.deepEqual(kept, [
    { id: "past", title: "Label | Dev Weekly Meeting", startsAt: "2026-09-14T19:58:00Z" },
    { id: "untitled", title: "", startsAt: "2026-09-14T19:58:00Z" },
  ]);
});

test("sessions and calendar meetings merge newest first, cut to the row limit", () => {
  const sessions = [
    { id: "s-old", startedAt: "2026-09-01T08:00:00Z" },
    { id: "s-new", startedAt: "2026-09-14T08:00:00Z" },
  ];
  const meetings = [
    { id: "c-mid", title: "Standup", startsAt: "2026-09-10T08:00:00Z" },
    { id: "c-newest", title: "Weekly", startsAt: "2026-09-14T19:58:00Z" },
  ];
  const rows = mergeRecent(sessions, meetings, 3);
  assert.deepEqual(
    rows.map((r) => r.key),
    ["event:c-newest", "session:s-new", "event:c-mid"],
  );
  assert.equal(rows[0].kind, "calendar");
  // With no calendar meetings the list is the sessions alone.
  assert.deepEqual(
    mergeRecent(sessions, [], 4).map((r) => r.key),
    ["session:s-new", "session:s-old"],
  );
  assert.deepEqual(mergeRecent([], [], 4), []);
});

test("headings follow Jerusalem days: today, yesterday, this week from Sunday, this month, earlier", () => {
  // Tuesday 15 September 2026, noon in Jerusalem; the week began on Sunday the 13th.
  const now = new Date("2026-09-15T09:00:00Z");
  assert.equal(recentGroup("2026-09-15T05:00:00Z", now), "today");
  // 00:30 on the 15th in Jerusalem is still the 14th in UTC — and it is today.
  assert.equal(recentGroup("2026-09-14T21:30:00Z", now), "today");
  // 22:58 on the 14th in Jerusalem.
  assert.equal(recentGroup("2026-09-14T19:58:00Z", now), "yesterday");
  assert.equal(recentGroup("2026-09-13T08:00:00Z", now), "week");
  assert.equal(recentGroup("2026-09-07T20:00:00Z", now), "month");
  assert.equal(recentGroup("2026-08-31T20:00:00Z", now), "earlier");
  // On a Sunday the week has only begun: Friday is this month, not this week.
  const sunday = new Date("2026-09-13T09:00:00Z");
  assert.equal(recentGroup("2026-09-12T09:00:00Z", sunday), "yesterday");
  assert.equal(recentGroup("2026-09-11T09:00:00Z", sunday), "month");
});

test("a heading appears only when it has meetings, in the list's own order", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  const items = [
    { key: "a", at: "2026-09-14T19:58:00Z" },
    { key: "b", at: "2026-09-07T20:00:00Z" },
    { key: "c", at: "2026-09-02T08:00:00Z" },
    { key: "d", at: "2026-08-31T20:00:00Z" },
  ];
  assert.deepEqual(
    groupRecent(items, now).map((g) => [g.group, g.items.map((i) => i.key)]),
    [
      ["yesterday", ["a"]],
      ["month", ["b", "c"]],
      ["earlier", ["d"]],
    ],
  );
  assert.deepEqual(groupRecent([], now), []);
});

test("the platform the listing carries is kept, for My Meetings' platform filter", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  assert.deepEqual(pastCalendarMeetings([event({ platform: "zoom" }), event({ id: "e2", platform: null })], now), [
    { id: "e1", title: "Label | Dev Weekly Meeting", startsAt: "2026-09-14T19:58:00Z", platform: "zoom" },
    { id: "e2", title: "Label | Dev Weekly Meeting", startsAt: "2026-09-14T19:58:00Z", platform: null },
  ]);
});

test("My Meetings' filters read a calendar meeting as a failed bot meeting that never recorded", () => {
  const meeting = { id: "c1", title: "Label | Dev Weekly Meeting", startsAt: "2026-09-14T19:58:00Z", platform: "zoom" };
  const shows = (params: Record<string, string>) => matchesArchiveFilters(meeting, { limit: "100", ...params });
  assert.equal(shows({}), true);
  // The title, on the §9.4 search key: any case, punctuation ignored, from two letters.
  assert.equal(shows({ q: "dev WEEKLY" }), true);
  assert.equal(shows({ q: "label dev" }), true);
  assert.equal(shows({ q: "standup" }), false);
  assert.equal(shows({ q: "x" }), true);
  // A final letter, in the title or the query, never stops a match.
  const hebrew = { id: "c2", title: "סנכרון עם דן", startsAt: meeting.startsAt };
  assert.equal(matchesArchiveFilters(hebrew, { q: "עמ דנ" }), true);
  assert.equal(matchesArchiveFilters(hebrew, { q: "סנכרון עם דן" }), true);
  // Status: "failed", alone or among others.
  assert.equal(shows({ status_group: "failed" }), true);
  assert.equal(shows({ status_group: "ready" }), false);
  assert.equal(shows({ status: "ready,failed" }), true);
  assert.equal(shows({ status: "ready" }), false);
  // Source: the bot's.
  assert.equal(shows({ source: "bot" }), true);
  assert.equal(shows({ source: "browser" }), false);
  assert.equal(shows({ source: "upload" }), false);
  // Platform: the calendar's, and none when it is not known.
  assert.equal(shows({ platform: "zoom" }), true);
  assert.equal(shows({ platform: "meet" }), false);
  assert.equal(matchesArchiveFilters(hebrew, { platform: "zoom" }), false);
  // Date range: when it started.
  assert.equal(shows({ from: "2026-09-14T00:00:00Z", to: "2026-09-14T23:59:59Z" }), true);
  assert.equal(shows({ from: "2026-09-15T00:00:00Z" }), false);
  assert.equal(shows({ to: "2026-09-14T12:00:00Z" }), false);
  // No recording, so no duration: short, never mid or long.
  assert.equal(shows({ max_duration: "900" }), true);
  assert.equal(shows({ min_duration: "900", max_duration: "3600" }), false);
  // Folders (and "unfiled"), favourites, tags and participants hold sessions only.
  const sessionOnly: Record<string, string>[] = [
    { folder_id: "f1" },
    { folder_id: "none" },
    { favorite: "1" },
    { tag: "sales" },
    { participant: "dana" },
  ];
  for (const params of sessionOnly) {
    assert.equal(shows(params), false, JSON.stringify(params));
  }
});

test("calendar meetings join the sessions by date, and rows already shown never move", () => {
  const firstPage = [
    { id: "s3", startedAt: "2026-09-14T08:00:00Z" },
    { id: "s2", startedAt: "2026-09-10T08:00:00Z" },
  ];
  const secondPage = [{ id: "s1", startedAt: "2026-09-01T08:00:00Z" }];
  const meetings = [
    { id: "c-old", title: "", startsAt: "2026-08-20T08:00:00Z" },
    { id: "c-new", title: "", startsAt: "2026-09-15T06:00:00Z" },
    { id: "c-sep5", title: "", startsAt: "2026-09-05T08:00:00Z" },
    { id: "c-sep12", title: "", startsAt: "2026-09-12T08:00:00Z" },
  ];
  const keys = (items: { key: string }[]) => items.map((i) => i.key);
  // With more to load, a meeting older than every loaded session waits: the
  // next page may begin with a session newer than it.
  const first = interleaveRecent(firstPage, meetings, false);
  assert.deepEqual(keys(first), ["event:c-new", "session:s3", "event:c-sep12", "session:s2"]);
  // Once the last page is in, the rest follow — below what was already shown.
  const all = interleaveRecent([...firstPage, ...secondPage], meetings, true);
  assert.deepEqual(keys(all), [
    "event:c-new",
    "session:s3",
    "event:c-sep12",
    "session:s2",
    "event:c-sep5",
    "session:s1",
    "event:c-old",
  ]);
  assert.deepEqual(keys(all).slice(0, first.length), keys(first));
  // With no sessions, the calendar alone, newest first; a meeting listed twice shows once.
  assert.deepEqual(keys(interleaveRecent([], [...meetings, meetings[0]], true)), [
    "event:c-new",
    "event:c-sep12",
    "event:c-sep5",
    "event:c-old",
  ]);
  // At the same minute as a session, a meeting goes after it.
  assert.deepEqual(keys(interleaveRecent([{ id: "s", startedAt: "2026-09-12T08:00:00Z" }], [meetings[3]], true)), [
    "session:s",
    "event:c-sep12",
  ]);
});

test("a past calendar meeting opens as a meeting page only once it is over", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  const [kept] = pastCalendarMeetings([event({ starts_at: "2026-09-15T08:00:00Z", ends_at: "2026-09-15T08:45:00Z" })], now);
  assert.equal(kept.endsAt, "2026-09-15T08:45:00Z");
  assert.equal(meetingEnded(kept, now), true);

  const base = { id: "e", title: "", startsAt: "2026-09-15T08:00:00Z" };
  // Still running: the bot may yet join it.
  assert.equal(meetingEnded({ ...base, endsAt: "2026-09-15T09:30:00Z" }, now), false);
  // No end from the calendar: over once it has started, as the server reads it.
  assert.equal(meetingEnded({ ...base, endsAt: null }, now), true);
  assert.equal(meetingEnded(base, now), true);
  assert.equal(meetingEnded({ ...base, startsAt: "2026-09-15T10:00:00Z" }, now), false);
});

test("the headings follow the viewer's own days, Jerusalem by default", () => {
  // Tuesday 15 September 2026, noon in Jerusalem — 10:00 in London, 05:00 in New York.
  const now = new Date("2026-09-15T09:00:00Z");
  // The Jerusalem-vs-UTC boundary: 00:30 on the 15th in Jerusalem is the 14th
  // in UTC, and the 14th at 22:30 in London — today there, yesterday here.
  const midnight = "2026-09-14T21:30:00Z";
  assert.equal(recentGroup(midnight, now), "today");
  assert.equal(recentGroup(midnight, now, "Asia/Jerusalem"), "today");
  assert.equal(recentGroup(midnight, now, "Europe/London"), "yesterday");
  assert.equal(recentGroup(midnight, now, "America/New_York"), "yesterday");
  // And the other way. Read just after midnight in Jerusalem, 21:00 on the
  // 15th is yesterday there and still today in London.
  const afterMidnight = new Date("2026-09-15T21:30:00Z");
  assert.equal(recentGroup("2026-09-15T18:00:00Z", afterMidnight), "yesterday");
  assert.equal(recentGroup("2026-09-15T18:00:00Z", afterMidnight, "Europe/London"), "today");
  // A week's edge moves with the days as well: Sunday the 13th at 00:30
  // Jerusalem is Saturday the 12th in New York — last week, not this one.
  assert.equal(recentGroup("2026-09-12T21:30:00Z", now), "week");
  assert.equal(recentGroup("2026-09-12T21:30:00Z", now, "America/New_York"), "month");
  // And a month's: 1 September at 00:30 Jerusalem is 31 August in London.
  const october = new Date("2026-10-20T09:00:00Z");
  assert.equal(recentGroup("2026-09-30T21:30:00Z", october), "month");
  assert.equal(recentGroup("2026-09-30T21:30:00Z", october, "Europe/London"), "earlier");
});

test("a zone can split one list of meetings under different headings", () => {
  const now = new Date("2026-09-15T09:00:00Z");
  const items = [
    { key: "midnight", at: "2026-09-14T21:30:00Z" },
    { key: "evening", at: "2026-09-14T19:58:00Z" },
  ];
  // In Jerusalem the first is already the 15th; in London both are the 14th.
  assert.deepEqual(
    groupRecent(items, now).map((g) => [g.group, g.items.map((i) => i.key)]),
    [
      ["today", ["midnight"]],
      ["yesterday", ["evening"]],
    ],
  );
  assert.deepEqual(
    groupRecent(items, now, "Europe/London").map((g) => [g.group, g.items.map((i) => i.key)]),
    [["yesterday", ["midnight", "evening"]]],
  );
  // The window a listing is read from is the server's own, whoever is reading.
  assert.equal(pastMeetingsRange(now).from, "2026-07-31T21:00:00.000Z");
});
