/**
 * How the meeting page reads a transcript: consecutive lines by one speaker
 * shown as one paragraph, and the live preview turned into the same lines as
 * the transcript of record, so both look alike. Display only — every line
 * keeps its own id, for search, citations and editing. Pure and client-safe.
 */
import type { LiveLine } from "@/lib/useLiveTranscript";
import type { WsParticipant, WsUtterance } from "./detail";

/** A pause longer than this starts a new paragraph, even for the same speaker. */
export const BLOCK_GAP_MS = 20_000;
/** A paragraph is closed after this long, so its timestamp stays useful. */
export const BLOCK_SPAN_MS = 120_000;

export interface TranscriptBlock<T> {
  /** Who spoke: the same key for every line in the block. */
  speaker: string;
  lines: T[];
}

/**
 * Consecutive lines by one speaker, as paragraphs. A new one starts when the
 * speaker changes, after a pause of more than BLOCK_GAP_MS, or once the
 * paragraph has run BLOCK_SPAN_MS.
 */
export function groupBlocks<T extends { startMs: number; endMs: number }>(
  lines: readonly T[],
  speakerOf: (line: T) => string,
): TranscriptBlock<T>[] {
  const blocks: TranscriptBlock<T>[] = [];
  let open: TranscriptBlock<T> | null = null;
  let openStart = 0;
  let openEnd = 0;
  for (const line of lines) {
    const speaker = speakerOf(line);
    if (
      open &&
      open.speaker === speaker &&
      line.startMs - openEnd <= BLOCK_GAP_MS &&
      line.startMs - openStart <= BLOCK_SPAN_MS
    ) {
      open.lines.push(line);
      openEnd = Math.max(openEnd, line.endMs);
    } else {
      open = { speaker, lines: [line] };
      blocks.push(open);
      openStart = line.startMs;
      openEnd = Math.max(line.startMs, line.endMs);
    }
  }
  return blocks;
}

/** A display name for comparison: case, spacing and a platform's "(Guest)" suffix aside. */
export function nameKey(name: string | null | undefined): string {
  return (name ?? "").normalize("NFKC").replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

/** The number in a recogniser's anonymous label ("S2" → "2"), or null for a name. */
export function anonymousNumber(label: string | null | undefined): string | null {
  return label ? (/^S(\d+)$/.exec(label)?.[1] ?? null) : null;
}

const RTL_LETTER = /[֐-׿؀-ۿיִ-﷿ﹰ-﻿]/g;
const LTR_LETTER = /[A-Za-zÀ-ɏЀ-ӿ]/g;

/**
 * A line's direction by the letters it is mostly written in — not by its
 * first one, as dir="auto" decides, which turns a Hebrew sentence that opens
 * with "Google" into a left-to-right line with its words out of order.
 * Undefined, to follow the paragraph, when there are no letters at all.
 */
export function textDirection(text: string): "rtl" | "ltr" | undefined {
  const rtl = text.match(RTL_LETTER)?.length ?? 0;
  const ltr = text.match(LTR_LETTER)?.length ?? 0;
  if (!rtl && !ltr) return undefined;
  return rtl >= ltr ? "rtl" : "ltr";
}

/** A slow speaking pace — 75 words a minute — as the longest a live line without an end can have lasted. */
const MS_PER_WORD = 800;
/** A live line without an end is never counted longer than this. */
const MAX_LINE_MS = 30_000;

export function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * The live preview as transcript lines. The speaker the bot heard is matched
 * to a participant by name where the meeting already has one; otherwise it
 * stays a label. A line that came without an end ends where the next begins,
 * but no later than its words take at a slow pace — so talk time can be read
 * off it without counting the silence after it.
 */
export function liveUtterances(lines: readonly LiveLine[], participants: readonly WsParticipant[]): WsUtterance[] {
  const byName = new Map<string, WsParticipant>();
  for (const p of participants) {
    if (p.speakerLabel) byName.set(nameKey(p.speakerLabel), p);
    byName.set(nameKey(p.displayName), p);
  }
  return lines.map((l, i) => {
    const next = lines[i + 1];
    const spoken = l.startMs + Math.max(1, wordCount(l.text)) * MS_PER_WORD;
    const endMs =
      l.endMs !== undefined && l.endMs >= l.startMs
        ? l.endMs
        : Math.min(next && next.startMs > l.startMs ? next.startMs : Infinity, spoken, l.startMs + MAX_LINE_MS);
    const speaker = l.speaker?.trim() || null;
    return {
      id: l.id,
      seq: i,
      speakerLabel: speaker,
      participantId: speaker ? (byName.get(nameKey(speaker))?.id ?? null) : null,
      startMs: l.startMs,
      endMs,
      text: l.text,
      confidence: null,
      edited: false,
    };
  });
}
