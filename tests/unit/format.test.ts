import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatDate,
  formatDateTime,
  formatDayHeading,
  formatDuration,
  formatLongDate,
  formatLongDateTime,
  formatTime,
} from "../../src/lib/format";

/**
 * The date and time wording, as the app we are cloning writes it: a row reads
 * "אתמול 22:58", an older one "7 בספט׳ 2026", and the meeting page's header
 * "14 בספטמבר 2026" — the long month. English mirrors it.
 *
 * Every case is given its own `now` and its own zone, so the run is the same on
 * any machine. Asia/Jerusalem is the default — what the server renders — and
 * Europe/London and America/New_York stand for the viewer's own clock.
 */

const JLM = "Asia/Jerusalem";
const LDN = "Europe/London";
const NYC = "America/New_York";

// Tuesday 15 September 2026, noon in Jerusalem (10:00 in London, 05:00 in New York).
const now = new Date("2026-09-15T09:00:00Z");

test("today and yesterday are named, with the clock, 24-hour", () => {
  // 22:58 on the 14th in Jerusalem — the reference app's own row.
  assert.equal(formatDateTime("2026-09-14T19:58:00Z", "he", JLM, now), "אתמול 22:58");
  assert.equal(formatDateTime("2026-09-14T19:58:00Z", "en", JLM, now), "Yesterday 22:58");
  assert.equal(formatDateTime("2026-09-15T05:00:00Z", "he", JLM, now), "היום 08:00");
  assert.equal(formatDateTime("2026-09-15T05:00:00Z", "en", JLM, now), "Today 08:00");
  // 00:30 in Jerusalem is the previous day in UTC, and it is still today.
  assert.equal(formatDateTime("2026-09-14T21:30:00Z", "he", JLM, now), "היום 00:30");
  assert.equal(formatDateTime("2026-09-14T21:30:00Z", "en", JLM, now), "Today 00:30");
});

test("any other day is its date: day, short month, year — no time", () => {
  // This year, as the reference app's older row reads it.
  assert.equal(formatDateTime("2026-09-07T17:00:00Z", "he", JLM, now), "7 בספט׳ 2026");
  assert.equal(formatDateTime("2026-09-07T17:00:00Z", "en", JLM, now), "7 Sep 2026");
  // Another year, the same shape.
  assert.equal(formatDateTime("2025-12-31T22:30:00Z", "he", JLM, now), "1 בינו׳ 2026");
  assert.equal(formatDateTime("2025-11-07T17:00:00Z", "en", JLM, now), "7 Nov 2025");
  // Tomorrow is a date as well: only today and yesterday have names.
  assert.equal(formatDateTime("2026-09-16T06:00:00Z", "en", JLM, now), "16 Sep 2026");
  // The same shape on its own, which is what a due date or a search range shows.
  assert.equal(formatDate("2026-09-07T17:00:00Z", "he", JLM), "7 בספט׳ 2026");
  assert.equal(formatDate("2026-09-07T17:00:00Z", "en", JLM), "7 Sep 2026");
  // English is "Sep", never CLDR's "Sept".
  assert.equal(formatDate("2026-09-30T12:00:00Z", "en"), "30 Sep 2026");
});

test("a row's date is read on the viewer's own clock", () => {
  // 00:30 on the 15th in Jerusalem is 22:30 on the 14th in London: yesterday,
  // and the day panel and the recency heading agree with it (recent-meetings).
  const midnight = "2026-09-14T21:30:00Z";
  assert.equal(formatDateTime(midnight, "he", LDN, now), "אתמול 22:30");
  assert.equal(formatDateTime(midnight, "en", LDN, now), "Yesterday 22:30");
  assert.equal(formatDateTime(midnight, "en", NYC, now), "Yesterday 17:30");
  // And the other way: 21:00 on the 15th in Jerusalem, read just after
  // midnight there, is still today in London.
  const lateEvening = "2026-09-15T18:00:00Z";
  const afterMidnight = new Date("2026-09-15T21:30:00Z");
  assert.equal(formatDateTime(lateEvening, "he", JLM, afterMidnight), "אתמול 21:00");
  assert.equal(formatDateTime(lateEvening, "he", LDN, afterMidnight), "היום 19:00");
  // A date past the two named days moves zones too: 00:30 in Jerusalem on the
  // 7th is the 6th in New York.
  assert.equal(formatDateTime("2026-09-06T21:30:00Z", "en", JLM, now), "7 Sep 2026");
  assert.equal(formatDateTime("2026-09-06T21:30:00Z", "en", NYC, now), "6 Sep 2026");
});

test("the meeting page's header is the long month, and the dashboard's heading has the weekday", () => {
  assert.equal(formatLongDate("2026-09-14T19:58:00Z", "he"), "14 בספטמבר 2026");
  assert.equal(formatLongDate("2026-09-14T19:58:00Z", "en"), "14 September 2026");
  // Jerusalem's 14th at 00:30 is the 13th in New York.
  assert.equal(formatLongDate("2026-09-13T21:30:00Z", "en", NYC), "13 September 2026");
  // The dashboard's own heading, as the reference screens show it.
  assert.equal(formatDayHeading(new Date("2026-09-01T09:00:00Z"), "he"), "יום שלישי, 1 בספטמבר");
  assert.equal(formatDayHeading(new Date("2026-09-01T09:00:00Z"), "en"), "Tuesday 1 September");
  // A day key, named from its own noon in UTC, reads the same in every zone.
  const key = new Date(Date.UTC(2026, 8, 7, 12));
  assert.equal(formatDayHeading(key, "he", "UTC"), "יום שני, 7 בספטמבר");
  assert.equal(formatDayHeading(key, "en", "UTC"), "Monday 7 September");
});

test("a date that must stand on its own keeps its full date and its clock", () => {
  // A printed document, or a dispatch still to come: never "today".
  assert.equal(formatLongDateTime("2026-09-15T05:00:00Z", "he"), "15 בספטמבר 2026 בשעה 08:00");
  assert.equal(formatLongDateTime("2026-09-15T05:00:00Z", "en"), "15 September 2026 at 08:00");
  assert.equal(formatLongDateTime("2026-09-15T05:00:00Z", "en", LDN), "15 September 2026 at 06:00");
});

test("times are 24-hour in both languages, and midnight is 00:xx", () => {
  assert.equal(formatTime("2026-09-14T21:30:00Z", "he"), "00:30");
  assert.equal(formatTime("2026-09-14T21:30:00Z", "en"), "00:30");
  assert.equal(formatTime("2026-09-15T19:58:00Z", "en"), "22:58");
  assert.equal(formatTime("2026-09-15T19:58:00Z", "en", LDN), "20:58");
  // Winter is UTC+2 in Jerusalem, and London is UTC itself.
  assert.equal(formatTime("2026-12-01T22:05:00Z", "he"), "00:05");
  assert.equal(formatTime("2026-12-01T22:05:00Z", "he", LDN), "22:05");
});

test("an unknown zone name falls back to Jerusalem rather than throwing", () => {
  assert.equal(formatDateTime("2026-09-14T19:58:00Z", "he", "Mars/Olympus", now), "אתמול 22:58");
  assert.equal(formatDate("2026-09-07T17:00:00Z", "en", "Mars/Olympus"), "7 Sep 2026");
});

test("durations are unchanged by any of this", () => {
  assert.equal(formatDuration(3_720, "he"), "1:02 שעות");
  assert.equal(formatDuration(600, "en"), "10 min");
});
