import { test } from "node:test";
import assert from "node:assert/strict";
import { liveElapsedMs, liveInsights, type LiveInsightSegment } from "../../src/lib/live-insights";

const started_at = "2026-10-16T09:00:00Z";
const start = Date.parse(started_at);
const session = { status: "capturing", started_at, ended_at: null };
const segments: LiveInsightSegment[] = [
  { id: "a", start_ms: 0, end_ms: 10_000, text: "Are we ready?", speaker: "Alice" },
  { id: "b", start_ms: 10_000, end_ms: 40_000, text: Array(60).fill("word").join(" "), speaker: "Bob" },
];

test("live metrics include all speech, independent of a 400-line preview", () => {
  const history = Array.from({ length: 520 }, (_, i) => ({
    id: String(i), start_ms: i * 1000, end_ms: (i + 1) * 1000,
    speaker: i === 0 ? "Alice" : "Bob", text: i === 0 ? "Ready?" : "Yes.",
  }));
  const out = liveInsights(history, session, start + 600_000);
  assert.equal(out.questions, 1);
  assert.equal(out.speakers.length, 2);
  assert.equal(out.speakers.reduce((ms, s) => ms + s.talkMs, 0), 520_000);
  assert.equal(out.longestMonologue?.durationMs, 519_000);
  assert.equal(out.elapsedMs, 600_000);
});

test("new speech and corrected speakers/timings recalculate shares, pace, questions and monologues", () => {
  const initial = liveInsights(segments, session, start + 60_000);
  assert.equal(initial.questions, 1);
  assert.equal(initial.speakers[0].share, 0.75);
  assert.equal(initial.speakers[0].wpm, 120);
  const revised = liveInsights([
    segments[0], { ...segments[1], speaker: "Alice", end_ms: 45_000, text: "All ready?" },
  ], session, start + 60_000);
  assert.equal(revised.speakers.length, 1);
  assert.equal(revised.speakers[0].share, 1);
  assert.equal(revised.speakers[0].talkMs, 45_000);
  assert.equal(revised.speakers[0].words, 5);
  assert.equal(revised.speakers[0].firstId, "a");
  assert.equal(revised.questions, 2);
  assert.equal(revised.longestMonologue?.durationMs, 45_000);
  assert.deepEqual(liveInsights(segments, session, start + 60_000), initial, "repeated polls do not accumulate");
});

test("the meeting clock includes silence, starts before speech and freezes at the recorded end", () => {
  const snapshot = liveInsights([], session, start + 60_000);
  assert.equal(snapshot.elapsedMs, 60_000);
  assert.equal(liveElapsedMs(snapshot, 1000, 6500, true), 65_500);
  assert.equal(liveElapsedMs(snapshot, 1000, 6500, false), 60_000);
  const ended = liveInsights(segments, { ...session, status: "captured", ended_at: new Date(start + 90_000) }, start + 300_000);
  assert.equal(ended.elapsedMs, 90_000);
  assert.equal(ended.running, false);
  assert.equal(liveElapsedMs(ended, 1000, 5000, true), 90_000);
  assert.equal(liveInsights([], { ...session, status: "waiting_room", started_at: null }, start).elapsedMs, 0);
  assert.equal(liveInsights(segments, { ...session, status: "captured" }, start + 300_000).elapsedMs, 40_000);
});

test("unknown speakers remain unattributed; blank captions do not add speakers or time", () => {
  const out = liveInsights([
    { ...segments[0], speaker: null },
    { ...segments[1], text: " " },
  ], session, start + 60_000);
  assert.equal(out.speakers.length, 1);
  assert.equal(out.speakers[0].speaker, "unattributed");
  assert.equal(out.speakers[0].label, null);
  assert.equal(out.longestMonologue, null);
});

test("saving a recording freezes the clock even while status is still capturing", () => {
  for (const marker of ["leave_requested_at", "provider_completed_at"] as const) {
    const saving = { ...session, [marker]: new Date(start + 60_000) };
    const first = liveInsights(segments, saving, start + 90_000);
    assert.equal(first.running, false, marker);
    assert.equal(first.elapsedMs, 60_000, marker);
    assert.equal(liveElapsedMs(first, 1000, 31_000, true), 60_000);
    assert.deepEqual(liveInsights(segments, saving, start + 600_000), first, "repeated polls and reloads exclude saving time");
  }
});

test("later completion and storage timestamps do not extend a stopped meeting", () => {
  const saving = {
    ...session, leave_requested_at: new Date(start + 60_000),
    provider_completed_at: new Date(start + 90_000),
  };
  const first = liveInsights(segments, saving, start + 120_000);
  const captured = liveInsights(segments, {
    ...saving, status: "captured", ended_at: new Date(start + 300_000),
  }, start + 600_000);
  assert.equal(first.elapsedMs, 60_000);
  assert.equal(captured.elapsedMs, first.elapsedMs);
  assert.equal(captured.running, false);
  // Delayed captions may correct speech totals, but cannot restart the clock.
  const late = liveInsights([{ ...segments[0], end_ms: 75_000 }], saving, start + 600_000);
  assert.equal(late.elapsedMs, 60_000);
  assert.equal(late.running, false);
});
