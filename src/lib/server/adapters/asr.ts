import "server-only";
import { env } from "../env";
import { log } from "../log";
import { problem, ProblemError } from "../problem";
import { normaliseForStorage } from "../hebrew";
import { MediaError, toAsrChunks, type AsrChunk } from "../media";
import { parseObject, readRefusal, transportKind } from "./failure";

/**
 * Speech recognition adapter. [ADR-09], §9
 *
 * ADR-09 keeps the recogniser behind an interface precisely because §23.6 says
 * this is the choice most likely to move. Everything above this file survives
 * being wrong about the provider — that is the entire reason the interface
 * exists.
 *
 * What changed, and why:
 *
 *   Size. The raw recording (video included) used to go to a 25 MB-capped
 *   endpoint whole; a long meeting got a 413, which was non-retryable, so it
 *   failed as `asr_failed`. The input is now the canonical mono 16 kHz audio,
 *   and the OpenAI adapter cuts it into windows at silences (media.toAsrChunks)
 *   with exact offsets.
 *
 *   Speakers. `segmentByPause` used to invent a `?n` speaker at every pause —
 *   hundreds of fake speakers. Nothing here invents a speaker now: undiarized
 *   output carries `speaker_label: null` and `diarized: false`, which travels to
 *   the interface. Deepgram diarizes; OpenAI's diarizing model is trusted only
 *   when the recording fitted one window, because its labels do not carry
 *   across windows. Bot sessions get real names from the provider (§9.3).
 *
 *   Confidence. `1 + avg_logprob` flagged nearly everything as uncertain. Every
 *   adapter now reports a probability in 0..1 — exp(mean log-probability) for
 *   OpenAI, the provider's own for Deepgram — so one threshold means one thing.
 *
 *   Normalisation. §9.4 applies to every adapter's output here, at the boundary,
 *   so downstream behaviour does not vary by vendor.
 */

export interface AsrSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  /** Provider-local speaker, or null when speakers were not separated. */
  speaker_label: string | null;
  /** Probability-like, 0..1, comparable across providers; null when unknown. */
  confidence: number | null;
  /** Text-only recognisers estimate spans; never use those estimates to discard speech. */
  approximate_timing?: boolean;
}

export interface AsrResult {
  language: string;
  duration_seconds: number;
  segments: AsrSegment[];
  model: string;
  /** False when speakers could not be separated; the caller must not pretend otherwise. */
  diarized: boolean;
}

/** Drop only segments contained in measured near-silence, away from speech boundaries. */
export function excludeSilentSegments(
  segments: AsrSegment[],
  silences: { start_ms: number; end_ms: number }[],
): AsrSegment[] {
  return segments.filter(s => s.approximate_timing || !silences.some(quiet =>
    quiet.end_ms - quiet.start_ms >= 1000 && s.end_ms > s.start_ms &&
    s.start_ms >= quiet.start_ms + (quiet.start_ms === 0 ? 0 : 200) &&
    s.end_ms <= quiet.end_ms - 200,
  ));
}

/** A sole observed attendee can name undiarized speech; invitees and ownership cannot. */
export function assignSingleParticipant(
  segments: AsrSegment[],
  participants: { name: string | null }[],
  botName: string,
): { segments: AsrSegment[]; mapped: number } {
  const key = (name: string) => normaliseForStorage(name).toLowerCase();
  const people = participants.filter(p => !p.name || key(p.name) !== key(botName));
  if (people.length !== 1 || !people[0].name) return { segments, mapped: 0 };
  const name = normaliseForStorage(people[0].name);
  if (!name || isAnonymous(name) || /^(unknown|speaker|participant|\?)$/i.test(name)) return { segments, mapped: 0 };
  const anonymous = new Set<string>();
  for (const s of segments) {
    if (!s.speaker_label) continue;
    if (isAnonymous(s.speaker_label)) anonymous.add(s.speaker_label);
    else if (key(s.speaker_label) !== key(name)) return { segments, mapped: 0 };
  }
  if (anonymous.size > 1) return { segments, mapped: 0 };
  let mapped = 0;
  const labelled = segments.map(s => {
    if (s.speaker_label === name) return s;
    mapped++;
    return { ...s, speaker_label: name };
  });
  return { segments: labelled, mapped };
}

export interface AsrOptions {
  language: string;
  filename: string;
  mime: string;
  /** Ask for speaker separation (the settings speaker_id toggle). Default true. */
  diarize?: boolean;
  /** Key terms: custom vocabulary, participant names, product nouns. §9.2 */
  vocabulary?: string[];
  /**
   * A short, self-contained slice (the browser live preview): transcribed as
   * one request without the chunking pass.
   */
  slice?: boolean;
}

export interface AsrAdapter {
  readonly name: string;
  readonly diarizes: boolean;
  transcribe(audio: Buffer, options: AsrOptions): Promise<AsrResult>;
}

