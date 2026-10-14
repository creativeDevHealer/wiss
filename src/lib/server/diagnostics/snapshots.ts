/**
 * What a captured run of Skribby live snapshots says about its segments. Pure.
 *
 * The question it answers: does the "connected" snapshot hold interim lines
 * that are later rewritten (so the live view should replace a line, not
 * append it), or final lines that are simply short? Each snapshot is the
 * meeting so far, so a segment is followed from the snapshot it first appears
 * in to the last one, and every change to its text, end or speaker is noted
 * with the time it arrived.
 *
 * A segment is identified by an id field when Skribby sends one, otherwise by
 * its start (to the 10 ms) and speaker index. An interim line whose start
 * moves when it is finalised then shows up as one segment removed and another
 * added, which `removed` counts.
 */

export interface CapturedSnapshot {
  seq: number;
  /** Arrival, epoch ms. */
  received_at: number;
  transcripts: unknown[];
}

interface Parsed {
  key: string;
  start: number | null;
  end: number | null;
  text: string;
  speaker: string | null;
  speakerName: string | null;
}

interface Track {
  key: string;
  firstSeq: number;
  firstAt: number;
  lastSeenSeq: number;
  lastChangeAt: number;
  versions: { at: number; text: string; end: number | null; speaker: string | null }[];
  changes: { at: number; kind: "grew" | "rewritten" | "end_moved" | "speaker_changed"; tail: boolean }[];
  removed: boolean;
  start: number | null;
}

const ID_FIELDS = ["id", "segment_id", "uuid", "transcript_id"];
/** Fields that would mark a segment interim or final, if Skribby sent any. */
const FLAG_FIELDS = ["is_final", "final", "isFinal", "is_partial", "partial", "type", "status", "stable"];

function str(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function parse(raw: unknown[]): { segments: Parsed[]; basis: "id" | "start+speaker" } {
  const objects = raw.filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v));
  const idField = ID_FIELDS.find((f) => objects.length > 0 && objects.every((o) => str(o[f]) !== null));
  const seen = new Map<string, number>();
  const segments = objects.map((o) => {
    const start = typeof o.start === "number" && Number.isFinite(o.start) ? o.start : null;
    const end = typeof o.end === "number" && Number.isFinite(o.end) ? o.end : null;
    const speaker = str(o.speaker);
    let key = idField
      ? `id:${str(o[idField])}`
      : `t:${start === null ? "?" : Math.round(start * 100)}|${speaker ?? ""}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    if (n) key = `${key}#${n}`;
    return {
      key,
      start,
      end,
      text: typeof o.transcript === "string" ? o.transcript : typeof o.text === "string" ? o.text : "",
      speaker,
      speakerName: typeof o.speaker_name === "string" ? o.speaker_name : null,
    };
  });
  return { segments, basis: idField ? "id" : "start+speaker" };
}

function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

export interface SnapshotAnalysis {
  snapshots: number;
  span_seconds: number;
  interval_seconds_median: number | null;
  identity_basis: "id" | "start+speaker";
  segments_last_snapshot: number;
  segments_tracked: number;
  /** Every key any segment carried, with how many segments of the last snapshot carry it. */
  fields: Record<string, number>;
  interim_flag_fields: string[];
  changes: {
    segments_changed: number;
    share_changed: number | null;
    total_changes: number;
    by_kind: Record<string, number>;
    /** Of the changes, how many hit the last segment of the snapshot then: a growing tail. */
    while_tail: number;
    removed: number;
    stable_after_ms: { p50: number | null; p90: number | null; max: number | null };
  };
  lengths: {
    words: Record<string, number>;
    share_two_words_or_fewer: number | null;
    chars: { p50: number | null; p90: number | null };
    duration_ms: { p50: number | null; p90: number | null };
    /** Consecutive lines by one speaker less than half a second apart: candidates for joining. */
    same_speaker_gap_under_500ms: number;
  };
  speakers: {
    distinct_indices: number;
    distinct_names: number;
    names: string[];
    share_without_speaker: number | null;
    share_generic_name: number | null;
  };
  verdict: string;
  examples: { kind: "changed" | "short_run"; start_s: number | null; lines: string[] }[];
}

