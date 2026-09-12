import "server-only";
import { withService, withWorkspace } from "../db";
import { QUEUES } from "../jobs";
import { BUCKETS, getObject, getVerified, objectKey, putObject } from "../storage";
import { MediaError, detectSilences, extractClip } from "../media";
import {
  EXPORT_LABELS,
  actionMeta,
  exportLang,
  renderDocx,
  sectionLabel,
  type ExportContent,
} from "../exportDocx";
import type { Handler, HandlerMap } from "./types";

/**
 * Exports and media derivatives. FR-MTG-002, FR-MTG-004, FR-MTG-007
 *
 *   export.run      TXT, SRT, WebVTT and DOCX of one meeting
 *   export.clip     a clip share's real excerpt, into the exports bucket
 *   media.silences  silence detection for skip-silence, cached once
 *
 * Split out of the former single workers.ts; the runner in ./index.ts merges
 * every module's handler map. See ./index.ts for the two rules that hold in
 * every handler (idempotent; every dead letter reaches a failure state).
 */

// ---------------------------------------------------------------------------
// Text formats. NFR-005: UTF-8 with a BOM (so Windows editors and subtitle
// tools read Hebrew as Hebrew), and a right-to-left mark opening every line
// that contains Hebrew, so a line starting with a Latin word or a number still
// lays out from the right.
// ---------------------------------------------------------------------------
const BOM = "﻿";
const RLM = "‏";

/** Opens a line containing Hebrew with an RLM. Pure. */
export function rtlLine(line: string): string {
  return /[֐-׿]/.test(line) && !line.startsWith(RLM) ? `${RLM}${line}` : line;
}

