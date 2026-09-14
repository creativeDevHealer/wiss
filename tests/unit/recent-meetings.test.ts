import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupRecent,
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
