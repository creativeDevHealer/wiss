/**
 * The meeting page's insights tab: what can be read off the transcript itself,
 * in the browser — who spoke how much, how long the meeting ran, how many
 * questions were asked, and the longest stretch one person held the floor.
 *
 * Pure and client-safe, so the arithmetic is tested without a browser. The
 * page resolves each line's speaker (a participant, or a diarization label)
 * before it comes here; names and colours stay with the page.
 */
import { wordCount } from "./transcriptBlocks";

export interface InsightLine {
  id: string;
  /** Who said it: a participant id or a diarization label. */
  speaker: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface SpeakerShare {
  speaker: string;
  talkMs: number;
  /** Of all the talk time, 0–1. */
  share: number;
  words: number;
  /** Words a minute of their own talk; null below WPM_MIN_MS, where it would mislead. */
  wpm: number | null;
}

export interface Monologue {
  speaker: string;
  /** The stretch's first line, for a jump to it. */
  startId: string;
  startMs: number;
  durationMs: number;
}

export interface MeetingInsights {
  /** From the first word to the last. */
  spanMs: number;
  /** Most talk first. */
  speakers: SpeakerShare[];
  questions: number;
  longestMonologue: Monologue | null;
}

// A question mark at the end, before any closing quote or bracket. The Hebrew
// and Latin marks are the same character; the full-width and Arabic ones too.
const QUESTION_END = /[?？؟]["'”’»)\]]*$/;

/** Talk shorter than this has no speaking pace worth showing. */
export const WPM_MIN_MS = 10_000;

/** A line that ends in a question mark. */
export function isQuestion(text: string): boolean {
  return QUESTION_END.test(text.trim());
}

/**
 * The insights for a transcript, in the order it was spoken. Talk time is the
 * sum of each speaker's line lengths; the pace is their words over it. A
 * monologue is a run of consecutive lines by one identified speaker, allowing
 * pauses of at most 2.5 seconds.
 */
export function meetingInsights(lines: readonly InsightLine[]): MeetingInsights {
  const talk = new Map<string, number>();
  const words = new Map<string, number>();
  let first = Infinity;
  let last = -Infinity;
  let questions = 0;
  let run: Monologue | null = null;
  let runEnd = 0;
  let longest: Monologue | null = null;

  for (const line of lines) {
    const ms = Math.max(0, line.endMs - line.startMs);
    talk.set(line.speaker, (talk.get(line.speaker) ?? 0) + ms);
    words.set(line.speaker, (words.get(line.speaker) ?? 0) + wordCount(line.text));
    first = Math.min(first, line.startMs);
    last = Math.max(last, line.endMs);
    if (isQuestion(line.text)) questions++;

    if (line.speaker === "unattributed") {
      run = null;
      continue;
    }
    if (run && run.speaker === line.speaker && line.startMs - runEnd <= 2500) {
      runEnd = Math.max(runEnd, line.endMs);
      run.durationMs = runEnd - run.startMs;
    } else {
      run = { speaker: line.speaker, startId: line.id, startMs: line.startMs, durationMs: ms };
      runEnd = line.endMs;
    }
    if (!longest || run.durationMs > longest.durationMs) longest = { ...run };
  }

  const total = [...talk.values()].reduce((sum, ms) => sum + ms, 0);
  const speakers = [...talk.entries()]
    .map(([speaker, talkMs]) => {
      const said = words.get(speaker) ?? 0;
      return {
        speaker,
        talkMs,
        share: total > 0 ? talkMs / total : 0,
        words: said,
        wpm: talkMs >= WPM_MIN_MS ? Math.round(said / (talkMs / 60_000)) : null,
      };
    })
    .sort((a, b) => b.talkMs - a.talkMs);

  return {
    spanMs: lines.length ? Math.max(0, last - first) : 0,
    speakers,
    questions,
    longestMonologue: longest,
  };
}
