import { meetingInsights, type MeetingInsights, type SpeakerShare } from "@/components/meetings/insights";

export interface LiveInsightSegment {
  id?: string;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
}

export interface LiveInsights extends Omit<MeetingInsights, "speakers"> {
  speakers: (SpeakerShare & { label: string | null; firstId: string; firstStartMs: number })[];
  elapsedMs: number;
  running: boolean;
}

/** Always calculate from a snapshot: revised captions replace, never add to, old totals. */
export function liveInsights(
  segments: readonly LiveInsightSegment[],
  session: {
    status: string;
    started_at: Date | string | null;
    ended_at: Date | string | null;
    leave_requested_at?: Date | string | null;
    provider_completed_at?: Date | string | null;
  },
  now = Date.now(),
): LiveInsights {
  const people = new Map<string, { label: string | null; firstId: string; firstStartMs: number }>();
  const lines = segments.filter(s => s.text.trim())
    .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms).map(s => {
    const label = s.speaker?.trim() || null;
    const speaker = label ? `label:${label}` : "unattributed";
    const id = s.id ?? `live-${s.start_ms}`;
    if (!people.has(speaker)) people.set(speaker, { label, firstId: id, firstStartMs: s.start_ms });
    return { id, speaker, startMs: s.start_ms, endMs: s.end_ms, text: s.text };
  });
  const insights = meetingInsights(lines);
  const start = session.started_at ? new Date(session.started_at).getTime() : NaN;
  // Capture stays in "capturing" until storage finishes. Use the first stop
  // marker, not the later durability timestamp, so saving never adds minutes.
  const stops = [session.leave_requested_at, session.provider_completed_at, session.ended_at]
    .flatMap(value => value ? [new Date(value).getTime()] : []).filter(Number.isFinite);
  const end = stops.length ? Math.min(...stops) : NaN;
  const running = session.status === "capturing" && !Number.isFinite(end);
  const lastWord = lines.reduce((last, line) => Math.max(last, line.endMs), 0);
  const elapsedMs = Number.isFinite(start) && (running || Number.isFinite(end))
    ? Number.isFinite(end) ? Math.max(0, end - start) : Math.max(lastWord, now - start, 0)
    : lastWord;
  return { ...insights, speakers: insights.speakers.map(s => ({ ...s, ...people.get(s.speaker)! })), elapsedMs, running };
}

/** The browser clock is anchored at receipt, so a client/server clock offset does not matter. */
export function liveElapsedMs(snapshot: LiveInsights, receivedAt: number, now: number, active: boolean): number {
  return snapshot.elapsedMs + (active && snapshot.running ? Math.max(0, now - receivedAt) : 0);
}
