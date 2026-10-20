import { test } from "node:test";
import assert from "node:assert/strict";
import { liveReadCursor, mergeLiveLines, unchangedWordPrefix } from "../../src/lib/live-lines";

test("Hebrew interim revisions update one line, including corrections with the same end time", () => {
  const first = mergeLiveLines([], [{ start_ms: 1000, end_ms: 3000, text: "נשלח ביום", speaker: "אדיר" }]);
  const revised = mergeLiveLines(first, [
    { start_ms: 1000, end_ms: 3000, text: "נשלח ביום חמישי", speaker: "אדיר" },
    { start_ms: 1000, end_ms: 3000, text: "נשלח ביום חמישי.", speaker: "אדיר" },
  ]);
  assert.equal(revised.length, 1);
  assert.equal(revised[0].id, first[0].id);
  assert.equal(revised[0].text, "נשלח ביום חמישי.");
  assert.ok(liveReadCursor(3000) < revised[0].endMs!);
  assert.equal(liveReadCursor(50_000), 20_000);
  assert.deepEqual(mergeLiveLines(revised, [
    { start_ms: 1000, end_ms: 3000, text: "נשלח ביום חמישי.", speaker: "אדיר" },
  ]), revised);
});

test("two simultaneous speakers are retained and late segments are sorted", () => {
  const lines = mergeLiveLines([], [
    { start_ms: 3000, text: "כן", speaker: "יונתן" },
    { start_ms: 1000, text: "שלום", speaker: "אדיר" },
    { start_ms: 1000, text: "שלום", speaker: "יונתן" },
  ]);
  assert.equal(lines.length, 3);
  assert.equal(new Set(lines.map((line) => line.id)).size, 3);
  assert.deepEqual(lines.map((line) => line.startMs), [1000, 1000, 3000]);
});

test("provider IDs survive timestamp and speaker corrections; snapshots remove superseded lines", () => {
  const first = mergeLiveLines([], [
    { id: "a", start_ms: 1000, text: "שלום", speaker: "S1" },
    { id: "b", start_ms: 2000, text: "בוקר טוב" },
  ]);
  const correction = [{ id: "a", start_ms: 1100, text: "שלום.", speaker: "אדיר" }];
  assert.equal(mergeLiveLines(first, correction).length, 2);
  const replaced = mergeLiveLines(first, correction, true);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].startMs, 1100);
  assert.equal(replaced[0].speaker, "אדיר");
  assert.deepEqual(mergeLiveLines(first, [], true), []);
});

test("bounded history keeps newest utterances and ignores blank or malformed segments", () => {
  const lines = mergeLiveLines([], [
    { start_ms: 1, text: "ישן" },
    { start_ms: 2, text: "חדש" },
    { start_ms: 3, text: "אחרון" },
    { start_ms: 4, text: " " },
    { start_ms: Number.NaN, text: "לא תקין" },
  ], false, 2);
  assert.deepEqual(lines.map((line) => line.text), ["חדש", "אחרון"]);
});

test("animation preserves whole unchanged Hebrew words and never splits an emoji or a corrected word", () => {
  assert.equal(unchangedWordPrefix("נשלח ביום", "נשלח ביום חמישי"), "נשלח ביום".length);
  assert.equal(unchangedWordPrefix("נשלח ביום ראשון", "נשלח ביום חמישי"), "נשלח ביום ".length);
  assert.equal(unchangedWordPrefix("תקציב $50", "תקציב $500"), "תקציב ".length);
  assert.equal(unchangedWordPrefix("טוב 👍", "טוב 👋"), "טוב ".length);
  assert.equal(unchangedWordPrefix("זהו.", "זהו."), "זהו.".length);
  assert.equal(unchangedWordPrefix("זהו. עוד", "זהו."), "זהו.".length);
  assert.equal(unchangedWordPrefix("", "שלום"), 0);
});
