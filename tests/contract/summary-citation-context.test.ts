import "./env/openai-llm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCitationsPlausible, type SummaryUtterance } from "../../src/lib/server/understand";

const utterance = (id: string, seq: number, start_ms: number, speaker: string, text: string): SummaryUtterance =>
  ({ id, seq, start_ms, speaker, text, speaker_label: speaker });

test("a short answer can cite the immediately surrounding decision and speaker", () => {
  const rows = [
    utterance("a", 1, 0, "דנה", "המערכת הישנה נשארת זמנית לביטחון עד השלמת המעבר."),
    utterance("b", 2, 5000, "יוסי", "אז לעבוד במערכת החדשה?"),
    utterance("c", 3, 9000, "דנה", "כן, תעבוד רק פה."),
  ];
  assert.doesNotThrow(() => checkCitationsPlausible([
    { text: "עבודה שוטפת: יוסי הונחה לעבוד במערכת החדשה; המערכת הישנה נשארת זמנית לביטחון.", citations: ["c"] },
  ], new Map(rows.map((u) => [u.id, u]))));
});

test("nearby timing does not let a citation borrow an unrelated topic elsewhere", () => {
  const rows = [
    utterance("a", 1, 0, "דנה", "נשלח את הצעת המחיר מחר בבוקר."),
    ...Array.from({ length: 4 }, (_, i) => utterance(`f${i}`, i + 2, (i + 1) * 1000, "יוסי", "תודה רבה.")),
    utterance("z", 6, 6000, "דנה", "השרת נפל במהלך ההתקנה והגיבוי נכשל."),
  ];
  assert.throws(() => checkCitationsPlausible([
    { text: "השרת נפל במהלך ההתקנה והגיבוי נכשל.", citations: ["a"] },
  ], new Map(rows.map((u) => [u.id, u]))), /almost no wording/);
});

test("adjacent utterances across a long silence cannot supply citation evidence", () => {
  const rows = [
    utterance("a", 1, 0, "דנה", "נשלח את הצעת המחיר מחר בבוקר."),
    utterance("b", 2, 120000, "יוסי", "השרת נפל במהלך ההתקנה והגיבוי נכשל."),
  ];
  assert.throws(() => checkCitationsPlausible([
    { text: "השרת נפל במהלך ההתקנה והגיבוי נכשל.", citations: ["a"] },
  ], new Map(rows.map((u) => [u.id, u]))), /almost no wording/);
});
