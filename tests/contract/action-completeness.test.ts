import "./env/openai-llm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractActionItems, type ExtractedAction } from "../../src/lib/server/understand";
import { withFetch } from "./harness";

const action = (text: string, source: string): ExtractedAction => ({
  text, source_utterance_id: source, owner_participant_id: null,
  owner_confidence: null, due_date: null,
});
const completion = (items: ExtractedAction[]) => ({ json: {
  model: "gpt-4.1-mini", choices: [{ message: { content: JSON.stringify({ action_items: items }) } }],
} });
const base = { language: "he" as const, startedAt: new Date("2026-10-21T08:00:00Z"), participants: [] };
const utterances = [
  { id: "intro", seq: 1, speaker_label: null, speaker: "דובר", start_ms: 0, text: "סקירת מצב המערכת והדגמה של האפשרויות. ".repeat(900) },
  { id: "accepted", seq: 2, speaker_label: null, speaker: "דובר", start_ms: 600000, text: "כן, נוסיף את האפשרות לערוך הערות ותאריך ברירת המחדל יהיה היום." },
];

test("long-meeting review recovers separate commitments and still repairs invented source ids", async () => {
  const edited = action("להוסיף עריכת הערות", "accepted");
  const today = action("להגדיר את היום כתאריך ברירת המחדל", "accepted");
  await withFetch([{ method: "POST", url: "https://api.openai.com/v1/chat/completions", response: [
    completion([edited]),
    completion([edited, action(today.text, "invented")]),
    completion([edited, today]),
  ] }], async (mock) => {
    const out = await extractActionItems({ ...base, utterances });
    assert.deepEqual(out.items, [edited, today]);
    assert.equal(out.promptVersion, "extraction/action_items.v9");
    assert.equal(mock.calls.length, 3);
    assert.ok(out.items.every(item => item.owner_participant_id === null && item.due_date === null));
  });
});

test("short meetings keep a single validated extraction pass", async () => {
  await withFetch([{ method: "POST", url: "https://api.openai.com/v1/chat/completions", response: completion([]) }], async (mock) => {
    const out = await extractActionItems({ ...base, utterances: utterances.slice(1) });
    assert.equal(out.items.length, 0);
    assert.equal(mock.calls.length, 1);
  });
});

test("repairs source ids in visible task text and retains an explicitly named nonparticipant", async () => {
  const named = action("דנה: להכין 3 תמונות", "accepted");
  await withFetch([{ method: "POST", url: "https://api.openai.com/v1/chat/completions", response: [
    completion([{ ...named, text: named.text + " אסמכתה: accepted", owner_participant_id: "not-a-participant", owner_confidence: 0.99 }]),
    completion([{ ...named, owner_participant_id: "not-a-participant", owner_confidence: 0.99 }]),
  ] }], async (mock) => {
    const out = await extractActionItems({ ...base, utterances: utterances.slice(1) });
    assert.equal(mock.calls.length, 2);
    assert.deepEqual(out.items, [named]);
  });
});

test("an unavailable supplemental review preserves validated commitments", async () => {
  const accepted = action("להוסיף עריכת הערות", "accepted");
  await withFetch([{ method: "POST", url: "https://api.openai.com/v1/chat/completions", response: [
    completion([accepted]), { status: 503, json: { error: { message: "Temporary service failure" } } },
  ] }], async () => {
    const out = await extractActionItems({ ...base, utterances });
    assert.deepEqual(out.items, [accepted]);
  });
});