function clock(ms: number): string {
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function cueTime(ms: number, separator: "," | "."): string {
  const h = String(Math.floor(ms / 3_600_000)).padStart(2, "0");
  const m = String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0");
  return `${h}:${m}:${s}${separator}${String(ms % 1000).padStart(3, "0")}`;
}

function speakerOf(c: ExportContent, u: ExportContent["utterances"][number]): string {
  return u.speaker ?? u.speaker_label ?? EXPORT_LABELS[exportLang(c.language)].unknownSpeaker;
}

/** The summary, sections and action items as plain lines, in the export's language. */
function summaryLines(c: ExportContent): string[] {
  const L = EXPORT_LABELS[exportLang(c.language)];
  const out: string[] = [];
  if (c.summary) {
    out.push(L.overview, c.summary.overview, "");
    const lists: [string, { text: string; person?: string }[]][] = [
      [L.keyPoints, c.summary.key_points],
      [L.decisions, c.summary.decisions],
      [L.open, c.summary.open_questions],
      ...Object.entries(c.summary.sections ?? {}).map(
        ([key, items]) => [sectionLabel(c.language, key), items] as [string, { text: string; person?: string }[]],
      ),
    ];
    for (const [label, items] of lists) {
      if (!items?.length) continue;
      out.push(label, ...items.map((b) => `- ${b.person ? `${b.person}: ` : ""}${b.text}`), "");
    }
  }
  if (c.actions?.length) {
    out.push(L.actions, ...c.actions.map((a) => `- ${a.text} (${actionMeta(c.language, a)})`), "");
  }
  return out;
}

/** TXT: the whole meeting, summary first. Pure. */
export function renderTxt(c: ExportContent): string {
  const L = EXPORT_LABELS[exportLang(c.language)];
  const lines = [
    c.title,
    c.startedAt ? c.startedAt.toISOString().slice(0, 16).replace("T", " ") : "",
    c.participants?.length ? `${L.participants}: ${c.participants.join(", ")}` : "",
    "",
    ...summaryLines(c),
    "---",
    L.transcript,
    "",
    ...c.utterances.map((u) => `[${clock(u.start_ms)}] ${speakerOf(c, u)}: ${u.text}`),
  ];
  return `${BOM}${lines.map(rtlLine).join("\r\n")}\r\n`;
}

/**
 * SRT: subtitles under the speakers' names. The format has no comment or
 * metadata block, so the summary and action items are not in it — a cue would
 * put them on screen over the video. They are in every other format.
 */
export function renderSrt(c: ExportContent): string {
  const cues = c.utterances.map((u, i) =>
    [
      String(i + 1),
      `${cueTime(u.start_ms, ",")} --> ${cueTime(Math.max(u.end_ms ?? u.start_ms + 1000, u.start_ms + 1), ",")}`,
      rtlLine(`${speakerOf(c, u)}: ${u.text}`),
    ].join("\r\n"),
  );
  return `${BOM}${cues.join("\r\n\r\n")}\r\n`;
}

/** A NOTE block cannot contain "-->" or a blank line (WebVTT §4.1). */
function vttNote(lines: string[]): string {
  const body = lines
    .filter((l) => l.trim())
    .map((l) => rtlLine(l.replace(/-->/g, "→")))
    .join("\n");
  return body ? `NOTE\n${body}` : "";
}

function vttEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * WebVTT: cues carry the speaker as a voice span; the summary, sections and
 * action items ride in NOTE blocks, which players keep in the file and never
 * display. Pure.
 */
export function renderVtt(c: ExportContent): string {
  const notes: string[] = [vttNote([c.title])];
  let block: string[] = [];
  for (const line of summaryLines(c)) {
    if (line === "") {
      if (block.length) notes.push(vttNote(block));
      block = [];
    } else block.push(line);
  }
  if (block.length) notes.push(vttNote(block));

  const cues = c.utterances.map((u) =>
    [
      `${cueTime(u.start_ms, ".")} --> ${cueTime(Math.max(u.end_ms ?? u.start_ms + 1000, u.start_ms + 1), ".")}`,
      rtlLine(`<v ${vttEscape(speakerOf(c, u)).replace(/[\r\n]/g, " ")}>${vttEscape(u.text)}`),
    ].join("\n"),
  );
  return `${BOM}WEBVTT\n\n${[...notes.filter(Boolean), ...cues].join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// export.run
// ---------------------------------------------------------------------------

/** Everything an export prints, read on the service pool for one tenant's job. */
async function loadExportContent(workspaceId: string, sessionId: string): Promise<ExportContent> {
  // Tenant predicate: session_id and workspace_id on every statement.
  return withWorkspace(workspaceId, async (db) => {
    const session = await db.one<{
      title: string;
      started_at: Date | null;
      language: string;
      duration_seconds: number | null;
    }>(
      "select title, started_at, language, duration_seconds from app.sessions where id = $1 and workspace_id = $2",
      [sessionId, workspaceId],
    );
    const participants = await db.query<{ display_name: string }>(
      "select display_name from app.participants where session_id = $1 and workspace_id = $2 order by display_name",
      [sessionId, workspaceId],
    );
    // Renamed speakers, not diarization labels. FR-ASR-013
    const utterances = await db.query<{ speaker: string; start_ms: number; end_ms: number; text: string }>(
      `select coalesce(p.display_name, pl.display_name, u.speaker_label) as speaker,
              u.start_ms, u.end_ms, u.text
         from app.utterances u
         left join app.participants p on p.id = u.participant_id and p.workspace_id = $2
         left join app.participants pl on pl.session_id = u.session_id and pl.speaker_label = u.speaker_label
                                      and pl.workspace_id = $2
        where u.session_id = $1 and u.workspace_id = $2 order by u.seq`,
      [sessionId, workspaceId],
    );
    // The primary version (§10.5): an edited summary is what gets exported.
    const summary = await db.maybe<{
      overview: string;
      key_points: { text: string }[];
      decisions: { text: string }[];
      open_questions: { text: string }[];
      sections: Record<string, { text: string; person?: string }[]>;
    }>(
      `select overview, key_points, decisions, open_questions, sections from app.summaries
        where id = app.primary_summary_id($1) and session_id = $1 and workspace_id = $2`,
      [sessionId, workspaceId],
    );
    const actions = await db.query<{ text: string; owner: string | null; due_date: string | null; status: string }>(
      `select a.text, p.display_name as owner, to_char(a.due_date, 'YYYY-MM-DD') as due_date, a.status
         from app.action_items a
         left join app.participants p on p.id = a.owner_participant_id and p.workspace_id = $2
        where a.session_id = $1 and a.workspace_id = $2 and a.deleted_at is null
        order by a.created_at`,
      [sessionId, workspaceId],
    );
    return {
      title: session.title,
      startedAt: session.started_at,
      language: session.language,
      durationSeconds: session.duration_seconds,
      participants: participants.rows.map((p) => p.display_name),
      summary: summary
        ? {
            overview: summary.overview,
            key_points: summary.key_points ?? [],
            decisions: summary.decisions ?? [],
            open_questions: summary.open_questions ?? [],
            sections: summary.sections ?? {},
          }
        : null,
      actions: actions.rows,
      utterances: utterances.rows,
    };
  });
}

const runExport: Handler = async (payload) => {
  const exportId = payload.export_id as string;
  // Tenant predicate: the export id from the job payload.
  const record = await withService((db) =>
    db.maybe<{ session_id: string; workspace_id: string; format: string; status: string }>(
      "select session_id, workspace_id, format, status from app.exports where id = $1",
      [exportId],
    ),
  );
  if (!record || record.status === "ready") return { skipped: record?.status ?? "gone" };

  // PDF comes from the browser, via /meetings/:id/print — right-to-left layout
  // is a browser's strength and a PDF library's weakness. A PDF job is refused
  // by name, not answered with a text file under a .pdf label.
  if (record.format === "pdf") {
    // Tenant predicate: the export id from the job payload.
    await withService((db) =>
      db.query(
        `update app.exports set status = 'failed', error_code = 'use_print_view', completed_at = now()
          where id = $1`,
        [exportId],
      ),
    );
    return { export_id: exportId, refused: "pdf" };
  }

  const content = await loadExportContent(record.workspace_id, record.session_id);
  const file =
    record.format === "docx"
      ? {
          bytes: await renderDocx(content, clock),
          extension: "docx",
          mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        }
      : record.format === "srt"
        ? { bytes: Buffer.from(renderSrt(content), "utf8"), extension: "srt", mime: "application/x-subrip; charset=utf-8" }
        : record.format === "vtt"
          ? { bytes: Buffer.from(renderVtt(content), "utf8"), extension: "vtt", mime: "text/vtt; charset=utf-8" }
          : { bytes: Buffer.from(renderTxt(content), "utf8"), extension: "txt", mime: "text/plain; charset=utf-8" };

  const key = objectKey(record.workspace_id, record.session_id, `export-${exportId}`, file.extension);
  await putObject(BUCKETS.exports, key, file.bytes, file.mime);

  // Tenant predicate: the export id from the job payload.
  await withService((db) =>
    db.query(
      "update app.exports set status = 'ready', storage_key = $2, completed_at = now() where id = $1",
      [exportId, key],
    ),
  );
  return { export_id: exportId, bytes: file.bytes.length };
};

// ---------------------------------------------------------------------------
// Media for a derivative: the compressed playback copy when there is one (it
// is smaller and already carries video when the meeting had it), else the
// original, integrity-checked. §6.4
// ---------------------------------------------------------------------------
async function sourceMedia(row: {
  playback_key: string | null;
  media_key: string | null;
  media_sha256: string | null;
}): Promise<Buffer | null> {
  if (row.playback_key) return getObject(BUCKETS.playback, row.playback_key);
  if (row.media_key) return getVerified(BUCKETS.raw, row.media_key, row.media_sha256);
  return null;
}

// ---------------------------------------------------------------------------
// export.clip — FR-MTG-007
// ---------------------------------------------------------------------------
const renderClip: Handler = async (payload, job) => {
  const shareId = payload.share_id as string;
  // Tenant predicate: the share id from the payload, joined to its own session in its own workspace.
  const row = await withService((db) =>
    db.maybe<{
      id: string;
      session_id: string;
      workspace_id: string;
      range_start_ms: number | null;
      range_end_ms: number | null;
      clip_status: string | null;
      revoked_at: Date | null;
      media_key: string | null;
      playback_key: string | null;
      media_sha256: string | null;
      has_video: boolean;
      deleted_at: Date | null;
    }>(
      `select sh.id, sh.session_id, sh.workspace_id, sh.range_start_ms, sh.range_end_ms,
              sh.clip_status, sh.revoked_at, s.media_key, s.playback_key, s.media_sha256,
              s.has_video, s.deleted_at
         from app.session_shares sh
         join app.sessions s on s.id = sh.session_id and s.workspace_id = sh.workspace_id
        where sh.id = $1`,
      [shareId],
    ),
  );
  if (!row || row.revoked_at || row.deleted_at) return { skipped: "gone" };
  if (row.clip_status === "ready") return { skipped: "ready" };
  if (row.range_start_ms === null || row.range_end_ms === null) return { skipped: "not_a_clip" };

  const markFailed = (code: string) =>
    // Tenant predicate: the share id and its workspace.
    withService((db) =>
      db.query(
        "update app.session_shares set clip_status = 'failed', clip_error = $3 where id = $1 and workspace_id = $2",
        [row.id, row.workspace_id, code],
      ),
    );

  try {
    const media = await sourceMedia(row);
    if (!media) {
      await markFailed("media_unavailable");
      return { failed: "media_unavailable" };
    }
    const clip = await extractClip(media, row.range_start_ms, row.range_end_ms, { video: row.has_video });
    const key = objectKey(row.workspace_id, row.session_id, `clip-${row.id}`, clip.ext);
    await putObject(BUCKETS.exports, key, clip.body, clip.mime);
    // Tenant predicate: the share id and its workspace.
    await withService((db) =>
      db.query(
        `update app.session_shares
            set clip_status = 'ready', clip_key = $3, clip_mime = $4, clip_error = null
          where id = $1 and workspace_id = $2`,
        [row.id, row.workspace_id, key, clip.mime],
      ),
    );
    return { share_id: row.id, bytes: clip.body.length };
  } catch (err) {
    // A recording ffmpeg cannot read will not become readable on a retry.
    if (err instanceof MediaError) {
      await markFailed(err.code);
      return { failed: err.code };
    }
    if (job.attempts >= job.max_attempts) await markFailed("internal_error");
    throw err;
  }
};

// ---------------------------------------------------------------------------
// media.silences — FR-MTG-002
// ---------------------------------------------------------------------------
const computeSilences: Handler = async (payload, job) => {
  const sessionId = payload.session_id!;
  const workspaceId = payload.workspace_id!;
  // Tenant predicate: session id and workspace id from the payload.
  const row = await withService((db) =>
    db.maybe<{ media_key: string | null; playback_key: string | null; media_sha256: string | null }>(
      `select media_key, playback_key, media_sha256 from app.sessions
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [sessionId, workspaceId],
    ),
  );
  if (!row || (!row.media_key && !row.playback_key)) return { skipped: "no_media" };

  const save = (silences: { start_ms: number; end_ms: number }[] | null, error: string | null) =>
    // Tenant predicate: session id and workspace id from the payload.
    withService((db) =>
      db.query(
        `insert into app.session_media (session_id, workspace_id, source_sha256, silences, computed_at, error)
         values ($1, $2, $3, $4, case when $5::text is null then now() end, $5)
         on conflict (session_id) do update
           set source_sha256 = excluded.source_sha256, silences = excluded.silences,
               computed_at = excluded.computed_at, error = excluded.error`,
        [sessionId, workspaceId, row.media_sha256, JSON.stringify(silences ?? []), error],
      ),
    );

  try {
    const media = await sourceMedia(row);
    if (!media) return { skipped: "no_media" };
    // 1.5 s under −35 dB: long enough that skipping it never clips a word.
    const silences = await detectSilences(media, { noiseDb: -35, minSeconds: 1.5 });
    await save(silences, null);
    return { session_id: sessionId, silences: silences.length };
  } catch (err) {
    if (err instanceof MediaError) {
      await save(null, err.code);
      return { failed: err.code };
    }
    if (job.attempts >= job.max_attempts) await save(null, "internal_error");
    throw err;
  }
};

export const exportHandlers: HandlerMap = {
  [QUEUES.exportRun]: { run: runExport },
  [QUEUES.clipRender]: { run: renderClip },
  [QUEUES.mediaSilences]: { run: computeSilences },
};
