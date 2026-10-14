import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayKey,
  dayKeyOf,
  defaultEnd,
  eventJoinIntent,
  mergeSyncedEvent,
  monthCells,
  monthOf,
  monthRange,
  planEventEdit,
  platformName,
  syncWindowKey,
  syncWindowStart,
  timeOfDay,
  validateMeetingForm,
  zonedToUtc,
  type ProviderEvent,
  type StoredEvent,
} from "../../src/lib/calendar";

test("a moment belongs to its Jerusalem day, whatever UTC says", () => {
  // 21:30 UTC on 6 September is 00:30 on the 7th in Jerusalem (UTC+3 in summer).
  assert.equal(dayKey("2026-09-06T21:30:00Z"), "2026-09-07");
  assert.equal(dayKey("2026-09-07T20:00:00Z"), "2026-09-07");
  assert.equal(timeOfDay("2026-09-07T20:00:00Z"), "23:00");
  // Winter is UTC+2.
  assert.equal(timeOfDay("2026-12-01T07:30:00Z"), "09:30");
  assert.equal(timeOfDay("2026-12-01T22:05:00Z"), "00:05");
});

test("a Jerusalem day and time become the right instant on both sides of DST", () => {
  assert.equal(zonedToUtc("2026-09-07", "23:00"), "2026-09-07T20:00:00.000Z");
  assert.equal(zonedToUtc("2026-12-01", "09:30"), "2026-12-01T07:30:00.000Z");
  for (const [day, time] of [
    ["2026-03-26", "08:15"],
    ["2026-10-26", "00:00"],
    ["2026-07-01", "23:59"],
  ]) {
    const iso = zonedToUtc(day, time)!;
    assert.equal(dayKey(iso), day);
    assert.equal(timeOfDay(iso), time);
  }
});

test("malformed days and times are refused, not guessed", () => {
  assert.equal(zonedToUtc("2026-02-30", "10:00"), null);
  assert.equal(zonedToUtc("2026-9-7", "10:00"), null);
  assert.equal(zonedToUtc("2026-09-07", "24:00"), null);
  assert.equal(zonedToUtc("2026-09-07", "9:00"), null);
});

test("a month grid starts on Sunday and fills whole weeks", () => {
  // 1 September 2026 is a Tuesday.
  const cells = monthCells(2026, 8);
  assert.deepEqual(cells.slice(0, 3), [null, null, 1]);
  assert.equal(cells.length % 7, 0);
  assert.equal(cells.filter((c) => c !== null).length, 30);
  assert.equal(dayKeyOf(2026, 8, 7), "2026-09-07");
});

test("a month's range is Jerusalem midnight to Jerusalem midnight", () => {
  assert.deepEqual(monthRange(2026, 8), { from: "2026-08-31T21:00:00.000Z", to: "2026-09-30T21:00:00.000Z" });
  assert.deepEqual(monthRange(2026, 11), { from: "2026-11-30T22:00:00.000Z", to: "2026-12-31T22:00:00.000Z" });
});

test("the sync window opens at the start of the previous month", () => {
  assert.equal(syncWindowStart(new Date("2026-09-14T10:00:00Z")), "2026-07-31T21:00:00.000Z");
  // January reaches back into last year's December (winter time, UTC+2).
  assert.equal(syncWindowStart(new Date("2026-01-10T10:00:00Z")), "2025-11-30T22:00:00.000Z");
});

test("a sync token lasts one Jerusalem day, so the window's end moves with the clock", () => {
  // The same Jerusalem day, either side of UTC midnight: the token is kept.
  assert.equal(syncWindowKey(new Date("2026-09-14T05:00:00Z")), syncWindowKey(new Date("2026-09-14T20:00:00Z")));
  // 21:30 UTC is already the next day in Jerusalem: the window is listed in full again.
  assert.notEqual(syncWindowKey(new Date("2026-09-14T20:00:00Z")), syncWindowKey(new Date("2026-09-14T21:30:00Z")));
});

