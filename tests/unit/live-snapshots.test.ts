import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseSnapshots, type CapturedSnapshot } from "../../src/lib/server/diagnostics/snapshots";

/** Skribby's snapshot segment shape: transcript, start/end in seconds, speaker index and name. */
const seg = (start: number, end: number, transcript: string, speaker = 0, speaker_name = "אדיר") =>
  ({ transcript, start, end, speaker, speaker_name });

const at = (seq: number, seconds: number, transcripts: unknown[]): CapturedSnapshot =>
  ({ seq, received_at: 1_700_000_000_000 + seconds * 1000, transcripts });

test("an append-only feed: nothing changes after it appears, and short lines are reported as such", () => {
  const a = seg(1, 1.6, "אדיר.");
  const b = seg(2, 2.4, "כן.", 1, "Speaker 2");
  const c = seg(3, 6, "אז בוא נעבור על ההצעה של הלקוח");
  const d = seg(6.2, 6.5, "כן.");
  const analysis = analyseSnapshots([
    at(1, 0, [a]),
    at(2, 5, [a, b]),
    at(3, 10, [a, b, c]),
    at(4, 15, [a, b, c, d]),
  ]);
  assert.equal(analysis.snapshots, 4);
  assert.equal(analysis.span_seconds, 15);
  assert.equal(analysis.interval_seconds_median, 5);
  assert.equal(analysis.identity_basis, "start+speaker");
  assert.equal(analysis.segments_tracked, 4);
  assert.equal(analysis.changes.segments_changed, 0);
  assert.equal(analysis.changes.removed, 0);
  assert.match(analysis.verdict, /^Append-only/);
  // Three one-word lines; c has seven words.
  assert.deepEqual(analysis.lengths.words, { "1": 3, "2-3": 0, "4-7": 1, "8-15": 0, "16+": 0 });
  assert.equal(analysis.lengths.share_two_words_or_fewer, 0.75);
  // c ends at 6.0 and d (same speaker) starts at 6.2: joinable.
  assert.equal(analysis.lengths.same_speaker_gap_under_500ms, 1);
  assert.equal(analysis.speakers.distinct_indices, 2);
  assert.equal(analysis.speakers.share_generic_name, 0.25);
  assert.deepEqual(analysis.fields, { transcript: 4, start: 4, end: 4, speaker: 4, speaker_name: 4 });
  assert.deepEqual(analysis.interim_flag_fields, []);
  assert.ok(analysis.examples.length >= 1);
  assert.equal(analysis.examples[0].kind, "short_run");
});

test("an interim tail: the last line grows, then is rewritten, and its stable time is measured", () => {
  const first = seg(1, 2, "אדיר.");
  const analysis = analyseSnapshots([
    at(1, 0, [first, seg(3, 3.5, "אז")]),
    at(2, 2, [first, seg(3, 4.5, "אז בוא")]),
    at(3, 4, [first, seg(3, 6, "אז בוא נעבור")]),
    at(4, 6, [first, seg(3, 6.4, "אז בואו נעבור על זה."), seg(7, 7.5, "כן")]),
    at(5, 8, [first, seg(3, 6.4, "אז בואו נעבור על זה."), seg(7, 7.5, "כן.")]),
  ]);
  assert.equal(analysis.changes.segments_changed, 2);
  assert.equal(analysis.changes.removed, 0);
  // "אז" → "אז בוא" → "אז בוא נעבור" grew, then "אז בואו נעבור על זה." was rewritten.
  assert.equal(analysis.changes.by_kind.grew, 3);
  assert.equal(analysis.changes.by_kind.rewritten, 1);
  assert.ok(analysis.changes.by_kind.end_moved >= 3);
  // The 3 s line last changed 6 s after it appeared; the 7 s one, 2 s after.
  assert.equal(analysis.changes.stable_after_ms.max, 6000);
  assert.equal(analysis.changes.stable_after_ms.p50, 2000);
  assert.ok(analysis.changes.while_tail > 0);
  assert.match(analysis.verdict, /^Interim segments: 2 of 3 changed/);
  assert.equal(analysis.examples[0].kind, "changed");
  assert.deepEqual(analysis.examples[0].lines, [
    "+0s אדיר: אז",
    "+2s אדיר: אז בוא",
    "+4s אדיר: אז בוא נעבור",
    "+6s אדיר: אז בואו נעבור על זה.",
  ]);
});

test("segments whose start moves when finalised show up as removed; an id field is used when present", () => {
  const moved = analyseSnapshots([
    at(1, 0, [seg(1, 2, "כן")]),
    at(2, 3, [seg(1.2, 2, "כן.")]),
    at(3, 6, [seg(1.2, 2, "כן.")]),
  ]);
  assert.equal(moved.changes.removed, 1);
  assert.match(moved.verdict, /disappeared/);

  const withIds = analyseSnapshots([
    at(1, 0, [{ id: "a", ...seg(1, 2, "כן") }]),
    at(2, 3, [{ id: "a", ...seg(1.2, 2, "כן."), is_final: true }]),
    at(3, 6, [{ id: "a", ...seg(1.2, 2, "כן."), is_final: true }]),
  ]);
  assert.equal(withIds.identity_basis, "id");
  assert.equal(withIds.changes.removed, 0);
  assert.equal(withIds.changes.segments_changed, 1);
  assert.deepEqual(withIds.interim_flag_fields, ["is_final"]);
});

test("too few snapshots is said, not guessed", () => {
  const analysis = analyseSnapshots([at(1, 0, [seg(1, 2, "כן")])]);
  assert.match(analysis.verdict, /^Too few snapshots/);
  assert.equal(analysis.interval_seconds_median, null);
});