export function analyseSnapshots(input: CapturedSnapshot[], options: { examples?: number } = {}): SnapshotAnalysis {
  const snapshots = [...input].sort((a, b) => a.seq - b.seq);
  const tracks = new Map<string, Track>();
  let basis: "id" | "start+speaker" = "start+speaker";
  const fieldsSeen = new Set<string>();
  let lastParsed: Parsed[] = [];

  for (const snap of snapshots) {
    const parsed = parse(snap.transcripts);
    basis = parsed.basis;
    for (const raw of snap.transcripts) {
      if (raw && typeof raw === "object") for (const k of Object.keys(raw as object)) fieldsSeen.add(k);
    }
    const present = new Set<string>();
    parsed.segments.forEach((s, index) => {
      present.add(s.key);
      const tail = index === parsed.segments.length - 1;
      const track = tracks.get(s.key);
      if (!track) {
        tracks.set(s.key, {
          key: s.key, firstSeq: snap.seq, firstAt: snap.received_at, lastSeenSeq: snap.seq, lastChangeAt: snap.received_at,
          versions: [{ at: snap.received_at, text: s.text, end: s.end, speaker: s.speakerName ?? s.speaker }],
          changes: [], removed: false, start: s.start,
        });
        return;
      }
      track.lastSeenSeq = snap.seq;
      track.removed = false;
      const last = track.versions[track.versions.length - 1];
      const speaker = s.speakerName ?? s.speaker;
      const kinds: Track["changes"][number]["kind"][] = [];
      if (s.text !== last.text) {
        kinds.push(s.text.trim().startsWith(last.text.trim().replace(/[.,?!…]+$/u, "")) ? "grew" : "rewritten");
      }
      if (s.end !== last.end) kinds.push("end_moved");
      if (speaker !== last.speaker) kinds.push("speaker_changed");
      if (kinds.length) {
        for (const kind of kinds) track.changes.push({ at: snap.received_at, kind, tail });
        track.versions.push({ at: snap.received_at, text: s.text, end: s.end, speaker });
        track.lastChangeAt = snap.received_at;
      }
    });
    for (const track of tracks.values()) if (!present.has(track.key) && track.lastSeenSeq < snap.seq) track.removed = true;
    lastParsed = parsed.segments;
  }

  const all = [...tracks.values()];
  const changed = all.filter((t) => t.changes.length > 0);
  const byKind: Record<string, number> = {};
  let whileTail = 0;
  for (const t of changed) {
    for (const c of t.changes) {
      byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
      if (c.tail) whileTail++;
    }
  }
  const stableAfter = changed.map((t) => t.lastChangeAt - t.firstAt);
  const removed = all.filter((t) => t.removed).length;

  const fields: Record<string, number> = {};
  const lastObjects = (snapshots.at(-1)?.transcripts ?? []).filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
  for (const key of fieldsSeen) fields[key] = lastObjects.filter((o) => key in o).length;

  // Lengths and speakers: the last snapshot, as the meeting ended up.
  const final = lastParsed.filter((s) => s.text.trim());
  const buckets: Record<string, number> = { "1": 0, "2-3": 0, "4-7": 0, "8-15": 0, "16+": 0 };
  for (const s of final) {
    const n = wordCount(s.text);
    buckets[n <= 1 ? "1" : n <= 3 ? "2-3" : n <= 7 ? "4-7" : n <= 15 ? "8-15" : "16+"]++;
  }
  let joinable = 0;
  const ordered = [...final].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1];
    const b = ordered[i];
    const who = (s: Parsed) => s.speakerName ?? s.speaker;
    if (who(a) === who(b) && a.end !== null && b.start !== null && b.start - a.end < 0.5) joinable++;
  }
  const names = [...new Set(final.map((s) => s.speakerName).filter((n): n is string => !!n))];
  const share = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 1000 : null);
  const intervals = snapshots.slice(1).map((s, i) => (s.received_at - snapshots[i].received_at) / 1000);

  let verdict: string;
  if (snapshots.length < 3) {
    verdict = "Too few snapshots to judge: capture a longer stretch of a meeting.";
  } else if (!changed.length && !removed) {
    verdict = "Append-only: no segment changed or disappeared after it first appeared. Short lines are final as sent; " +
      "joining them (same speaker, short gap) is a display decision, not a correction.";
  } else {
    const p90 = quantile(stableAfter, 0.9);
    verdict = `Interim segments: ${changed.length} of ${all.length} changed after first appearing` +
      `${removed ? ` and ${removed} disappeared` : ""}` +
      `${whileTail ? ` (${whileTail} of the changes while the segment was the last line)` : ""}; ` +
      `stable after ${p90 === null ? "?" : Math.round(p90 / 100) / 10} s at the 90th percentile. ` +
      "The live view should replace a segment by its identity rather than append.";
  }

  const examples: SnapshotAnalysis["examples"] = [];
  const max = options.examples ?? 5;
  for (const t of [...changed].sort((a, b) => b.versions.length - a.versions.length).slice(0, max)) {
    examples.push({
      kind: "changed",
      start_s: t.start,
      lines: t.versions.map((v) => `+${Math.round((v.at - t.firstAt) / 100) / 10}s ${v.speaker ?? "?"}: ${clip(v.text)}`),
    });
  }
  // Fill with runs of consecutive short lines, which is what the client sees.
  for (let i = 0; i < ordered.length && examples.length < max; i++) {
    if (wordCount(ordered[i].text) > 2) continue;
    const run = ordered.slice(Math.max(0, i - 1), i + 5);
    examples.push({
      kind: "short_run",
      start_s: run[0].start,
      lines: run.map((s) => `${s.start ?? "?"}–${s.end ?? "?"}s ${s.speakerName ?? s.speaker ?? "?"}: ${clip(s.text)}`),
    });
    i += 12;
  }

  return {
    snapshots: snapshots.length,
    span_seconds: snapshots.length ? Math.round((snapshots.at(-1)!.received_at - snapshots[0].received_at) / 1000) : 0,
    interval_seconds_median: quantile(intervals, 0.5),
    identity_basis: basis,
    segments_last_snapshot: lastParsed.length,
    segments_tracked: all.length,
    fields,
    interim_flag_fields: FLAG_FIELDS.filter((f) => fieldsSeen.has(f)),
    changes: {
      segments_changed: changed.length,
      share_changed: share(changed.length, all.length),
      total_changes: changed.reduce((n, t) => n + t.changes.length, 0),
      by_kind: byKind,
      while_tail: whileTail,
      removed,
      stable_after_ms: { p50: quantile(stableAfter, 0.5), p90: quantile(stableAfter, 0.9), max: stableAfter.length ? Math.max(...stableAfter) : null },
    },
    lengths: {
      words: buckets,
      share_two_words_or_fewer: share(final.filter((s) => wordCount(s.text) <= 2).length, final.length),
      chars: { p50: quantile(final.map((s) => s.text.length), 0.5), p90: quantile(final.map((s) => s.text.length), 0.9) },
      duration_ms: {
        p50: quantile(final.filter((s) => s.start !== null && s.end !== null).map((s) => Math.round((s.end! - s.start!) * 1000)), 0.5),
        p90: quantile(final.filter((s) => s.start !== null && s.end !== null).map((s) => Math.round((s.end! - s.start!) * 1000)), 0.9),
      },
      same_speaker_gap_under_500ms: joinable,
    },
    speakers: {
      distinct_indices: new Set(final.map((s) => s.speaker).filter((s) => s !== null)).size,
      distinct_names: names.length,
      names: names.slice(0, 10),
      share_without_speaker: share(final.filter((s) => s.speaker === null && !s.speakerName).length, final.length),
      share_generic_name: share(final.filter((s) => s.speakerName && /^speaker\s*\d+$/i.test(s.speakerName)).length, final.length),
    },
    verdict,
    examples,
  };
}
