/**
 * Reading-view text helpers for the transcript. FR-MTG-003, FR-ASR-015,
 * FR-ASR-017, §9.4.
 *
 * Pure and client-side: nothing here changes the stored transcript. Search
 * folds both sides exactly as the server's search key does (hebrew.ts), and
 * keeps a map back to the original characters so a match can be highlighted
 * where the reader sees it.
 */
import { searchKey } from "@/lib/server/hebrew";

/**
 * Below this calibrated confidence (0..1, written by the pipeline) a line is
 * marked for proof-reading. Calibrated scores put roughly one line in ten
 * under 0.6 on clean Hebrew audio, which is the proportion worth a second look.
 */
export const LOW_CONFIDENCE = 0.6;

const FINAL: Record<string, string> = { "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };
const HEBREW_LETTER = /[א-ת]/;
const POINT = /[֑-ׇ]/;
const APOSTROPHE_LIKE = /['’‘`´]/;
const QUOTE_LIKE = /["“”„″]/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * The §9.4 search key of `text`, character by character, with `map[i]` the
 * index in `text` of folded character `i`. Mirrors hebrew.ts#searchKey:
 * niqqud dropped, final forms folded, geresh/gershayim (and lookalikes next to
 * Hebrew letters) dropped, lowercased, everything else that is not a letter, a
 * digit or a hyphen becoming a single space.
 */
export function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  const chars = [...text];
  let offset = 0;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const at = offset;
    offset += c.length;
    const prev = chars[i - 1] ?? "";
    const next = chars[i + 1] ?? "";
    if (POINT.test(c) && c !== "־" && c !== "׀" && c !== "׃") continue;
    if (c === "׳" || c === "״") continue;
    if (APOSTROPHE_LIKE.test(c) && HEBREW_LETTER.test(prev)) continue;
    if (QUOTE_LIKE.test(c) && HEBREW_LETTER.test(prev) && HEBREW_LETTER.test(next)) continue;
    let out: string;
    if (c === "־" || c === "-") out = "-";
    else if (LETTER_OR_DIGIT.test(c)) out = (FINAL[c] ?? c).toLowerCase();
    else out = " ";
    if (out === " " && (folded.endsWith(" ") || folded === "")) continue;
    folded += out;
    map.push(at);
  }
  return { folded, map };
}

/** The query as a search key; empty when it has nothing searchable. */
export function queryKey(query: string): string {
  return searchKey(query);
}

/** Every match of `key` in `text`, as [start, end) ranges of `text`. */
export function findMatches(text: string, key: string): [number, number][] {
  if (!key) return [];
  const { folded, map } = foldWithMap(text);
  const out: [number, number][] = [];
  let from = 0;
  while (from <= folded.length - key.length) {
    const at = folded.indexOf(key, from);
    if (at < 0) break;
    const endIndex = at + key.length - 1;
    const start = map[at];
    const lastStart = map[endIndex];
    const end = lastStart + ([...text.slice(lastStart)][0]?.length ?? 1);
    out.push([start, end]);
    from = at + key.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Filler words. FR-ASR-017 — hidden in the reading view, never deleted.
//
// Only forms that are fillers and nothing else. Hebrew writes a word-final mem
// as ם, so "אמ"/"אממ" with a medial מ at the end is the hesitation sound and
// never the word "אם" (if). Words that are also real words — "כאילו" (as if),
// "like", "you know" — are removed only where they stand alone between commas,
// which is how a transcript punctuates the filler use.
// ---------------------------------------------------------------------------
const EDGE_BEFORE = "(?<=^|[\\s,.;:!?—–-])";
const EDGE_AFTER = "(?=$|[\\s,.;:!?—–-])";
const HE_FILLER = new RegExp(`${EDGE_BEFORE}(?:אה+|אמ+|אהמ+|הממ+|מממ+|אמממ+)${EDGE_AFTER}`, "g");
const EN_FILLER = /\b(?:u+m+|u+h+|e+r+m+|hm+|mm+)\b/gi;
const HE_DISCOURSE = /(^|,)\s*כאילו\s*,/g;
const EN_DISCOURSE = /(^|,)\s*(?:like|you know|i mean)\s*,/gi;

export function removeFillers(text: string): string {
  const cleaned = text
    .replace(HE_FILLER, "")
    .replace(EN_FILLER, "")
    .replace(HE_DISCOURSE, "$1")
    .replace(EN_DISCOURSE, "$1")
    // Tidy what the removals leave behind: doubled spaces, a comma with
    // nothing before it, a space before punctuation.
    .replace(/\s{2,}/g, " ")
    .replace(/(^|[.!?]\s*),\s*/g, "$1")
    .replace(/,(\s*,)+/g, ",")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
  return cleaned;
}