test("platforms are named, never shown as codes", () => {
  assert.equal(platformName("meet"), "Google Meet");
  assert.equal(platformName("zoom"), "Zoom");
  assert.equal(platformName("teams"), "Teams");
  assert.equal(platformName("other"), null);
  assert.equal(platformName("google_meet"), null);
  assert.equal(platformName(null), null);
});

test("the edit dialog needs a name and a time, and only a meeting link", () => {
  const ok = validateMeetingForm({ title: " Weekly ", time: "23:00", link: "https://meet.google.com/abc-defg-hij" });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.title, "Weekly");
    assert.equal(ok.platform, "meet");
  }
  const noLink = validateMeetingForm({ title: "Weekly", time: "09:00", link: "  " });
  assert.equal(noLink.ok && noLink.link, null);

  const bad = validateMeetingForm({ title: "  ", time: "", link: "https://example.com/meet" });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.deepEqual(bad.errors, { title: "required", time: "required", link: "platform_unsupported" });

  const landing = validateMeetingForm({ title: "x", time: "25:00", link: "https://meet.google.com/" });
  if (!landing.ok) assert.deepEqual(landing.errors, { time: "invalid", link: "invalid_join_url" });
  else assert.fail("a Meet landing page is not a meeting");

  const long = validateMeetingForm({ title: "x".repeat(201), time: "10:00", link: "" });
  if (!long.ok) assert.equal(long.errors.title, "too_long");
  else assert.fail("a 201-character name is too long");
});

const provider: ProviderEvent = {
  title: "Dev Weekly",
  startsAt: "2026-09-07T20:00:00.000Z",
  endsAt: "2026-09-07T21:00:00.000Z",
  conferenceUrl: "https://meet.google.com/abc-defg-hij",
  platform: "meet",
  meetingKey: "meet:abc-defg-hij",
  isAllDay: false,
  selfResponse: "accepted",
};

const stored: StoredEvent = {
  title: "Dev Weekly",
  startsAt: "2026-09-07T20:00:00.000Z",
  endsAt: "2026-09-07T21:00:00.000Z",
  conferenceUrl: "https://meet.google.com/abc-defg-hij",
  platform: "meet",
  meetingKey: "meet:abc-defg-hij",
  titleOverridden: false,
  timeOverridden: false,
  linkOverridden: false,
  hidden: false,
};

test("a first sync takes the provider's event as it is", () => {
  const merged = mergeSyncedEvent(null, provider, true);
  assert.equal(merged.title, "Dev Weekly");
  assert.equal(merged.joinIntent, true);
  assert.equal(merged.moved, false);
  assert.equal(mergeSyncedEvent(null, provider, false).joinIntent, false);
});

test("the provider's changes win where the user edited nothing", () => {
  const moved = { ...provider, title: "Renamed", startsAt: "2026-09-08T20:00:00.000Z", endsAt: "2026-09-08T21:00:00.000Z" };
  const merged = mergeSyncedEvent(stored, moved, true);
  assert.equal(merged.title, "Renamed");
  assert.equal(merged.startsAt, "2026-09-08T20:00:00.000Z");
  assert.equal(merged.moved, true);
});

test("an edit made in Wiss survives the next sync", () => {
  const edited: StoredEvent = {
    ...stored,
    title: "My name for it",
    startsAt: "2026-09-07T18:00:00.000Z",
    endsAt: "2026-09-07T19:00:00.000Z",
    conferenceUrl: null,
    platform: null,
    meetingKey: null,
    titleOverridden: true,
    timeOverridden: true,
    linkOverridden: true,
  };
  const later = { ...provider, title: "Provider rename", startsAt: "2026-09-09T20:00:00.000Z" };
  const merged = mergeSyncedEvent(edited, later, true);
  assert.equal(merged.title, "My name for it");
  assert.equal(merged.startsAt, "2026-09-07T18:00:00.000Z");
  assert.equal(merged.endsAt, "2026-09-07T19:00:00.000Z");
  assert.equal(merged.conferenceUrl, null);
  assert.equal(merged.moved, false, "the provider moving it does not move the edited time");
  // The link was removed in Wiss, so the provider's link does not bring the bot back.
  assert.equal(merged.joinIntent, false);
});

