/**
 * Which stretches of a meeting the bake-off transcribes, and the stored text
 * that falls inside each. Pure, so both can be checked on their own.
 */

export interface Span {
  start_ms: number;
  end_ms: number;
}

export interface PickedWindow extends Span {
  /** Share of the window covered by stored speech, 0..1. */
  speech_ratio: number;
}

/**
 * Up to `count` windows of about `windowMs`, chosen where the meeting talks.
 *
 * Each starts where a stored utterance starts and ends where one ends (the
 * end nearest the target length, within a fifth either way), so the stored
 * transcripts cut cleanly at the edges. The meeting is split into `count`
 * equal regions and each region gives its densest window, so the sample
 * spreads over the call instead of piling into one lively stretch; a region
 * with nothing usable gives way to the next densest window anywhere. The
 * first `skipLeadMs` is left out when the meeting is long enough: the bot's
 * join and "can you hear me" are not what is being compared.
 */
export function pickWindows(
  utterances: Span[],
  durationMs: number,
  windowMs: number,
  count: number,
  options: { skipLeadMs?: number } = {},
): PickedWindow[] {
  const speech = utterances
    .map((u) => ({ start_ms: Math.max(0, u.start_ms), end_ms: Math.min(durationMs, u.end_ms) }))
    .filter((u) => u.end_ms > u.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms);
  if (!speech.length || durationMs <= 0 || count <= 0 || windowMs <= 0) return [];
  const lead = durationMs > windowMs * (count + 1) ? (options.skipLeadMs ?? 30_000) : 0;

  const covered = (from: number, to: number) =>
    speech.reduce((sum, u) => sum + Math.max(0, Math.min(to, u.end_ms) - Math.max(from, u.start_ms)), 0);

  const candidates: PickedWindow[] = [];
  for (const u of speech) {
    if (u.start_ms < lead) continue;
    const start = u.start_ms;
    const target = start + windowMs;
    let end: number | null = null;
    for (const v of speech) {
      if (v.end_ms <= start || v.end_ms < start + windowMs * 0.8 || v.end_ms > start + windowMs * 1.2) continue;
      if (end === null || Math.abs(v.end_ms - target) < Math.abs(end - target)) end = v.end_ms;
    }
    end ??= Math.min(target, durationMs);
    if (end - start < windowMs * 0.5) continue;
    candidates.push({ start_ms: start, end_ms: end, speech_ratio: round(covered(start, end) / (end - start)) });
  }

  const chosen: PickedWindow[] = [];
  const clashes = (w: Span) => chosen.some((c) => w.start_ms < c.end_ms && c.start_ms < w.end_ms);
  const better = (a: PickedWindow, b: PickedWindow | null, centre: number) =>
    !b || a.speech_ratio > b.speech_ratio ||
    (a.speech_ratio === b.speech_ratio && Math.abs(a.start_ms - centre) < Math.abs(b.start_ms - centre));

  const region = durationMs / count;
  for (let k = 0; k < count; k++) {
    const from = k * region;
    const to = from + region;
    let best: PickedWindow | null = null;
    for (const c of candidates) {
      if (c.start_ms < from || c.start_ms >= to || clashes(c) || c.speech_ratio < 0.5) continue;
      if (better(c, best, from + region / 2)) best = c;
    }
    if (best) chosen.push(best);
  }
  // Regions with nothing usable: the densest windows left, anywhere.
  for (const c of [...candidates].sort((a, b) => b.speech_ratio - a.speech_ratio || a.start_ms - b.start_ms)) {
    if (chosen.length >= count) break;
    if (!clashes(c)) chosen.push(c);
  }
  return chosen.sort((a, b) => a.start_ms - b.start_ms);
}

/**
 * The words of `segments` spoken inside [start, end]. A segment wholly inside
 * gives all its words; one that straddles an edge gives the share of its words
 * proportional to its time inside, from the matching end — an estimate, which
 * windows cut at utterance edges (pickWindows) rarely need.
 */
export function textInWindow(segments: (Span & { text: string })[], start: number, end: number): string {
  const out: string[] = [];
  for (const s of [...segments].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms)) {
    const words = s.text.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const length = s.end_ms - s.start_ms;
    if (length <= 0) {
      if (s.start_ms >= start && s.start_ms < end) out.push(...words);
      continue;
    }
    const inside = Math.min(end, s.end_ms) - Math.max(start, s.start_ms);
    if (inside <= 0) continue;
    if (s.start_ms >= start && s.end_ms <= end) {
      out.push(...words);
      continue;
    }
    const from = Math.floor((words.length * Math.max(0, start - s.start_ms)) / length);
    const to = Math.ceil((words.length * Math.min(length, end - s.start_ms)) / length);
    out.push(...words.slice(from, Math.max(from, to)));
  }
  return out.join(" ");
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