export class AsrError extends Error {
  readonly retryable: boolean;
  readonly code: "asr_failed" | "asr_timeout" | "media_unreadable" | "media_empty";
  constructor(code: AsrError["code"], message: string, retryable: boolean) {
    super(message);
    this.name = "AsrError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** §9.4, kept under its old name for callers that imported it. */
export const normaliseHebrew = normaliseForStorage;

// ---------------------------------------------------------------------------
// Pure helpers — exported so they can be checked on their own.
// ---------------------------------------------------------------------------

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** exp(mean log-probability): a probability, not `1 + logprob`. */
export function probabilityFromLogprobs(logprobs: number[]): number | null {
  const finite = logprobs.filter((l) => Number.isFinite(l));
  if (!finite.length) return null;
  const mean = finite.reduce((a, b) => a + b, 0) / finite.length;
  return clamp01(Math.exp(mean));
}

/** Terms as the recogniser gets them: normalised, de-duplicated, bounded. */
export function prepareVocabulary(terms: string[] | undefined, max = 100): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms ?? []) {
    const term = normaliseForStorage(String(raw)).replace(/\s+/g, " ").trim();
    if (term.length < 2 || term.length > 60) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Splits text into sentences for recognisers that return text without
 * timestamps, spreading them over the window by length. The spans are
 * approximate — which is why those models get short windows cut at silences.
 */
export function spreadSentences(text: string, offsetMs: number, durationMs: number): { start_ms: number; end_ms: number; text: string }[] {
  const sentences = text
    .split(/(?<=[.!?؟…])\s+|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sentences.length) return [];
  const total = sentences.reduce((n, s) => n + s.length, 0) || 1;
  let cursor = offsetMs;
  return sentences.map((s, i) => {
    const span = i === sentences.length - 1 ? offsetMs + durationMs - cursor : Math.round((s.length / total) * durationMs);
    const segment = { start_ms: cursor, end_ms: cursor + Math.max(1, span), text: s };
    cursor += Math.max(1, span);
    return segment;
  });
}

/**
 * Paragraphs from segments. FR-ASR-016
 *
 * Consecutive segments by the same speaker (or both unknown) join into one
 * utterance while the pause between them is short and the paragraph stays
 * readable; a speaker change or a long pause starts a new one. Confidence is
 * averaged by duration. No speaker is invented: labels only ever come from the
 * input.
 */
export function groupIntoUtterances(
  segments: AsrSegment[],
  options: { maxGapMs?: number; maxChars?: number; maxDurationMs?: number } = {},
): AsrSegment[] {
  const maxGap = options.maxGapMs ?? 1200;
  const maxChars = options.maxChars ?? 420;
  const maxDuration = options.maxDurationMs ?? 45_000;
  const out: (AsrSegment & { _weight: number; _confSum: number })[] = [];
  for (const seg of [...segments].sort((a, b) => a.start_ms - b.start_ms)) {
    const text = seg.text.trim();
    if (!text) continue;
    const weight = Math.max(1, seg.end_ms - seg.start_ms);
    const prev = out.at(-1);
    const joinable =
      prev &&
      prev.speaker_label === seg.speaker_label &&
      seg.start_ms - prev.end_ms <= maxGap &&
      prev.text.length + text.length + 1 <= maxChars &&
      seg.end_ms - prev.start_ms <= maxDuration &&
      // A sentence that ended is a natural break when the paragraph is already long.
      !(prev.text.length > maxChars * 0.6 && /[.!?؟…]$/u.test(prev.text));
    if (joinable) {
      prev.text = `${prev.text} ${text}`;
      prev.end_ms = Math.max(prev.end_ms, seg.end_ms);
      if (seg.confidence !== null) {
        prev._confSum += seg.confidence * weight;
        prev._weight += weight;
      }
    } else {
      out.push({
        ...seg,
        text,
        _weight: seg.confidence !== null ? weight : 0,
        _confSum: seg.confidence !== null ? seg.confidence * weight : 0,
      });
    }
  }
  return out.map(({ _weight, _confSum, ...seg }) => ({
    ...seg,
    confidence: _weight > 0 ? clamp01(_confSum / _weight) : seg.confidence,
  }));
}

/** Kept for callers that imported it: paragraph grouping, never invented speakers. */
export function segmentByPause(segments: AsrSegment[], pauseMs = 1500): AsrSegment[] {
  return groupIntoUtterances(segments, { maxGapMs: pauseMs });
}

function overlap(a: { start_ms: number; end_ms: number }, b: { start_ms: number; end_ms: number }): number {
  return Math.max(0, Math.min(a.end_ms, b.end_ms) - Math.max(a.start_ms, b.start_ms));
}

/**
 * Provider attribution. §9.3, FR-ASR-012
 *
 * The bot provider reports who spoke when. Each recognised segment takes the
 * named speaker it overlaps most. Where the recogniser diarized, each of its
 * labels is first mapped to the name holding most of that label's overlapped
 * time — provided that name holds a clear majority — so a segment the provider
 * missed still gets its speaker's name.
 *
 * A segment with no overlap and no mapped label is a pause the provider did
 * not cover: an "I didn't understand" between two of the same person's turns.
 * It takes that person's name when the nearest named speech on both sides,
 * within NEIGHBOUR_MS, is theirs — one voice on both sides of a two-second
 * gap is not a guess.
 *
 * Otherwise keep the original speaker label, or no label. Proximity alone
 * cannot identify a voice, especially across a turn change or a long silence.
 */
const NEIGHBOUR_MS = 2_500;

function neighbourName(
  seg: { start_ms: number; end_ms: number },
  named: { start_ms: number; end_ms: number; speaker: string | null }[],
): string | null {
  let before: { gap: number; speaker: string } | null = null;
  let after: { gap: number; speaker: string } | null = null;
  for (const n of named) {
    if (n.end_ms <= seg.start_ms) {
      const gap = seg.start_ms - n.end_ms;
      if (gap <= NEIGHBOUR_MS && (!before || gap < before.gap)) before = { gap, speaker: n.speaker! };
    } else if (n.start_ms >= seg.end_ms) {
      const gap = n.start_ms - seg.end_ms;
      if (gap <= NEIGHBOUR_MS && (!after || gap < after.gap)) after = { gap, speaker: n.speaker! };
    }
  }
  if (before && after) return before.speaker === after.speaker ? before.speaker : null;
  return null;
}

/**
 * Fill only a short gap surrounded by the same named speaker; see the rule
 * above. `also` is named speech on the same clock as the segments — the
 * provider's own lines where its times are exact, nothing where they lag.
 */
function fillFromNeighbours(
  segments: AsrSegment[],
  also: { start_ms: number; end_ms: number; speaker: string | null }[] = [],
): { segments: AsrSegment[]; filled: number } {
  const anchors = [
    ...segments
      .filter((s) => s.speaker_label && !isAnonymous(s.speaker_label))
      .map((s) => ({ start_ms: s.start_ms, end_ms: s.end_ms, speaker: s.speaker_label })),
    ...also.filter((n) => n.speaker),
  ];
  if (!anchors.length) return { segments, filled: 0 };
  let filled = 0;
  const out = segments.map((seg) => {
    if (seg.speaker_label || anchors.some(n => overlap(seg, n) > 0)) return seg;
    const name = neighbourName(seg, anchors);
    if (!name) return seg;
    filled++;
    return { ...seg, speaker_label: name };
  });
  return { segments: out, filled };
}

export function assignSpeakersByOverlap(
  segments: AsrSegment[],
  named: { start_ms: number; end_ms: number; speaker: string | null }[],
): { segments: AsrSegment[]; mapped: number } {
  const withNames = named.filter((n) => n.speaker && n.end_ms > n.start_ms);
  if (!withNames.length) return { segments, mapped: 0 };

  const labelTotals = new Map<string, Map<string, number>>();
  const bestFor = (seg: AsrSegment) => {
    const byName = new Map<string, number>();
    for (const n of withNames) {
      if (n.end_ms <= seg.start_ms || n.start_ms >= seg.end_ms) continue;
      const o = overlap(seg, n);
      if (o > 0) byName.set(n.speaker!, (byName.get(n.speaker!) ?? 0) + o);
    }
    return byName;
  };

  const perSegment = segments.map((seg) => {
    const byName = bestFor(seg);
    if (seg.speaker_label) {
      const totals = labelTotals.get(seg.speaker_label) ?? new Map<string, number>();
      for (const [name, o] of byName) totals.set(name, (totals.get(name) ?? 0) + o);
      labelTotals.set(seg.speaker_label, totals);
    }
    let best: string | null = null;
    let bestOverlap = 0;
    for (const [name, o] of byName) {
      if (o > bestOverlap) {
        best = name;
        bestOverlap = o;
      }
    }
    const total = [...byName.values()].reduce((sum, ms) => sum + ms, 0);
    return bestOverlap >= (seg.end_ms - seg.start_ms) * 0.5 && bestOverlap >= total * 0.6 ? best : null;
  });

  const labelName = new Map<string, string>();
  for (const [label, totals] of labelTotals) {
    const sum = [...totals.values()].reduce((a, b) => a + b, 0);
    const [top] = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    if (top && sum > 0 && top[1] / sum >= 0.6) labelName.set(label, top[0]);
  }

  let mapped = 0;
  const labelled = segments.map((seg, i) => {
    const name = perSegment[i] ?? (seg.speaker_label ? labelName.get(seg.speaker_label) : undefined) ?? null;
    if (name) {
      mapped++;
      return { ...seg, speaker_label: name };
    }
    return seg;
  });
  const filled = fillFromNeighbours(labelled, withNames);
  return { segments: filled.segments, mapped: mapped + filled.filled };
}

/**
 * Provider attribution by words, not by clock. §9.3, FR-ASR-012
 *
 * The hosted provider stamps each of its lines with the moment its recogniser
 * produced it, not the moment it was spoken: measured on a real meeting (21
 * September 2026) the lag grew from 5 s at the start to over a minute. Laying
 * our segments over that timeline names whoever the provider was transcribing
 * a minute later — the wrong person for most of the call.
 *
 * The provider's lines do carry the words, and ours carry the words with
 * accurate times, so the two are aligned by their words instead: each provider
 * line is matched, in order, to the segment of ours that shares most of its
 * words, and the segment takes the line's speaker. A segment several lines
 * match takes the speaker holding a clear majority of them, or nobody. What no
 * line matches is named from its neighbours on the rules assignSpeakersByOverlap
 * states: one person's speech on both sides of a short gap, else unidentified.
 */
export function assignSpeakersByText(
  segments: AsrSegment[],
  named: { start_ms: number; end_ms: number; speaker: string | null; text: string }[],
): { segments: AsrSegment[]; mapped: number } {
  const lines = named.filter((n) => n.speaker && n.text.trim()).sort((a, b) => a.start_ms - b.start_ms);
  if (!lines.length) return { segments, mapped: 0 };

  const votes = new Map<number, Map<string, number>>();
  for (const [lineAt, segAt] of alignLinesToSegments(lines, segments)) {
    const line = lines[lineAt];
    const tally = votes.get(segAt) ?? new Map<string, number>();
    tally.set(line.speaker!, (tally.get(line.speaker!) ?? 0) + wordSet(line.text).size);
    votes.set(segAt, tally);
  }

  let mapped = 0;
  const labelled = segments.map((seg, index) => {
    const tally = votes.get(index);
    if (!tally) return seg;
    const sum = [...tally.values()].reduce((a, b) => a + b, 0);
    const [top] = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    if (!top || top[1] / sum < 0.6) return seg;
    mapped++;
    return { ...seg, speaker_label: top[0] };
  });

  // The rest, from their own neighbours — whose times are the recogniser's, and right.
  const filled = fillFromNeighbours(labelled);
  return { segments: filled.segments, mapped: mapped + filled.filled };
}

/**
 * Which segment of ours each provider line was spoken in, by the words they
 * share: line index → segment index. Lines with fewer than two matchable words,
 * and lines no segment matches well enough, are absent.
 *
 * The provider's lines are roughly in speech order, but only roughly: their
 * times are when each was transcribed, and the lag varies line by line. So
 * every segment is a candidate for every line, and only a tie between two
 * equally good matches — a phrase said twice — goes to the one nearer the
 * last match.
 */
export function alignLinesToSegments(lines: { text: string }[], segments: { text: string }[]): Map<number, number> {
  const ordered = segments.map((seg, index) => ({ index, words: wordSet(seg.text) }));
  const out = new Map<number, number>();
  let cursor = 0;
  lines.forEach((line, lineAt) => {
    const words = wordSet(line.text);
    if (words.size < 2) return;
    let best: { at: number; score: number } | null = null;
    for (let at = 0; at < ordered.length; at++) {
      const seg = ordered[at];
      if (!seg.words.size) continue;
      let hit = 0;
      for (const w of words) if (seg.words.has(w)) hit++;
      const score = hit / words.size;
      // A short line must match whole; a longer one, most of its words.
      const enough = words.size <= 3 ? hit === words.size : score >= 0.6 && hit >= 3;
      if (!enough) continue;
      if (!best || score > best.score || (score === best.score && Math.abs(at - cursor) < Math.abs(best.at - cursor))) {
        best = { at, score };
      }
    }
    if (!best) return;
    cursor = best.at;
    out.set(lineAt, ordered[best.at].index);
  });
  return out;
}

/**
 * Keep the quality recogniser's words, borrowing measured time/speaker only
 * from a nearby, mutual text match. A sentence spanning several speakers is
 * deliberately left unnamed. Unmatched text remains visible with an estimate.
 */
export function alignQualityTranscript(quality: AsrSegment[], reference: AsrSegment[]): AsrSegment[] {
  return quality.map(segment => {
    const nearby = reference.filter(r => r.end_ms >= segment.start_ms - 60_000 && r.start_ms <= segment.end_ms + 60_000);
    const matches = [...alignLinesToSegments(nearby, [segment]).keys()].map(i => nearby[i]);
    // Separate repetitions after a pause, rather than stretching one sentence
    // across every occurrence of the same words in a meeting.
    const groups: AsrSegment[][] = [];
    for (const match of matches.sort((a, b) => a.start_ms - b.start_ms)) {
      const previous = groups.at(-1);
      if (previous && match.start_ms - previous.at(-1)!.end_ms <= 1500) previous.push(match);
      else groups.push([match]);
    }
    const midpoint = (segment.start_ms + segment.end_ms) / 2;
    const matched = groups.sort((a, b) =>
      Math.abs((a[0].start_ms + a.at(-1)!.end_ms) / 2 - midpoint) -
      Math.abs((b[0].start_ms + b.at(-1)!.end_ms) / 2 - midpoint),
    )[0] ?? [];
    const combined = matched.map(r => r.text).join(" ");
    if (!matched.length || !alignLinesToSegments([segment], [{ text: combined }]).has(0)) {
      return { ...segment, approximate_timing: true };
    }
    const names = new Set(matched.map(r => r.speaker_label));
    return {
      ...segment,
      start_ms: Math.min(...matched.map(r => r.start_ms)),
      end_ms: Math.max(...matched.map(r => r.end_ms)),
      speaker_label: names.size === 1 ? matched[0].speaker_label : null,
      approximate_timing: false,
    };
  });
}

/** How far from a matched line a recogniser segment may lie and still count as covered. */
const COVERAGE_MS = 4_000;

/**
 * The provider's live transcript as the transcript of record, on the
 * recording's clock. §9.3
 *
 * The owner chose the live transcript over the recogniser's (22 September
 * 2026): it is what they watched during the meeting, and every line of it
 * carries the speaker's name. Two things it lacks, the recogniser supplies:
 *
 *   Time. The provider's times are when it transcribed each line, up to a
 *   minute after the words were said; a line clicked to play from would land
 *   in the wrong place. Each line takes the time of the recogniser segment it
 *   was spoken in (alignLinesToSegments) — several lines in one segment share
 *   it out by length — and a line no segment matches sits between its matched
 *   neighbours.
 *
 *   Coverage. The provider drops stretches (80 s of one 12-minute call). A
 *   recogniser segment no line matched, lying in a gap no matched line covers,
 *   is kept as the record of that stretch. In such a gap the recogniser's text
 *   is used and the provider's unmatched lines are not, so nothing is said twice.
 *
 * Speakers on filler lines are retained, or inferred only between matching
 * nearby turns (fillFromNeighbours). Returns null when too little aligned to be
 * trusted; the caller then keeps the recogniser's transcript.
 */
export function mergeProviderTranscript(
  segments: AsrSegment[],
  lines: { speaker: string | null; text: string; confidence?: number | null }[],
): { segments: AsrSegment[]; matched: number; filled: number } | null {
  const usable = lines.filter((l) => l.text.trim());
  if (usable.length < 3) return null;
  const aligned = alignLinesToSegments(usable, segments);
  if (aligned.size < 3) return null;

  // Matched lines: the segment's span, shared among the lines it holds by length.
  const bySegment = new Map<number, number[]>();
  for (const [lineAt, segAt] of aligned) bySegment.set(segAt, [...(bySegment.get(segAt) ?? []), lineAt]);
  const timed = new Map<number, { start_ms: number; end_ms: number; confidence: number | null }>();
  for (const [segAt, lineAts] of bySegment) {
    const seg = segments[segAt];
    const span = Math.max(1, seg.end_ms - seg.start_ms);
    const weight = (at: number) => Math.max(1, wordSet(usable[at].text).size);
    const total = lineAts.reduce((n, at) => n + weight(at), 0);
    let cursor = seg.start_ms;
    lineAts.sort((a, b) => a - b);
    for (const at of lineAts) {
      const end = at === lineAts[lineAts.length - 1] ? seg.end_ms : Math.min(seg.end_ms, cursor + Math.round((weight(at) / total) * span));
      timed.set(at, { start_ms: cursor, end_ms: Math.max(cursor, end), confidence: seg.confidence });
      cursor = Math.max(cursor, end);
    }
  }

  // Unmatched lines: between their matched neighbours in provider order.
  const anchors = [...aligned.keys()].sort((a, b) => a - b);
  for (let at = 0; at < usable.length; at++) {
    if (timed.has(at)) continue;
    const before = anchors.filter((a) => a < at).at(-1);
    const after = anchors.find((a) => a > at);
    const from = before !== undefined ? timed.get(before)!.end_ms : timed.get(after!)!.start_ms;
    const to = after !== undefined ? timed.get(after)!.start_ms : from;
    const mid = Math.round((from + Math.max(from, to)) / 2);
    timed.set(at, { start_ms: mid, end_ms: mid, confidence: null });
  }

  // Gaps the provider did not cover: filled from the recogniser.
  const matchedSpans = [...aligned.values()].map((segAt) => segments[segAt]);
  const covered = (seg: { start_ms: number; end_ms: number }) =>
    matchedSpans.some((m) => m.end_ms >= seg.start_ms - COVERAGE_MS && m.start_ms <= seg.end_ms + COVERAGE_MS);
  const matchedSet = new Set(aligned.values());
  const fillers = segments.filter((seg, index) => !matchedSet.has(index) && !covered(seg));
  const inFilledGap = (t: { start_ms: number }) =>
    fillers.some((f) => t.start_ms >= f.start_ms - COVERAGE_MS && t.start_ms <= f.end_ms + COVERAGE_MS);

  const out: AsrSegment[] = [];
  usable.forEach((line, at) => {
    const t = timed.get(at)!;
    // In a stretch the recogniser fills, its text is the record; an unmatched
    // provider line there would say the same thing a second time.
    if (!aligned.has(at) && inFilledGap(t)) return;
    out.push({
      start_ms: t.start_ms,
      end_ms: t.end_ms,
      text: line.text,
      speaker_label: line.speaker || null,
      confidence: line.confidence ?? t.confidence,
    });
  });
  for (const f of fillers) out.push({ ...f, speaker_label: f.speaker_label && !isAnonymous(f.speaker_label) ? f.speaker_label : null });
  out.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);

  const named = fillFromNeighbours(out);
  return { segments: named.segments, matched: aligned.size, filled: fillers.length };
}

/**
 * The provider's transcript as the record when its times are exact (Attendee
 * times each line from the speaker's own audio). Its lines stand as they are —
 * words, speaker and time — and the recogniser fills only the stretches no
 * line covers. mergeProviderTranscript's alignment by words is for lines whose
 * times lag; applied to one long line per turn it matched none of them, and a
 * speaker's whole monologue went to whoever spoke the short line beside it.
 */
export function mergeTimedProviderTranscript(
  segments: AsrSegment[],
  lines: { start_ms: number; end_ms: number; speaker: string | null; text: string; confidence?: number | null }[],
): { segments: AsrSegment[]; matched: number; filled: number } | null {
  const usable = lines.filter((l) => l.text.trim() && Number.isFinite(l.start_ms) && l.end_ms >= l.start_ms);
  if (usable.length < 3) return null;
  const covered = (seg: { start_ms: number; end_ms: number }) =>
    usable.some((l) => l.end_ms + TIMED_COVERAGE_MS >= seg.start_ms && l.start_ms - TIMED_COVERAGE_MS <= seg.end_ms);
  const fillers = segments.filter((seg) => !covered(seg));
  const out: AsrSegment[] = [
    ...usable.map((l) => ({
      start_ms: l.start_ms,
      end_ms: Math.max(l.start_ms + 1, l.end_ms),
      text: l.text,
      speaker_label: l.speaker || null,
      confidence: l.confidence ?? null,
    })),
    ...fillers.map((f) => ({ ...f, speaker_label: f.speaker_label && !isAnonymous(f.speaker_label) ? f.speaker_label : null })),
  ].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  const named = fillFromNeighbours(out);
  return { segments: named.segments, matched: usable.length, filled: fillers.length };
}

/** How close to a provider line a recogniser segment may lie and still be the same speech, when times are exact. */
const TIMED_COVERAGE_MS = 1_500;

/** Anonymous recogniser labels ("S1"), which a provider name should replace. */
function isAnonymous(label: string): boolean {
  return /^S\d+$/.test(label) || /^\?\d+$/.test(label);
}

/** The words of a line worth matching on: letters and digits, two characters or more, lower-cased. */
function wordSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}']+/u)
      .map((w) => w.replace(/^'+|'+$/g, ""))
      .filter((w) => w.length >= 2),
  );
}

