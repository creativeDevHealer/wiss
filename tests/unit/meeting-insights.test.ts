import { test } from "node:test";
import assert from "node:assert/strict";
import { isQuestion, meetingInsights, type InsightLine } from "../../src/components/meetings/insights";

let n = 0;
const line = (speaker: string, startMs: number, endMs: number, text = "שלום"): InsightLine => ({
  id: `u${++n}`,
  speaker,
  startMs,
  endMs,
  text,
});

test("an empty transcript has no insights", () => {
  assert.deepEqual(meetingInsights([]), { spanMs: 0, speakers: [], questions: 0, longestMonologue: null });
});

test("talk time is shared per speaker, most first", () => {
  const out = meetingInsights([line("a", 0, 10_000), line("b", 10_000, 40_000), line("a", 40_000, 50_000)]);
  assert.deepEqual(
    out.speakers.map((s) => [s.speaker, s.talkMs, s.share]),
    [
      ["b", 30_000, 0.6],
      ["a", 20_000, 0.4],
    ],
  );
  assert.equal(out.spanMs, 50_000);
});

test("a line with its end before its start counts no time", () => {
  const out = meetingInsights([line("a", 5_000, 4_000), line("b", 5_000, 6_000)]);
  assert.deepEqual(
    out.speakers.map((s) => [s.speaker, s.talkMs, s.share]),
    [
      ["b", 1_000, 1],
      ["a", 0, 0],
    ],
  );
});

test("questions are the lines that end in a question mark, in either language", () => {
  assert.equal(isQuestion("מה ההחלטות שהתקבלו?"), true);
  assert.equal(isQuestion("What was decided? "), true);
  assert.equal(isQuestion('He asked "why?"'), true);
  assert.equal(isQuestion("Is it? I think so."), false);
  assert.equal(isQuestion(""), false);
  const out = meetingInsights([line("a", 0, 1, "למה?"), line("b", 1, 2, "כי."), line("a", 2, 3, "באמת?")]);
  assert.equal(out.questions, 2);
});

test("the longest monologue joins one speaker's consecutive lines", () => {
  const lines = [
    line("a", 0, 5_000),
    line("b", 5_000, 8_000),
    line("b", 9_000, 20_000),
    line("b", 20_000, 24_000),
    line("a", 24_000, 40_000),
  ];
  const out = meetingInsights(lines);
  // b from 5 s to 24 s beats a's single 16-second line.
  assert.deepEqual(out.longestMonologue, { speaker: "b", startId: lines[1].id, startMs: 5_000, durationMs: 19_000 });
});

test("a monologue that is later overtaken is not the longest", () => {
  const lines = [line("a", 0, 30_000), line("b", 30_000, 31_000), line("b", 31_000, 70_000)];
  assert.deepEqual(meetingInsights(lines).longestMonologue, {
    speaker: "b",
    startId: lines[1].id,
    startMs: 30_000,
    durationMs: 40_000,
  });
});

test("long pauses split one speaker's monologue without adding silence to talk time", () => {
  const lines = [line("a", 60_000, 63_000), line("a", 91_000, 97_000), line("a", 99_000, 102_000), line("a", 120_000, 129_000)];
  const out = meetingInsights(lines);
  assert.deepEqual(out.longestMonologue, { speaker: "a", startId: lines[1].id, startMs: 91_000, durationMs: 11_000 });
  assert.equal(out.speakers[0].talkMs, 21_000);
});

test("unattributed speech remains in talk totals but cannot form a known speaker's monologue", () => {
  const lines = [line("a", 0, 1000), line("unattributed", 1000, 10_000), line("a", 10_000, 12_000)];
  const out = meetingInsights(lines);
  assert.deepEqual(out.longestMonologue, { speaker: "a", startId: lines[2].id, startMs: 10_000, durationMs: 2000 });
  assert.equal(out.speakers.find(s => s.speaker === "unattributed")?.talkMs, 9000);
  assert.equal(meetingInsights([lines[1]]).longestMonologue, null);
});

test("each speaker's pace is their words over their own talk time, once there is enough of it", () => {
  const words = (n: number) => Array.from({ length: n }, () => "מילה").join(" ");
  const out = meetingInsights([line("a", 0, 30_000, words(60)), line("b", 30_000, 35_000, words(20)), line("a", 35_000, 65_000, words(90))]);
  const a = out.speakers.find((s) => s.speaker === "a")!;
  const b = out.speakers.find((s) => s.speaker === "b")!;
  assert.equal(a.words, 150);
  // 150 words in one minute of talk.
  assert.equal(a.wpm, 150);
  // Five seconds is too little to give a pace.
  assert.equal(b.words, 20);
  assert.equal(b.wpm, null);
});
