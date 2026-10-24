import { test } from "node:test";
import assert from "node:assert/strict";
import { notesBatch, notesEvidence, LIVE_NOTES_SCHEMA } from "../../src/lib/server/realtime/live-notes";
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

test("new requests retain original decision evidence even if the previous draft omitted it", () => {
  const decision = { id: "decision", start_ms: 0, end_ms: 1000, speaker: "Unverified", text: "Launch only after the calendar test passes." };
  const request = { id: "request", start_ms: 2000, end_ms: 3000, speaker: "Unverified", text: "Can you promise Sunday? No date is approved." };
  const initial = notesBatch([decision], {});
  const update = notesBatch([request, decision], initial.hashes);
  assert.deepEqual(update.segments.map(s => s.id), ["request"]);
  const evidence = notesEvidence([request, decision]);
  assert.deepEqual(evidence?.map(s => s.text), [decision.text, request.text]);
  assert.equal(evidence?.some(s => "speaker" in s), false);
  assert.equal(notesEvidence([decision, request], 20), null, "long meetings keep the bounded incremental flow");
  const corrected = { ...decision, text: "The launch condition was explicitly revoked." };
  assert.equal(notesEvidence([request, corrected])?.[0].text, corrected.text);
});
