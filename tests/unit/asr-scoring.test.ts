import { test } from "node:test";
import assert from "node:assert/strict";
import { cer, editDistance, latinTerms, scoringText, scoringWords, similarity, wer } from "../../src/lib/server/diagnostics/scoring";

test("scoringText folds niqqud, final letters, geresh, punctuation, case and hyphens", () => {
  assert.equal(scoringText("שָׁלוֹם, עוֹלָם!"), scoringText("שלומ עולמ"));
  assert.equal(scoringText("צה\"ל"), scoringText("צה״ל"));
  assert.equal(scoringText("צה״ל"), "צהל");
  assert.equal(scoringText("ג'ירפה"), scoringText("ג׳ירפה"));
  assert.equal(scoringText("בית-ספר"), "בית ספר");
  assert.equal(scoringText("Zoom  API."), "zoom api");
  assert.deepEqual(scoringWords("  "), []);
});

test("editDistance counts insertions, deletions and substitutions", () => {
  assert.equal(editDistance([], []), 0);
  assert.equal(editDistance(["a"], []), 1);
  assert.equal(editDistance([], ["a", "b"]), 2);
  assert.equal(editDistance(["a", "b", "c"], ["a", "x", "c"]), 1);
  assert.equal(editDistance([..."kitten"], [..."sitting"]), 3);
});

test("WER on Hebrew ignores what normalisation folds and counts real word errors", () => {
  // Same words with niqqud, medial for final letters, punctuation: no error.
  assert.deepEqual(wer("שָׁלוֹם עוֹלָם, נַתְחִיל.", "שלומ עולמ נתחיל"), { rate: 0, edits: 0, reference_units: 3 });
  // Defective and plene spellings are different words: one substitution in three.
  assert.deepEqual(wer("שָׁלוֹם לְכֻלָּם נַתְחִיל", "שלום לכולם נתחיל"), { rate: 0.3333, edits: 1, reference_units: 3 });
  // One deletion and one substitution over five reference words.
  assert.deepEqual(wer("אני אשלח סיכום אחרי הפגישה", "אני שולח סיכום הפגישה"), { rate: 0.4, edits: 2, reference_units: 5 });
  // Empty reference: no rate.
  assert.equal(wer("", "משהו").rate, null);
});

test("CER ignores spaces, so a word split differently costs no characters", () => {
  assert.equal(cer("בית ספר", "ביתספר").rate, 0);
  assert.equal(wer("בית ספר", "ביתספר").rate, 1);
  // Geresh lookalikes and final forms are folded; one letter wrong in four is 0.25.
  assert.equal(cer("ג'וק", "ג׳וק").rate, 0);
  assert.equal(cer("עץ", "עצ").rate, 0);
  assert.equal(cer("שלום", "שלוה").rate, 0.25);
});

test("similarity is symmetric and 1 for identical normalised texts", () => {
  assert.equal(similarity("שלום עולם", "שָׁלוֹם עוֹלָם.", "word"), 1);
  assert.equal(similarity("a b c d", "a b", "word"), 0.5);
  assert.equal(similarity("a b", "a b c d", "word"), 0.5);
  assert.equal(similarity("", "", "char"), 1);
});

test("latinTerms reports English terms of the reference found in the hypothesis", () => {
  const terms = latinTerms("נעבור ל-Zoom ונפתח את ה-API של Salesforce", "נעבור לזום ונפתח את ה-api של salesforce");
  assert.deepEqual(terms, { reference_terms: 3, matched: 2, recall: 0.6667, hypothesis_terms: 2 });
  // Each reference occurrence is matched once.
  assert.equal(latinTerms("API API", "API").matched, 1);
  assert.equal(latinTerms("שלום", "Hello").recall, null);
});
