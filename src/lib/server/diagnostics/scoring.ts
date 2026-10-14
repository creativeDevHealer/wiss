import { searchKey } from "../hebrew";

/**
 * Transcript scoring for the recogniser bake-off. §23.6
 *
 * Every comparison goes through scoringText on both sides — unequal
 * normalisation is the classic way to produce a number that means nothing
 * (hebrew.ts). On top of searchKey (vowel points, final letters folded,
 * geresh and gershayim dropped, punctuation gone, Latin lower-cased) a hyphen
 * splits words, so "בית-ספר" and "בית ספר" score the same.
 *
 * WER is word edits over reference words; CER is character edits over
 * reference characters with spaces ignored, so a word split differently costs
 * its word errors and nothing more at the character level. Both can pass 1
 * when the hypothesis is much longer than the reference.
 */

export function scoringText(text: string): string {
  return searchKey(text).replace(/-/g, " ").replace(/\s+/g, " ").trim();
}

export function scoringWords(text: string): string[] {
  const key = scoringText(text);
  return key ? key.split(" ") : [];
}

function scoringChars(text: string): string[] {
  return [...scoringText(text).replace(/\s+/g, "")];
}

/** Character comparison is quadratic: past this, both sides are cut to it. */
const MAX_UNITS = 20_000;

/** Levenshtein distance over two sequences, two rows at a time. */
export function editDistance(a: readonly string[], b: readonly string[]): number {
  const x = a.length > MAX_UNITS ? a.slice(0, MAX_UNITS) : a;
  const y = b.length > MAX_UNITS ? b.slice(0, MAX_UNITS) : b;
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = new Int32Array(y.length + 1);
  let next = new Int32Array(y.length + 1);
  for (let j = 0; j <= y.length; j++) prev[j] = j;
  for (let i = 1; i <= x.length; i++) {
    next[0] = i;
    const xi = x[i - 1];
    for (let j = 1; j <= y.length; j++) {
      const cost = xi === y[j - 1] ? 0 : 1;
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, next] = [next, prev];
  }
  return prev[y.length];
}

export interface ErrorRate {
  /** Edits over reference units; null when the reference is empty. */
  rate: number | null;
  edits: number;
  reference_units: number;
}

function rate(reference: string[], hypothesis: string[]): ErrorRate {
  const edits = editDistance(reference, hypothesis);
  return { rate: reference.length ? round(edits / reference.length) : null, edits, reference_units: reference.length };
}

/** Word error rate against a reference, both normalised. */
export function wer(reference: string, hypothesis: string): ErrorRate {
  return rate(scoringWords(reference), scoringWords(hypothesis));
}

/** Character error rate against a reference, both normalised, spaces ignored. */
export function cer(reference: string, hypothesis: string): ErrorRate {
  return rate(scoringChars(reference), scoringChars(hypothesis));
}

/**
 * How alike two transcripts are with neither taken as the truth: 1 minus the
 * edit distance over the longer one. 1 for two empty texts.
 */
export function similarity(a: string, b: string, unit: "word" | "char"): number {
  const x = unit === "word" ? scoringWords(a) : scoringChars(a);
  const y = unit === "word" ? scoringWords(b) : scoringChars(b);
  const longer = Math.max(x.length, y.length);
  return longer ? round(1 - editDistance(x, y) / longer) : 1;
}

/**
 * English terms in a Hebrew meeting: the reference's Latin-script words, and
 * how many the hypothesis has too (as many times as the reference has them).
 * A term a recogniser wrote in Hebrew letters ("זום" for Zoom) counts as
 * missed: whether that is wrong is a reviewer's call, which is why this is
 * reported beside WER rather than folded into it.
 */
export function latinTerms(reference: string, hypothesis: string): {
  reference_terms: number;
  matched: number;
  recall: number | null;
  hypothesis_terms: number;
} {
  const latin = (text: string) => scoringWords(text).filter((w) => /[a-z]/.test(w));
  const wanted = latin(reference);
  const offered = new Map<string, number>();
  const got = latin(hypothesis);
  for (const w of got) offered.set(w, (offered.get(w) ?? 0) + 1);
  let matched = 0;
  for (const w of wanted) {
    const left = offered.get(w) ?? 0;
    if (left > 0) {
      matched++;
      offered.set(w, left - 1);
    }
  }
  return {
    reference_terms: wanted.length,
    matched,
    recall: wanted.length ? round(matched / wanted.length) : null,
    hypothesis_terms: got.length,
  };
}

function round(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
