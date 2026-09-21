/**
 * "Is there a meeting today?" is answered from the calendar, not searched for
 * in transcripts: which questions are about the schedule, which days they
 * cover, and what the answer says — in both languages, from the rows alone.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/schedule-ask";
import { test } from "node:test";
import assert from "node:assert/strict";
import { composeSchedule, scheduleScope, type ScheduleEvent } from "../../src/lib/server/scheduleAsk";

// A Sunday in Jerusalem (UTC+3): 2026-09-20 08:00 local.
const NOW = new Date("2026-09-20T05:00:00Z");

test("a question about today is a schedule question for today's Jerusalem day", async () => {
  assert.deepEqual(await scheduleScope("Is there a meeting today?", "en", NOW), { from: "2026-09-20", to: "2026-09-20" });
  assert.deepEqual(await scheduleScope("יש לי פגישה היום?", "he", NOW), { from: "2026-09-20", to: "2026-09-20" });
});

test("a question about what was said goes to the meetings", async () => {
  assert.equal(await scheduleScope("What did we decide about pricing?", "en", NOW), null);
  assert.equal(await scheduleScope("מה סיכמנו על המחיר?", "he", NOW), null);
});

// The evening of that day, in Jerusalem — which is late afternoon in UTC.
test("the Jerusalem day is used even after UTC has moved on", async () => {
  const lateEvening = new Date("2026-09-20T21:30:00Z"); // 00:30 on the 21st in Jerusalem
  assert.deepEqual(await scheduleScope("Is there a meeting today?", "en", lateEvening), { from: "2026-09-21", to: "2026-09-21" });
});

const event = (over: Partial<ScheduleEvent>): ScheduleEvent => ({
  title: "Weekly sync",
  starts_at: new Date("2026-09-20T07:30:00Z"), // 10:30 Jerusalem
  ends_at: new Date("2026-09-20T08:30:00Z"),
  is_all_day: false,
  platform: "meet",
  join_intent: true,
  join_cancelled_at: null,
  dispatched_session_id: null,
  ...over,
});

test("one meeting today, in English and in Hebrew, with what the notetaker will do", () => {
  const events = [event({})];
  assert.equal(
    composeSchedule({ events, anyEvents: true, language: "en", from: "2026-09-20", to: "2026-09-20", today: "2026-09-20" }),
    "You have one meeting on your calendar today:\n• 10:30–11:30 · Weekly sync — Google Meet, the notetaker will join",
  );
  assert.equal(
    composeSchedule({ events, anyEvents: true, language: "he", from: "2026-09-20", to: "2026-09-20", today: "2026-09-20" }),
    "יש פגישה אחת ביומן שלכם היום:\n• 10:30–11:30 · Weekly sync — Google Meet, הבוט יצטרף",
  );
});

test("a meeting with no video link, one the bot was switched off for, and an all-day one", () => {
  const text = composeSchedule({
    events: [
      event({ title: "Dentist", platform: null }),
      event({ title: "1:1", starts_at: new Date("2026-09-20T11:00:00Z"), ends_at: null, join_intent: false, platform: "zoom" }),
      event({ title: "Offsite", is_all_day: true }),
    ],
    anyEvents: true,
    language: "en",
    from: "2026-09-20",
    to: "2026-09-20",
    today: "2026-09-20",
  });
  assert.equal(
    text,
    [
      "You have 3 meetings on your calendar today:",
      "• 10:30–11:30 · Dentist — no video-call link",
      "• 14:00 · 1:1 — Zoom, no notetaker",
      "• all day · Offsite — Google Meet, the notetaker will join",
    ].join("\n"),
  );
});

test("tomorrow, a named day, and a range each say when they mean", () => {
  const none = (from: string, to: string) =>
    composeSchedule({ events: [], anyEvents: true, language: "en", from, to, today: "2026-09-20" });
  assert.equal(none("2026-09-21", "2026-09-21"), "There are no meetings on your calendar tomorrow.");
  assert.equal(none("2026-09-23", "2026-09-23"), "There are no meetings on your calendar on Wednesday 23 September.");
  assert.equal(
    none("2026-09-20", "2026-09-26"),
    "There are no meetings on your calendar between Sunday 20 September and Saturday 26 September.",
  );
});

test("over several days each line names its day", () => {
  const text = composeSchedule({
    events: [event({}), event({ title: "Kickoff", starts_at: new Date("2026-09-22T06:00:00Z"), ends_at: null })],
    anyEvents: true,
    language: "en",
    from: "2026-09-20",
    to: "2026-09-26",
    today: "2026-09-20",
  });
  assert.match(text, /^You have 2 meetings on your calendar between Sunday 20 September and Saturday 26 September:\n/);
  assert.match(text, /\n• Sunday 20 September, 10:30–11:30 · Weekly sync — /);
  assert.match(text, /\n• Tuesday 22 September, 09:00 · Kickoff — /);
});

test("with no calendar at all, the answer says how to connect one instead of 'no meetings'", () => {
  const text = composeSchedule({ events: [], anyEvents: false, language: "en", from: "2026-09-20", to: "2026-09-20", today: "2026-09-20" });
  assert.match(text, /^No calendar is connected/);
});
