import { test } from "node:test";
import assert from "node:assert/strict";
import { notesBatch, LIVE_NOTES_SCHEMA } from "../../src/lib/server/realtime/live-notes";
import { validateJsonSchema } from "../../src/lib/server/adapters/llm";

test("live notes catch up oldest first without dropping unprocessed discussion", () => {
  const lines = Array.from({ length: 12 }, (_, i) => ({ id: String(i), start_ms: i * 1000, end_ms: i * 1000 + 900, text: "A substantive meeting point.", speaker: "Alice" }));
  let hashes = {};
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const batch = notesBatch([...lines].reverse(), hashes, 60);
    ids.push(...batch.segments.map(s => s.id));
    hashes = { ...hashes, ...batch.hashes };
  }
  assert.deepEqual(ids, lines.map(s => s.id));
  assert.equal(notesBatch(lines, hashes).segments.length, 0, "unchanged transcript doesn't spend another model call");
});

test("late captions and corrected text or speakers are processed even behind the watermark", () => {
  const line = { id: "original", start_ms: 1000, end_ms: 2000, text: "I will send the proposal.", speaker: "Alice" };
  const initial = notesBatch([line], {});
  for (const correction of [{ text: "I will not send the proposal." }, { speaker: "Bob" }, { end_ms: 3000 }]) {
    const batch = notesBatch([{ ...line, ...correction }], initial.hashes);
    assert.equal(batch.segments.length, 1);
    assert.equal("speaker" in batch.segments[0], false, "unverified live labels cannot assign first-person commitments");
  }
  const late = { ...line, id: "late", start_ms: 0, end_ms: 500 };
  assert.deepEqual(notesBatch([line, late], initial.hashes).segments.map(s => s.id), ["late"]);
});

test("empty sections and unconfirmed owners are valid; malformed notes are rejected", () => {
  const notes = { summary: "Discussed the proposal.", key_points: [], decisions: [], open_questions: [], action_items: [{ text: "Send the proposal.", owner: null, due: null }] };
  assert.doesNotThrow(() => validateJsonSchema(notes, LIVE_NOTES_SCHEMA.schema));
  assert.throws(() => validateJsonSchema({ ...notes, decisions: "approved" }, LIVE_NOTES_SCHEMA.schema));
  assert.throws(() => validateJsonSchema({ ...notes, action_items: [{ text: "Send it" }] }, LIVE_NOTES_SCHEMA.schema));
});
