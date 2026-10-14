/**
 * The meeting page's transcript reading: one paragraph per run of a speaker's
 * lines, and the live preview read as transcript lines (transcriptBlocks.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCK_GAP_MS, BLOCK_SPAN_MS, anonymousNumber, groupBlocks, liveUtterances, nameKey, textDirection, wordCount } from "../../src/components/meetings/transcriptBlocks";
import type { WsParticipant } from "../../src/components/meetings/detail";

const at = (speaker: string, startMs: number, endMs = startMs + 1_000) => ({ speaker, startMs, endMs });
const by = (l: { speaker: string }) => l.speaker;

test("consecutive lines by one speaker are one paragraph; a new speaker starts the next", () => {
  const lines = [at("a", 0), at("a", 1_500), at("b", 3_000), at("a", 4_000), at("a", 5_000)];
  const blocks = groupBlocks(lines, by);
  assert.deepEqual(blocks.map((b) => [b.speaker, b.lines.length]), [["a", 2], ["b", 1], ["a", 2]]);
  assert.equal(blocks[0].lines[1], lines[1]);
});

test("a long pause or a long run closes the paragraph, even for the same speaker", () => {
  const paused = groupBlocks([at("a", 0), at("a", 1_000 + BLOCK_GAP_MS + 1)], by);
  assert.equal(paused.length, 2);
  const steady = Array.from({ length: 30 }, (_, i) => at("a", i * 10_000, i * 10_000 + 9_000));
  const blocks = groupBlocks(steady, by);
  assert.ok(blocks.length > 1);
  for (const b of blocks) assert.ok(b.lines.at(-1)!.startMs - b.lines[0].startMs <= BLOCK_SPAN_MS);
  assert.equal(blocks.reduce((n, b) => n + b.lines.length, 0), steady.length);
});

test("no lines, no paragraphs", () => {
  assert.deepEqual(groupBlocks([], by), []);
});

test("names compare without case, spacing or a platform's suffix", () => {
  assert.equal(nameKey("  Adir   Cohen (Guest) "), "adir cohen");
  assert.equal(nameKey(null), "");
  assert.equal(anonymousNumber("S2"), "2");
  assert.equal(anonymousNumber("Adir"), null);
  assert.equal(wordCount("  שלום   לכולם "), 2);
  assert.equal(wordCount(""), 0);
});

test("live lines become transcript lines, matched to a participant by name, each with an end", () => {
  const participants: WsParticipant[] = [
    { id: "p1", displayName: "Alon Aboksis", email: null, speakerLabel: null, userId: null, color: "#2563eb" },
  ];
  const out = liveUtterances(
    [
      { id: "l1", startMs: 0, endMs: 2_000, text: "אדיר.", speaker: "alon aboksis" },
      { id: "l2", startMs: 2_500, text: "כן, אני שומע אותך", speaker: "Adir Cohen" },
      { id: "l3", startMs: 4_000, text: "מצוין", speaker: null },
      { id: "l4", startMs: 9_000, text: "שלוש מילים כאן" },
    ],
    participants,
  );
  assert.deepEqual(out.map((u) => [u.id, u.participantId, u.speakerLabel]), [
    ["l1", "p1", "alon aboksis"],
    ["l2", null, "Adir Cohen"],
    ["l3", null, null],
    ["l4", null, null],
  ]);
  // The end it came with; else where the next line begins, but no later than
  // its words take at a slow pace (800 ms a word).
  assert.deepEqual(out.map((u) => u.endMs), [2_000, 4_000, 4_800, 11_400]);
  assert.ok(out.every((u) => u.confidence === null && !u.edited));
});

test("a line reads in the direction of most of its letters, not its first", () => {
  assert.equal(textDirection("Google כבר עובד, Microsoft עדיין ממתין לאישור."), "rtl");
  assert.equal(textDirection("Sure, let's start with the calendar flow."), "ltr");
  assert.equal(textDirection("כן, OK"), "rtl");
  assert.equal(textDirection("12:30?"), undefined);
});
