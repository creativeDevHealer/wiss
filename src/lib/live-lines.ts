export interface LiveSegment {
  id?: string;
  start_ms: number;
  end_ms?: number;
  text: string;
  speaker?: string | null;
}

export interface TranscriptLine {
  id: string;
  startMs: number;
  endMs?: number;
  text: string;
  speaker?: string | null;
}

/** Re-read the recent tail: recognisers can correct text without advancing its end. */
export function liveReadCursor(endMs: number) {
  return Math.max(0, endMs - 30_000);
}

/** A revision replaces its utterance; text is deliberately not part of its identity. */
export function mergeLiveLines(
  previous: TranscriptLine[],
  segments: LiveSegment[],
  replace = false,
  limit = 400,
): TranscriptLine[] {
  const byId = new Map((replace ? [] : previous).map((line) => [line.id, line]));
  for (const segment of segments) {
    if (!Number.isFinite(segment.start_ms) || typeof segment.text !== "string" || !segment.text.trim()) continue;
    const id = segment.id ?? `live:${segment.start_ms}:${segment.speaker ?? ""}`;
    byId.set(id, {
      id,
      startMs: segment.start_ms,
      endMs: segment.end_ms ?? segment.start_ms,
      text: segment.text.trim(),
      speaker: segment.speaker ?? null,
    });
  }
  return [...byId.values()].sort((a, b) => a.startMs - b.startMs).slice(-limit);
}

/** Keep complete unchanged words still; fade only the appended or corrected tail. */
export function unchangedWordPrefix(previous: string, next: string) {
  let end = 0;
  while (end < previous.length && end < next.length && previous[end] === next[end]) end++;
  if (end === next.length) return end;
  if (end === previous.length && /\s/u.test(next[end])) return end;
  while (end > 0 && !/\s/u.test(next[end - 1])) end--;
  return end;
}
