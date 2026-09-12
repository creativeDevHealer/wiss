/**
 * Hebrew text normalisation. §9.4, §23.6
 *
 * Applied to every recogniser's output before storage, so downstream behaviour
 * does not vary by vendor, and — in its folded form — to both sides of every
 * search, so a word ending a clause and the same word mid-clause match.
 *
 * Two functions, deliberately kept apart:
 *
 *   normaliseForStorage  what the transcript stores and displays. Correct
 *                        final letters, Latin runs verbatim (FR-ASR-003), no
 *                        vowel points, one form of geresh/gershayim.
 *
 *   searchKey            what indexes and queries compare. Additionally folds
 *                        final forms, lowercases Latin, drops punctuation. Never
 *                        shown to a user.
 *
 * Bidi isolation is a presentation concern (ADR-06) and happens at render, not
 * here: storage stays clean.
 *
 * No `server-only` import: the client-side in-session search folds the same way.
 */

/** Vowel points and cantillation, U+0591–U+05C7, minus the punctuation in that block. */
const POINTS = /[֑-ׇֽֿׁׂׅׄ]/g;
const MAQAF = /־/g; // Hebrew hyphen — kept, as an ASCII hyphen
const SOF_PASUQ = /׃/g;
const PASEQ = /׀/g;
const NUN_HAFUKHA = /׆/g;

const ARABIC_INDIC = /[٠-٩۰-۹]/g;
/** LRM, RLM, LRE…RLO, LRI…PDI, ALM. Recognisers leave these mid-sentence. */
const BIDI_CONTROLS = /[‎‏‪-‮⁦-⁩؜]/g;
/** Alphabetic presentation forms: precomposed letters, wide forms, the alef-lamed ligature. */
const PRESENTATION = /[יִ-ﭏ]/g;

const HEBREW_LETTER = "\\u05D0-\\u05EA";
/** Apostrophe lookalikes: ' ’ ‘ ` ´ */
const APOSTROPHES = "'\\u2019\\u2018\\u0060\\u00B4";
/** Quote lookalikes: " “ ” „ ″ */
const QUOTES = '"\\u201C\\u201D\\u201E\\u2033';
/** An apostrophe-like mark after a Hebrew letter is a geresh (צ'יפס, ג'ירפה). */
const GERESH_LOOKALIKE = new RegExp("([" + HEBREW_LETTER + "])[" + APOSTROPHES + "]", "g");
/** A quote-like mark between Hebrew letters is a gershayim (צה"ל, מנכ"ל). */
const GERSHAYIM_LOOKALIKE = new RegExp(
  "([" + HEBREW_LETTER + "])[" + QUOTES + "]([" + HEBREW_LETTER + "])",
  "g",
);

const FINAL_FORMS: Record<string, string> = {
  "ך": "כ", // ך → כ
  "ם": "מ", // ם → מ
  "ן": "נ", // ן → נ
  "ף": "פ", // ף → פ
  "ץ": "צ", // ץ → צ
};

export function stripNiqqud(text: string): string {
  return text
    .replace(PRESENTATION, (c) => c.normalize("NFKD"))
    .replace(POINTS, "")
    .replace(MAQAF, "-")
    .replace(SOF_PASUQ, ":")
    .replace(PASEQ, "|")
    .replace(NUN_HAFUKHA, "");
}

export function canonicalGeresh(text: string): string {
  return text.replace(GERSHAYIM_LOOKALIKE, "$1״$2").replace(GERESH_LOOKALIKE, "$1׳");
}

/** Indexing only: display keeps the correct final letter. */
export function foldFinalForms(text: string): string {
  return text.replace(/[ךםןףץ]/g, (c) => FINAL_FORMS[c] ?? c);
}

/** What a transcript stores and shows. §9.4 */
export function normaliseForStorage(text: string): string {
  const cleaned = stripNiqqud(text.normalize("NFC"))
    .replace(ARABIC_INDIC, (d) => String(d.codePointAt(0)! & 0x0f))
    .replace(BIDI_CONTROLS, "")
    .normalize("NFC");
  return canonicalGeresh(cleaned)
    // A recogniser emitting Hebrew often leaves a space before terminal
    // punctuation, which looks wrong in an RTL run.
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * What search indexes and queries compare, and what §23.6 scores WER on.
 * Both sides of a comparison must go through the same function — unequal
 * normalisation is the classic way to produce a number that means nothing.
 */
export function searchKey(text: string): string {
  return foldFinalForms(normaliseForStorage(text))
    .replace(/[׳״]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
