/**
 * Inbound opt-out wording. FR-DLV-022, FR-DLV-023
 *
 * "STOP" arrives as "Stop.", "stop!!", " STOP 🙏", "הסר", "הסרה." — a matcher
 * that wants the exact word misses real opt-outs, and a missed opt-out is a
 * policy breach. The reply is folded (trimmed, case-folded, punctuation and
 * symbols removed, vowel points stripped) and then compared whole: a longer
 * message that merely *contains* one of the words ("don't stop sending") is
 * not an opt-out.
 *
 * No `server-only`: pure, and checked on its own.
 */

const STOP_WORDS = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "הסר",
  "הסרה",
  "עצור",
  "הפסק",
  "ביטול",
]);

/** Vowel points and cantillation. */
const POINTS = /[֑-ׇ]/g;

export function foldReply(body: string): string {
  return body
    .normalize("NFKC")
    .replace(POINTS, "")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{C}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isStopReply(body: string): boolean {
  const folded = foldReply(body);
  if (!folded) return false;
  if (STOP_WORDS.has(folded)) return true;
  // "stop stop", "STOP all": a single keyword repeated or with "all".
  const words = folded.split(" ");
  return words.length <= 2 && STOP_WORDS.has(words[0]) && (words.length === 1 || words[1] === words[0] || words[1] === "all");
}
