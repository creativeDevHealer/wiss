import "./env/openai-llm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { capToLength, type SummaryValue } from "../../src/lib/server/understand";
import { summarySchema } from "../../src/lib/server/prompts";
import { validateJsonSchema } from "../../src/lib/server/adapters/llm";

// Regression: substantial notes used to fail the 300-character schema, and
// later topics disappeared at the standard/detailed length boundaries.
const points = Array.from({ length: 18 }, (_, i) => ({
  text: `נושא ${i + 1}: ` + "הדרישה כוללת הרשאות לצוות בלבד, שמירת תיעוד ויכולת ייצוא. ".repeat(7),
  citations: [`utterance-${i + 1}`],
}));
const notes: SummaryValue = {
  overview: { text: "סקירת דרישות והחלטות לפיתוח מערכת.", citations: ["utterance-1"] },
  key_points: points, decisions: [], open_questions: [],
};

test("detailed summaries retain later topics and substantial cited paragraphs", () => {
  const result = capToLength(notes, "detailed");
  assert.deepEqual(result.key_points, points);
  assert.doesNotThrow(() => validateJsonSchema({ ...result, suggested_title: "דרישות מערכת" }, summarySchema("general").schema));
});

test("standard retains the twelfth topic while brief stays limited", () => {
  assert.equal(capToLength(notes, "standard").key_points.at(-1)?.citations[0], "utterance-12");
  assert.equal(capToLength(notes, "brief").key_points.length, 4);
  assert.equal(notes.key_points.length, 18);
});

test("expanded notes still require citations and bounded text", () => {
  const value = { ...notes, suggested_title: "דרישות מערכת" };
  assert.throws(() => validateJsonSchema({ ...value, key_points: [{ text: "טענה ללא מקור", citations: [] }] }, summarySchema("general").schema));
  assert.throws(() => validateJsonSchema({ ...value, key_points: [{ text: "א".repeat(901), citations: ["utterance-1"] }] }, summarySchema("general").schema));
});