export function normaliseSegments(segments: AsrSegment[]): AsrSegment[] {
  return segments
    .map((s) => ({ ...s, text: normaliseForStorage(s.text) }))
    .filter((s) => s.text.length > 0 && s.end_ms >= s.start_ms);
}

export function transient(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Failure classification, shared by both recognisers. The message is what a
// session's failure_detail shows: status and provider code at most, never the
// provider's own words, which go to the (redacting) log instead.
// ---------------------------------------------------------------------------

/** A refused request: 400 is the audio, 401/403 the credentials, the rest by status. */
export async function refused(provider: string, res: Response): Promise<AsrError> {
  const { detail } = await readRefusal(provider, res);
  if (res.status === 400) return new AsrError("media_unreadable", `recogniser rejected the audio: ${detail}`, false);
  if (res.status === 401 || res.status === 403) {
    return new AsrError("asr_failed", `recogniser refused the credentials (${res.status})`, false);
  }
  return new AsrError("asr_failed", `recogniser ${detail}`, transient(res.status));
}

/** Every attempt failed in transport. Retryable: the queue's backoff rides it. */
export function unreachable(provider: string, err: unknown, attempts: number): AsrError {
  const kind = transportKind(err);
  log.warn("recogniser request did not complete", { provider, kind, attempts });
  return kind === "timeout"
    ? new AsrError("asr_timeout", "Recogniser timed out.", true)
    : new AsrError("asr_failed", `Recogniser unreachable (${kind}).`, true);
}

/**
 * A success status whose body is not a recognition result — a proxy's page, a
 * truncated body, a response missing its results. Retryable asr_failed, and
 * deliberately not media_empty: only a well-formed answer with no speech in it
 * is a silent recording, and calling a provider fault silence would settle a
 * real meeting as empty.
 */
export function malformed(provider: string, body: string, json: Record<string, unknown> | null): AsrError {
  log.warn("recogniser returned a malformed payload", {
    provider,
    bytes: body.length,
    keys: json ? Object.keys(json).slice(0, 12) : null,
  });
  return new AsrError("asr_failed", "Recogniser returned a malformed response.", true);
}

// ---------------------------------------------------------------------------
// OpenAI-compatible batch recogniser
// ---------------------------------------------------------------------------
type OpenAiMode = "verbose" | "diarized" | "text";

function openAiMode(model: string): OpenAiMode {
  if (/diariz/i.test(model)) return "diarized";
  if (/^whisper/i.test(model)) return "verbose";
  return "text"; // gpt-4o-transcribe, gpt-4o-mini-transcribe
}

/** A transcription in the requested format, as opposed to a body missing the part the mode reads. */
function isOpenAiTranscription(json: Record<string, unknown>, mode: OpenAiMode): boolean {
  return mode === "text" ? typeof json.text === "string" : Array.isArray(json.segments);
}

/** OpenAI's recogniser with ASR_MODEL, or another model (the bake-off's variants). */
function openAiAdapter(model = env.asrModel): AsrAdapter {
  const mode = openAiMode(model);
  const contextual = /^gpt-transcribe(?:$|-)/.test(model);

  async function transcribeWindow(
    chunk: { body: Buffer; mime: string; ext: string; offsetMs: number; durationMs: number },
    options: AsrOptions,
    prompt: string | null,
    keepSpeakers: boolean,
  ): Promise<AsrSegment[]> {
    // A malformed success gets one more attempt, not the transport's three.
    let malformedRetried = false;
    for (let attempt = 1; ; attempt++) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(chunk.body)], { type: chunk.mime }), `audio.${chunk.ext}`);
      form.append("model", model);
      form.append(contextual ? "languages[]" : "language", options.language);
      if (contextual) {
        for (const term of prepareVocabulary(options.vocabulary, 60).filter(t => !/[<>\r\n]/.test(t))) {
          form.append("keywords[]", term);
        }
      }
      if (mode === "verbose") {
        form.append("response_format", "verbose_json");
        form.append("timestamp_granularities[]", "segment");
      } else if (mode === "diarized") {
        form.append("response_format", "diarized_json");
        form.append("chunking_strategy", "auto");
      } else {
        form.append("response_format", "json");
        if (!contextual) form.append("include[]", "logprobs");
      }
      if (prompt && mode !== "diarized") form.append("prompt", prompt);

      let res: Response;
      let body = "";
      try {
        res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
          method: "POST",
          headers: { authorization: `Bearer ${env.asrApiKey}` },
          body: form,
          signal: AbortSignal.timeout(10 * 60_000),
        });
        if (res.ok) body = await res.text();
      } catch (err) {
        if (attempt < 3) {
          await sleep(1500 * attempt);
          continue;
        }
        throw unreachable("openai-asr", err, attempt);
      }

      if (!res.ok) {
        if (transient(res.status) && attempt < 3) {
          await res.text().catch(() => "");
          await sleep(2000 * attempt);
          continue;
        }
        throw await refused("openai-asr", res);
      }

      const parsed = parseObject(body);
      if (!parsed || !isOpenAiTranscription(parsed, mode)) {
        if (!malformedRetried) {
          malformedRetried = true;
          await sleep(1500);
          continue;
        }
        throw malformed("openai-asr", body, parsed);
      }
      const json = parsed as {
        text?: string;
        segments?: { start: number; end: number; text: string; avg_logprob?: number; no_speech_prob?: number; speaker?: string }[];
        logprobs?: { logprob: number }[];
      };

      if (mode === "verbose") {
        return (json.segments ?? [])
          // Whisper hallucinates on silence; a segment it is sure is not speech is dropped.
          .filter((s) => (s.no_speech_prob ?? 0) < 0.9)
          .map((s) => ({
            start_ms: chunk.offsetMs + Math.round(s.start * 1000),
            end_ms: chunk.offsetMs + Math.round(s.end * 1000),
            text: s.text,
            speaker_label: null,
            confidence: s.avg_logprob === undefined ? null : clamp01(Math.exp(s.avg_logprob)),
          }));
      }
      if (mode === "diarized") {
        return (json.segments ?? []).map((s) => ({
          start_ms: chunk.offsetMs + Math.round(s.start * 1000),
          end_ms: chunk.offsetMs + Math.round(s.end * 1000),
          text: s.text,
          speaker_label: keepSpeakers && s.speaker ? `S${String(s.speaker).replace(/^speaker[_\s-]*/i, "")}` : null,
          confidence: null,
        }));
      }
      const confidence = probabilityFromLogprobs((json.logprobs ?? []).map((l) => l.logprob));
      return spreadSentences(json.text ?? "", chunk.offsetMs, chunk.durationMs).map((s) => ({
        ...s,
        approximate_timing: true,
        speaker_label: null,
        confidence,
      }));
    }
  }

  return {
    name: `openai/${model}`,
    diarizes: mode === "diarized" || (contextual && !!env.deepgramApiKey),

    async transcribe(audio, options) {
      if (!env.asrApiKey) throw problem.notConfigured("Transcription (ASR_API_KEY)");
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      const vocabulary = prepareVocabulary(options.vocabulary, 60);
      // Whisper-style prompting: the recogniser continues in the style of the
      // prompt, so the terms are stated once as a list in the meeting's language.
      const prompt = vocabulary.length
        ? (options.language === "he" ? "מונחים ושמות בפגישה: " : "Terms and names in this meeting: ") + vocabulary.join(", ")
        : null;

      let chunks: AsrChunk[];
      if (options.slice) {
        chunks = [{ body: audio, mime: options.mime, ext: options.filename.split(".").pop() ?? "webm", offsetMs: 0, durationMs: 0 }];
      } else {
        try {
          chunks = await toAsrChunks(audio, {
            // Text-only models return no timestamps; short windows keep their
            // spread spans honest. The others take ten minutes a request.
            maxChunkSeconds: mode === "text" ? 60 : 600,
            format: "mp3",
            splitAtSilence: true,
          });
        } catch (err) {
          if (err instanceof MediaError) {
            if (err.code === "transcoder_missing") throw err;
            throw new AsrError(err.code === "media_empty" ? "media_empty" : "media_unreadable", err.message, false);
          }
          throw err;
        }
      }
      const keepSpeakers = mode === "diarized" && chunks.length === 1 && options.diarize !== false;

      const segments: AsrSegment[] = [];
      // Three windows in flight: fast enough for a two-hour meeting, polite to
      // a rate-limited endpoint.
      for (let i = 0; i < chunks.length; i += 3) {
        const batch = await Promise.all(
          chunks.slice(i, i + 3).map((c) => transcribeWindow(c, options, prompt, keepSpeakers)),
        );
        for (const part of batch) segments.push(...part);
      }

      let normalised = normaliseSegments(segments).sort((a, b) => a.start_ms - b.start_ms);
      if (normalised.length === 0) {
        // A readable container that yielded nothing is a silent capture, which
        // is a distinct and non-retryable outcome from a failed recogniser.
        throw new AsrError("media_empty", "Recogniser returned no speech.", false);
      }
      const duration = chunks.reduce((max, c) => Math.max(max, c.offsetMs + c.durationMs), normalised.at(-1)!.end_ms);
      // The final quality model supplies words, Nova supplies measured timing
      // and recording-wide speaker IDs. Never pay for this second pass in live.
      if (contextual && !options.slice && env.deepgramApiKey) {
        try {
          const reference = await deepgramAdapter(env.deepgramModel, true).transcribe(audio, options);
          normalised = alignQualityTranscript(normalised, reference.segments);
        } catch (err) {
          log.warn("final transcript timing unavailable", { code: err instanceof AsrError ? err.code : "timing_failed" });
        }
      }
      return {
        language: options.language,
        duration_seconds: Math.round(duration / 1000),
        segments: normalised,
        model: `openai/${model}`,
        diarized: (keepSpeakers || contextual) && normalised.some((s) => s.speaker_label !== null),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Deepgram batch recogniser. FR-ASR-011, FR-ASR-016
// ---------------------------------------------------------------------------
interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: number;
}

interface DeepgramResponse {
  metadata?: { duration?: number };
  results?: {
    utterances?: { start: number; end: number; confidence?: number; transcript?: string; speaker?: number; words?: DeepgramWord[] }[];
    channels?: { alternatives?: { transcript?: string; confidence?: number; words?: DeepgramWord[] }[] }[];
  };
}

/** A /v1/listen answer, as opposed to a body missing its results. */
function isDeepgramResponse(json: Record<string, unknown>): boolean {
  const results = json.results as Record<string, unknown> | null | undefined;
  return !!results && typeof results === "object" && (Array.isArray(results.channels) || Array.isArray(results.utterances));
}

function deepgramAdapter(model = env.deepgramModel, sentenceTiming = false): AsrAdapter {
  return {
    name: `deepgram/${model}`,
    diarizes: true,

    async transcribe(audio, options) {
      if (!env.deepgramApiKey) throw problem.notConfigured("Transcription (DEEPGRAM_API_KEY)");
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      const diarize = options.diarize !== false;

      const params = new URLSearchParams({
        model,
        language: options.language,
        // Nova-3's smart formatter turns Hebrew weekdays into ordinal digits
        // (יום חמישי → יום 5º), losing the deadline downstream. Keep its
        // recognised words, punctuation and paragraphs for Hebrew instead.
        smart_format: String(options.language !== "he"),
        punctuate: "true",
        utterances: "true",
        paragraphs: "true",
        diarize: String(diarize),
      });
      for (const term of prepareVocabulary(options.vocabulary, 100)) params.append("keyterm", term);

      // Three attempts for transport faults and transient statuses; one more
      // for a malformed success.
      const listen = async (): Promise<DeepgramResponse> => {
        let malformedRetried = false;
        for (let attempt = 1; ; attempt++) {
          let res: Response;
          let body = "";
          try {
            res = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
              method: "POST",
              headers: { authorization: `Token ${env.deepgramApiKey}`, "content-type": options.mime || "audio/flac" },
              body: new Uint8Array(audio),
              signal: AbortSignal.timeout(20 * 60_000),
            });
            if (res.ok) body = await res.text();
          } catch (err) {
            if (attempt < 3) {
              await sleep(2000 * attempt);
              continue;
            }
            throw unreachable("deepgram", err, attempt);
          }
          if (!res.ok) {
            if (transient(res.status) && attempt < 3) {
              await res.text().catch(() => "");
              await sleep(3000 * attempt);
              continue;
            }
            throw await refused("deepgram", res);
          }
          const parsed = parseObject(body);
          if (parsed && isDeepgramResponse(parsed)) return parsed as DeepgramResponse;
          if (!malformedRetried) {
            malformedRetried = true;
            await sleep(2000);
            continue;
          }
          throw malformed("deepgram", body, parsed);
        }
      };

      const json = await listen();

      let segments: AsrSegment[] = (json.results?.utterances ?? []).map((u) => ({
        start_ms: Math.round(u.start * 1000),
        end_ms: Math.round(u.end * 1000),
        text: u.transcript ?? (u.words ?? []).map((w) => w.punctuated_word ?? w.word ?? "").join(" "),
        speaker_label: diarize && typeof u.speaker === "number" ? `S${u.speaker + 1}` : null,
        confidence: typeof u.confidence === "number" ? clamp01(u.confidence) : null,
      }));

      if (!segments.length || sentenceTiming) {
        // No utterances block: rebuild from words, breaking at speaker changes and pauses.
        const words = json.results?.channels?.[0]?.alternatives?.[0]?.words ??
          (json.results?.utterances ?? []).flatMap(u => u.words ?? []);
        const built: AsrSegment[] = [];
        for (const w of words) {
          const label = diarize && typeof w.speaker === "number" ? `S${w.speaker + 1}` : null;
          const prev = built.at(-1);
          const token = w.punctuated_word ?? w.word ?? "";
          if (prev && prev.speaker_label === label && w.start * 1000 - prev.end_ms < 800 &&
              !(sentenceTiming && /[.!?؟…]$/u.test(prev.text))) {
            prev.text += ` ${token}`;
            prev.end_ms = Math.round(w.end * 1000);
          } else {
            built.push({
              start_ms: Math.round(w.start * 1000),
              end_ms: Math.round(w.end * 1000),
              text: token,
              speaker_label: label,
              confidence: typeof w.confidence === "number" ? clamp01(w.confidence) : null,
            });
          }
        }
        if (built.length) segments = built;
      }

      const normalised = normaliseSegments(segments);
      if (normalised.length === 0) throw new AsrError("media_empty", "Recogniser returned no speech.", false);
      return {
        language: options.language,
        duration_seconds: Math.round(json.metadata?.duration ?? normalised.at(-1)!.end_ms / 1000),
        segments: normalised,
        model: `deepgram/${model}`,
        diarized: diarize && normalised.some((s) => s.speaker_label !== null),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic stub. Produces plausibly-shaped Hebrew segments so the
// pipeline, the workspace and the citation gate can be exercised without an
// account. Selected only by USE_STUB_PROVIDERS.
// ---------------------------------------------------------------------------
function stubAdapter(): AsrAdapter {
  const LINES = [
    "תודה שהצטרפתם לפגישה, נתחיל בסקירה קצרה של הרבעון",
    "המספרים שהצגתם בשבוע שעבר לא תואמים למה שראינו במערכת",
    "אני חושב שכדאי שנבדוק את זה מול הצוות הטכני לפני שנחליט",
    "מבחינת התמחור, אנחנו צריכים תשובה עד סוף החודש",
    "אשלח סיכום למייל ונקבע פגישת המשך לשבוע הבא",
    "יש לנו עוד שאלה פתוחה לגבי ההטמעה מול המערכת הקיימת",
  ];

  return {
    name: "stub/asr-v2",
    diarizes: true,

    async transcribe(audio, options) {
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      const diarize = options.diarize !== false;
      const count = Math.max(3, Math.min(60, Math.round(audio.length / 40_000)));
      const segments: AsrSegment[] = Array.from({ length: count }, (_, i) => ({
        start_ms: i * 8000,
        end_ms: i * 8000 + 7600,
        text: normaliseForStorage(LINES[i % LINES.length]),
        speaker_label: diarize ? `S${(i % 3) + 1}` : null,
        confidence: 0.92,
      }));
      return { language: options.language, duration_seconds: count * 8, segments, model: "stub/asr-v2", diarized: diarize };
    },
  };
}

function adapterFor(provider: string): AsrAdapter | null {
  if (provider === "deepgram") return deepgramAdapter();
  if (provider === "openai") return openAiAdapter();
  return null;
}

/**
 * A recogniser Wiss already uses, with a model other than the configured one:
 * the bake-off's variants (diagnostics/engines.ts). Same request, mapping and
 * failure classes as production; only the model differs.
 */
export function recogniserWithModel(provider: "openai" | "deepgram", model: string): AsrAdapter {
  return provider === "deepgram" ? deepgramAdapter(model) : openAiAdapter(model);
}

let cached: AsrAdapter | null = null;
let liveCached: AsrAdapter | null = null;

/** The primary batch recogniser (ASR_BATCH_PROVIDER). */
export function asr(): AsrAdapter {
  if (cached) return cached;
  cached = env.useStubProviders ? stubAdapter() : (adapterFor(env.asrProvider) ?? openAiAdapter());
  return cached;
}

/** Short live meeting slices may use a lower-latency provider than batch ingest. */
export function liveAsr(): AsrAdapter {
  if (liveCached) return liveCached;
  liveCached = env.useStubProviders ? stubAdapter() : env.asrStreamProvider === "openai"
    ? openAiAdapter(env.asrStreamModel) : (adapterFor(env.asrStreamProvider) ?? openAiAdapter(env.asrStreamModel));
  return liveCached;
}

/**
 * §24's secondary recogniser, when one is configured and differs from the
 * primary. Null otherwise — the caller then lets the job's own retries ride.
 */
export function asrFallback(): AsrAdapter | null {
  if (env.useStubProviders) return null;
  const provider = env.asrFallbackProvider;
  if (!provider || provider === "none" || provider === env.asrProvider) return null;
  if (provider === "deepgram" && !env.deepgramApiKey) return null;
  if (provider === "openai" && !env.asrApiKey) return null;
  return adapterFor(provider);
}

/** True when the error means "try the other recogniser", not "the media is bad". */
export function isFallbackWorthy(err: unknown): boolean {
  if (err instanceof AsrError) return err.retryable || err.code === "asr_failed";
  if (err instanceof ProblemError) return err.code === "not_configured";
  return !(err instanceof MediaError);
}