test("an edited link decides the bot, not the provider's", () => {
  const relinked: StoredEvent = {
    ...stored,
    conferenceUrl: "https://zoom.us/j/1234567890",
    platform: "zoom",
    meetingKey: "zoom:1234567890",
    linkOverridden: true,
  };
  const noLinkUpstream = { ...provider, conferenceUrl: null, platform: null, meetingKey: null };
  const merged = mergeSyncedEvent(relinked, noLinkUpstream, true);
  assert.equal(merged.platform, "zoom");
  assert.equal(merged.joinIntent, true);
});

test("a hidden, declined or all-day meeting gets no bot", () => {
  assert.equal(mergeSyncedEvent({ ...stored, hidden: true }, provider, true).joinIntent, false);
  assert.equal(eventJoinIntent({ platform: "meet", isAllDay: false, selfResponse: "declined" }, true), false);
  assert.equal(eventJoinIntent({ platform: "meet", isAllDay: true, selfResponse: "accepted" }, true), false);
  assert.equal(eventJoinIntent({ platform: "other", isAllDay: false, selfResponse: "accepted" }, true), false);
});

test("an edit counts only what changed, and a new start keeps the length", () => {
  const current = {
    title: "Dev Weekly",
    startsAt: "2026-09-07T20:00:00.000Z",
    endsAt: "2026-09-07T20:30:00.000Z",
    conferenceUrl: "https://meet.google.com/abc-defg-hij",
  };
  const same = planEventEdit(current, { title: "Dev Weekly", startsAt: "2026-09-07T20:00:00Z" });
  assert.deepEqual(same.changed, { title: false, time: false, link: false });

  const moved = planEventEdit(current, { startsAt: "2026-09-08T06:00:00.000Z" });
  assert.deepEqual(moved.changed, { title: false, time: true, link: false });
  assert.equal(moved.endsAt, "2026-09-08T06:30:00.000Z");

  const cleared = planEventEdit(current, { conferenceUrl: null });
  assert.equal(cleared.changed.link, true);
  assert.equal(cleared.conferenceUrl, null);

  const endless = planEventEdit({ ...current, endsAt: null }, { startsAt: "2026-09-08T06:00:00.000Z" });
  assert.equal(endless.endsAt, "2026-09-08T07:00:00.000Z");
  assert.equal(defaultEnd("2026-09-07T20:00:00.000Z"), "2026-09-07T21:00:00.000Z");
});

test("a day and a time can be read and written in a viewer's own zone", () => {
  // 00:30 on the 15th in Jerusalem is 22:30 on the 14th in London. The rail
  // draws that meeting on the 14th for a London viewer, so the day panel's
  // editor must read and write that same pair — otherwise saving the dialog
  // untouched would move the meeting a day.
  const at = "2026-09-14T21:30:00Z";
  assert.equal(dayKey(at), "2026-09-15");
  assert.equal(dayKey(at, "Europe/London"), "2026-09-14");
  assert.equal(timeOfDay(at, "Europe/London"), "22:30");
  assert.equal(zonedToUtc("2026-09-14", "22:30", "Europe/London"), "2026-09-14T21:30:00.000Z");
  for (const tz of ["Asia/Jerusalem", "Europe/London", "America/New_York", "Pacific/Auckland"]) {
    const day = dayKey(at, tz);
    const time = timeOfDay(at, tz);
    assert.equal(zonedToUtc(day, time, tz), "2026-09-14T21:30:00.000Z", tz);
  }
  // An unknown zone name reads as Jerusalem rather than throwing.
  assert.equal(dayKey(at, "Mars/Olympus"), "2026-09-15");
  // The month a moment falls in moves with the zone; the window the server is
  // asked for does not (monthRange, above).
  assert.deepEqual(monthOf("2026-09-30T21:30:00Z"), { year: 2026, month: 9 });
  assert.deepEqual(monthOf("2026-09-30T21:30:00Z", "Europe/London"), { year: 2026, month: 8 });
});
