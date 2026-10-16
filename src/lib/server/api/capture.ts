import "server-only";
import { readLiveFeed } from "../live-transcripts";
import { liveInsights } from "../../live-insights";
import { withUser, withServiceTx, type Db } from "../db";
import { route, readJson, field, clientIp } from "../http";
import { problem, ProblemError } from "../problem";
import { requireWriter, requireVerifiedEmail } from "../auth";
import { audit } from "../audit";
import { drainSoon, enqueue, idempotencyKey, QUEUES } from "../jobs";
import { hold as holdQuota, readPlan, readQuota, requireFeature, requireSeconds } from "../quota";
import { cancelSession, CANCELLABLE, estimateSeconds, readOwnedSession, type SessionRow } from "../sessions";
import { BUCKETS, objectKey, signUpload } from "../storage";
import { asr, AsrError } from "../adapters/asr";
import { bot } from "../adapters/bot";
import { capabilities, env } from "../env";
import { log } from "../log";
import { normaliseForStorage } from "../hebrew";
import { detectPlatform as platformOf, meetingKey, meetingKeyOfUrl, parseMeetingUrl, type MeetingTarget } from "../meetingLinks";
import { RECORDING_CONSENT_VERSION } from "../../recording-consent";
import { readWritable } from "./sessions";

/**
 * Capture endpoints. §8, §16.2
 *
 * The capture paths — bot dispatch, file upload, browser recording — create a
 * session here and converge on the one state machine in sessions.ts.
 *
 * Every path, before a session exists:
 *   - a verified email address (C3),
 *   - the account's accepted recording responsibility (FR-CAP-041),
 *   - the account's default transcription language unless the request names
 *     one (FR-ASR-001/002),
 *   - a quota hold in the same transaction as the session (§14.2).
 */

const LANGS = ["he", "en"] as const;
type Lang = (typeof LANGS)[number];

/**
 * The platform of a join URL, or null. Hostnames are matched exactly — see
 * meetingLinks.ts. Kept here because other modules import it from this path.
 */
export function detectPlatform(joinUrl: string): "zoom" | "meet" | "teams" | null {
  return platformOf(joinUrl);
}

async function defaultLanguage(db: Db, userId: string): Promise<Lang> {
  const row = await db.maybe<{ language: string }>(
    "select language::text as language from app.user_preferences where user_id = $1",
    [userId],
  );
  return row?.language === "en" ? "en" : "he";
}

/** FR-CAP-041: refuses capture until the account has accepted the current wording. */
async function requireRecordingConsent(db: Db, userId: string): Promise<void> {
  const row = await db.maybe<{ accepted: Date | null; version: string | null }>(
    `select recording_consent_accepted_at as accepted, recording_consent_version as version
       from app.users where id = $1`,
    [userId],
  );
  if (!row?.accepted || row.version !== RECORDING_CONSENT_VERSION) {
    throw problem.consentRequired(RECORDING_CONSENT_VERSION);
  }
}

/** C2: optional per-meeting assistant settings. */
function readAssistantOverride(body: Record<string, unknown>): Record<string, string> | null {
  const raw = body.assistant_override;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw problem.validation("assistant_override must be an object.", { field: "assistant_override" });
  }
  const source = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  const meetingType = field.optionalString(source, "meeting_type", { max: 60 });
  const objective = field.optionalString(source, "objective", { max: 1000 });
  const style = field.optionalString(source, "style", { max: 60 });
  if (meetingType) out.meeting_type = meetingType;
  if (objective) out.objective = objective;
  if (style) out.style = style;
  return Object.keys(out).length ? out : null;
}

/**
 * The caller's session that already has a bot on its way to, or in, this
 * meeting — a double click, a second tab, the link pasted again while the
 * calendar's bot is joining. One bot, not two (NFR-023).
 *
 * A session whose bot has finished or been asked to leave is not one: reusing
 * it made a second "send the bot" do nothing while nobody was recording. And
 * the same meeting arrives as many texts (a passcode, a regional Zoom host, a
 * calendar's copy of the link), so the comparison is by meeting, not by text.
 * Sessions keep no meeting key, so the owner's few live ones are read and
 * parsed here. Other accounts may still send their own bot to the meeting.
 */
export async function findLiveBotSession(
  db: Db,
  ownerUserId: string,
  target: MeetingTarget,
): Promise<{ id: string; status: string } | null> {
  const recent = await db.query<{ id: string; status: string; join_url: string | null }>(
    `select id, status, join_url from app.sessions
      where owner_user_id = $1 and source = 'bot'
        and deleted_at is null
        and status in ('scheduled','dispatching','joining','waiting_room','capturing')
        and provider_completed_at is null and leave_requested_at is null
        and created_at > now() - interval '6 hours'
      order by created_at desc limit 25`,
    [ownerUserId],
  );
  const key = meetingKey(target);
  const live = recent.rows.find((row) => meetingKeyOfUrl(row.join_url) === key);
  return live ? { id: live.id, status: live.status } : null;
}

// ---------------------------------------------------------------------------
// POST /sessions/dispatch — send a bot to a link. FR-CAP-010/011, FR-INT-016
//
// Link join is the universal fallback (FR-INT-016, §15.3): every plan may use
// it, bounded by quota. Only *calendar* auto-join is the `auto_join` feature.
// ---------------------------------------------------------------------------
export const POST_dispatch = route(
  async ({ principal, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const joinUrl = field.string(body, "join_url", { max: 2000 });

    const parsed = parseMeetingUrl(joinUrl);
    if (!parsed.ok) {
      throw problem.validation(
        parsed.code === "platform_unsupported"
          ? "That link is not a meeting URL we recognise."
          : "The link does not name a meeting that can be joined.",
        { field: "join_url", code: parsed.code },
      );
    }
    // Stored as parsed: with its scheme, out of any Safe Links or Teams
    // launcher wrapper, so one meeting is one link however it was pasted.
    const meetingUrl = parsed.target.meetingUrl;
    if (!capabilities().bots) throw problem.notConfigured("Meeting bots");
    if (!env.useStubProviders && env.botProvider === "browser" && parsed.target.platform !== "meet") {
      throw problem.validation("This recorder currently supports Google Meet only.", { field: "join_url", code: "platform_unsupported" });
    }
    await requireVerifiedEmail(principal);

    const title = field.optionalString(body, "title", { max: 300 }) ?? "";
    const override = readAssistantOverride(body);

    // What the caller is entitled to, read under RLS.
    const { plan, language, assistantEnabled } = await withUser(principal.userId, async (db) => {
      await requireRecordingConsent(db, principal.userId);
      const planRow = await readPlan(db, principal.planCode);
      return {
        plan: planRow,
        language: field.enum(body, "language", LANGS, await defaultLanguage(db, principal.userId)),
        // ADR-03: the live assistant is a cost control as much as a feature, so
        // it is on only where the plan pays for it.
        assistantEnabled: !!planRow.features?.assistant && field.bool(body, "assistant_enabled", true),
      };
    });

    // The session, its quota hold and the job that acts on it commit together
    // or not at all (jobs.ts) — and only the service pool may write jobs.queue:
    // 0007_rls.sql revokes the schema from wiss_api, because the API is not
    // meant to reach the queue on a user's connection. Writing the three on the
    // user pool is what made this endpoint 500 with "permission denied for
    // schema jobs"; they belong here, together, like every other enqueue in
    // this file.
    //
    // Tenant predicate: every row is written with the principal's own
    // workspace_id and owner_user_id, and the de-duplicating read is scoped to
    // owner_user_id = the caller.
    const session = await withServiceTx(async (db) => {
      const existing = await findLiveBotSession(db, principal.userId, parsed.target);
      if (existing) return { ...existing, reused: true };

      const row = await db.one<{ id: string; status: string }>(
        `insert into app.sessions
           (workspace_id, owner_user_id, title, source, platform, join_url, language,
            status, scheduled_at, assistant_enabled, assistant_override)
         values ($1,$2,$3,'bot',$4,$5,$6,'scheduled', now(), $7, $8)
         returning id, status`,
        [
          principal.workspaceId,
          principal.userId,
          title,
          parsed.target.platform,
          meetingUrl,
          language,
          assistantEnabled,
          override ? JSON.stringify(override) : null,
        ],
      );

      // The hold is written in the same transaction that creates the session,
      // under the per-workspace advisory lock. §14.2, §14.3
      await holdQuota(db, principal.workspaceId, row.id, estimateSeconds(null, null, plan.max_session_seconds));

      await enqueue(
        db,
        QUEUES.captureDispatch,
        { session_id: row.id, workspace_id: principal.workspaceId },
        { key: idempotencyKey(QUEUES.captureDispatch, [row.id]) },
      );
      return { ...row, reused: false };
    });

    // Send the bot now rather than at the next tick: the meeting is starting.
    // A reused session still waiting for its bot (the calendar's, say) is
    // hurried along the same way.
    if (session.status === "scheduled" || session.status === "dispatching") drainSoon([QUEUES.captureDispatch]);
    if (!session.reused) {
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "session.created",
        targetType: "session",
        targetId: session.id,
        ip: clientIp(request),
        metadata: { created_via: "dispatch", platform: parsed.target.platform },
      });
    }

    return { session_id: session.id, status: session.status, platform: parsed.target.platform, reused: session.reused };
  },
  { status: 201, idempotent: true },
);

// ---------------------------------------------------------------------------
// Uploads. §8.4, FR-CAP-030–034
//
// §6.3: media goes straight to the store with a signed PUT, keyed to a session
// created beforehand. It never transits the API service. The extension and
// size rules are enforced here, not only in the browser; the duration the
// browser estimated is checked against quota before any bytes move, and ingest
// re-checks the probed duration, which is the one that counts.
// ---------------------------------------------------------------------------
export const UPLOAD_EXTENSIONS = ["mp3", "wav", "webm", "m4a", "ogg", "mp4", "mov"] as const;
type UploadExt = (typeof UPLOAD_EXTENSIONS)[number];
const EXT_MIME: Record<UploadExt, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  webm: "audio/webm",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
};
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // FR-CAP-030

/** POST /sessions/upload/check {duration_seconds} — would this fit in the remaining quota? FR-CAP-033 */
export const POST_uploadCheck = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const seconds = field.int(body, "duration_seconds", { min: 0, max: 7 * 86_400 });
  return withUser(principal.userId, async (db) => {
    const state = await readQuota(db, principal.workspaceId);
    return {
      // A plan metered in meetings also needs a meeting left this month.
      ok: seconds <= state.remaining_seconds && (!state.meetings || state.meetings.remaining > 0),
      requested_seconds: seconds,
      remaining_seconds: state.remaining_seconds,
      meetings: state.meetings,
      period: state.period,
      topup_url: "/api/v1/billing/topup",
      billing_url: "/settings?tab=billing",
    };
  });
});

export const POST_upload = route(
  async ({ principal, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const filename = field.string(body, "filename", { max: 500 });
    const ext = (filename.includes(".") ? filename.split(".").pop()! : "").toLowerCase() as UploadExt;
    if (!UPLOAD_EXTENSIONS.includes(ext)) {
      throw problem.validation("This file type cannot be transcribed.", {
        field: "filename",
        code: "unsupported_extension",
        accepted: UPLOAD_EXTENSIONS,
      });
    }
    const bytes = field.int(body, "bytes", { min: 1, max: Number.MAX_SAFE_INTEGER });
    if (bytes > MAX_UPLOAD_BYTES) {
      throw new ProblemError("payload_too_large", "Files are limited to 500 MB.", { max_bytes: MAX_UPLOAD_BYTES });
    }
    const declared = (field.optionalString(body, "mime", { max: 200 }) ?? "").split(";")[0].trim().toLowerCase();
    if (declared && !/^(audio|video)\//.test(declared) && declared !== "application/octet-stream") {
      throw problem.validation("Only audio and video files can be transcribed.", { field: "mime" });
    }
    const contentType = /^(audio|video)\//.test(declared) ? declared : EXT_MIME[ext];
    const duration = field.int(body, "duration_seconds", {
      min: 0,
      max: 7 * 86_400,
      default: field.int(body, "duration_hint", { min: 0, max: 7 * 86_400, default: 0 }),
    });

    await requireVerifiedEmail(principal);

    const result = await withUser(principal.userId, async (db) => {
      await requireRecordingConsent(db, principal.userId);
      const plan = await readPlan(db, principal.planCode);
      const language = field.enum(body, "language", LANGS, await defaultLanguage(db, principal.userId));
      // FR-CAP-033: refused before a byte moves, with the top-up path.
      if (duration > 0) await requireSeconds(db, principal.workspaceId, duration);

      const row = await db.one<{ id: string }>(
        `insert into app.sessions
           (workspace_id, owner_user_id, title, source, platform, language, status, has_video)
         values ($1,$2,$3,'upload','other',$4,'scheduled',$5)
         returning id`,
        [
          principal.workspaceId,
          principal.userId,
          filename.replace(/\.[^.]+$/, "").slice(0, 300),
          language,
          ext === "mp4" || ext === "mov" || contentType.startsWith("video/"),
        ],
      );
      // Held at the estimate; settled against the probed duration once a
      // transcript exists. §14.2
      await holdQuota(
        db,
        principal.workspaceId,
        row.id,
        duration > 0 ? duration : estimateSeconds(null, null, plan.max_session_seconds),
      );
      return row;
    });

    // Audited once the row exists, before signing: a signing failure leaves the session behind.
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "session.created",
      targetType: "session",
      targetId: result.id,
      ip: clientIp(request),
      metadata: { created_via: "upload", extension: ext, bytes },
    });

    const key = objectKey(principal.workspaceId, result.id, "capture", ext);
    const upload = await signUpload(BUCKETS.raw, key, 3600);

    return {
      session_id: result.id,
      upload_url: upload.url,
      upload_headers: upload.token
        ? { authorization: `Bearer ${upload.token}`, "content-type": contentType }
        : { "content-type": contentType },
      storage_key: key,
      max_bytes: MAX_UPLOAD_BYTES,
    };
  },
  { status: 201, idempotent: true },
);

// ---------------------------------------------------------------------------
// Browser recording. §8.3, FR-CAP-020–024
//
// The recorder emits a chunk every five seconds. Each is written to the
// browser's IndexedDB first, then PUT to storage at (session_id, chunk_seq)
// through a URL from POST /sessions/:id/chunks, and deleted locally only once
// the store has it. Stop sends upload-complete with the chunk count; ingest
// concatenates the chunks (MediaRecorder timeslices of one recording
// concatenate into a valid file). A close that never arrives is finalised by
// the sweeper from whatever chunks exist — a short recording rather than none.
// ---------------------------------------------------------------------------
export const CHUNK_MS = 5000;
const CHUNK_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
};

/** Storage key of one browser chunk; ingest reads them back in order. */
export function chunkKey(workspaceId: string, sessionId: string, seq: number, mime: string | null): string {
  const ext = CHUNK_EXT[(mime ?? "audio/webm").split(";")[0].trim().toLowerCase()] ?? "webm";
  return objectKey(workspaceId, sessionId, `chunk-${String(seq).padStart(6, "0")}`, ext);
}

export const POST_record = route(
  async ({ principal, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const override = readAssistantOverride(body);
    await requireVerifiedEmail(principal);

    const result = await withUser(principal.userId, async (db) => {
      await requireRecordingConsent(db, principal.userId);
      const plan = await readPlan(db, principal.planCode);
      const language = field.enum(body, "language", LANGS, await defaultLanguage(db, principal.userId));
      const assistantEnabled = !!plan.features?.assistant && field.bool(body, "assistant_enabled", false);
      const row = await db.one<{ id: string }>(
        `insert into app.sessions
           (workspace_id, owner_user_id, title, source, platform, language, status,
            started_at, assistant_enabled, assistant_override)
         values ($1,$2,$3,'browser','other',$4,'capturing', now(), $5, $6)
         returning id`,
        [
          principal.workspaceId,
          principal.userId,
          field.optionalString(body, "title", { max: 300 }) ?? "",
          language,
          assistantEnabled,
          override ? JSON.stringify(override) : null,
        ],
      );
      await holdQuota(db, principal.workspaceId, row.id, estimateSeconds(null, null, plan.max_session_seconds));
      return { ...row, language, assistantEnabled };
    });

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "session.created",
      targetType: "session",
      targetId: result.id,
      ip: clientIp(request),
      metadata: { created_via: "record" },
    });

    return {
      session_id: result.id,
      status: "capturing",
      language: result.language,
      assistant_enabled: result.assistantEnabled,
      chunk_ms: CHUNK_MS,
    };
  },
  { status: 201, idempotent: true },
);

/**
 * POST /sessions/:id/chunks {seqs:[n…], mime} → signed PUT URLs, one per chunk.
 *
 * A duplicate upload after a retry lands on the same key, so it replaces
 * rather than appends. Recording the highest sequence signed and the time is
 * what lets the sweeper finalise a recording whose tab never came back.
 */
export const POST_chunks = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);
  const seqsRaw = body.seqs;
  if (!Array.isArray(seqsRaw) || seqsRaw.length === 0 || seqsRaw.length > 20) {
    throw problem.validation("seqs must list 1–20 chunk numbers.", { field: "seqs" });
  }
  const seqs = [...new Set(seqsRaw.map((s) => Number(s)))];
  if (seqs.some((s) => !Number.isInteger(s) || s < 0 || s >= 100_000)) {
    throw problem.validation("Chunk numbers are integers from 0.", { field: "seqs" });
  }
  const mime = (field.optionalString(body, "mime", { max: 100 }) ?? "audio/webm").split(";")[0].trim().toLowerCase();
  if (!CHUNK_EXT[mime]) throw problem.validation("Unsupported recording container.", { field: "mime" });

  const session = await withUser(principal.userId, (db) => readWritable(db, params.id));
  if (session.source !== "browser") throw problem.conflict("Chunks belong to a browser recording.");
  if (session.status !== "capturing") {
    throw problem.conflict("This recording is no longer accepting audio.", { status: session.status });
  }
  if (session.chunk_mime && session.chunk_mime !== mime) {
    // Chunks of two containers do not concatenate into one file.
    throw problem.validation("A recording's chunks must share one container.", { field: "mime" });
  }

  await withServiceTx((db) =>
    // Tenant predicate: the session id, authorised writable through RLS above.
    db.query(
      `update app.sessions
          set chunk_mime = coalesce(chunk_mime, $2),
              chunks_signed = greatest(chunks_signed, $3),
              last_chunk_at = now()
        where id = $1 and status = 'capturing'`,
      [session.id, mime, Math.max(...seqs) + 1],
    ),
  );

  const data = await Promise.all(
    seqs.map(async (seq) => {
      const key = chunkKey(session.workspace_id, session.id, seq, mime);
      const upload = await signUpload(BUCKETS.raw, key, 3600);
      return {
        seq,
        upload_url: upload.url,
        upload_headers: upload.token
          ? { authorization: `Bearer ${upload.token}`, "content-type": mime }
          : { "content-type": mime },
        storage_key: key,
      };
    }),
  );
  return { data };
});

// ---------------------------------------------------------------------------
// POST /sessions/:id/upload-complete — the durability boundary
//
// The moment media becomes durable, and therefore the moment principle 1 is
// satisfied. Everything after this is re-runnable from stored media. The probe
// (true duration, audio present, quota) happens at ingest, on the worker, not
// on the request path: reading a 500 MB object here would hold a request open
// for minutes.
// ---------------------------------------------------------------------------
export const POST_uploadComplete = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
  const sessionId = params.id;

  const session = await withUser(principal.userId, (db) => readWritable(db, sessionId));

  // Browser recording: the close, with the number of chunks the client sent.
  if (session.source === "browser" && body.chunk_count !== undefined) {
    const chunkCount = field.int(body, "chunk_count", { min: 1, max: 100_000 });
    const moved = await withServiceTx(async (db) => {
      // Tenant predicate: the session id, already resolved through RLS above. §5.3
      const row = await db.maybe(
        `update app.sessions
            set chunk_count = $2, status = 'captured', status_changed_at = now(), sweep_count = 0,
                ended_at = coalesce(ended_at, now())
          where id = $1 and status = 'capturing'
          returning id`,
        [sessionId, chunkCount],
      );
      if (row) {
        await enqueue(
          db,
          QUEUES.ingestFinalise,
          { session_id: sessionId, workspace_id: session.workspace_id },
          { key: idempotencyKey(QUEUES.ingestFinalise, [sessionId, "chunks", chunkCount]) },
        );
      }
      return !!row;
    });
    return { session_id: sessionId, status: moved ? "captured" : session.status };
  }

  const storageKey =
    field.optionalString(body, "storage_key", { max: 500 }) ??
    objectKey(session.workspace_id, sessionId, "capture", session.source === "browser" ? "webm" : "bin");
  // Only this session's own objects. A key under another prefix would point
  // the session at someone else's recording — possibly another tenant's — and
  // transcribe it into this workspace.
  if (!storageKey.startsWith(`${session.workspace_id}/${sessionId}/`) || storageKey.includes("..")) {
    throw problem.validation("storage_key does not belong to this session.", { field: "storage_key" });
  }

  const moved = await withServiceTx(async (db) => {
    // Tenant predicate: the session id, already resolved through RLS above. §5.3
    const row = await db.maybe(
      `update app.sessions
          set media_key = $2, status = 'captured', status_changed_at = now(), sweep_count = 0,
              ended_at = coalesce(ended_at, now())
        where id = $1 and status in ('scheduled','capturing')
        returning id`,
      [sessionId, storageKey],
    );
    if (row) {
      await enqueue(
        db,
        QUEUES.ingestFinalise,
        { session_id: sessionId, workspace_id: session.workspace_id },
        { key: idempotencyKey(QUEUES.ingestFinalise, [sessionId, storageKey]) },
      );
    }
    return !!row;
  });

  return { session_id: sessionId, status: moved ? "captured" : session.status };
});

// ---------------------------------------------------------------------------
// Live transcript. FR-CAP-023, FR-RTA-001, contract C1
//
// POST: a short, self-contained audio slice from the browser recorder
// (useLiveTranscript); the answer is its text, shifted to the recording's
// clock. GET: the recent live segments — the bot provider's running transcript
// for a bot session, the browser's recent slices for a browser session.
//
// Browser/polled previews are cached in memory. MeetStream pushes committed
// phrases to the database so separate serverless instances share the feed.
// ---------------------------------------------------------------------------
interface LiveSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
}

const liveHolder = globalThis as {
  __wissLive?: Map<string, { at: number; segments: LiveSegment[] }>;
  __wissBotLive?: Map<string, { at: number; segments: LiveSegment[] }>;
};
const browserLive = (liveHolder.__wissLive ??= new Map());
const botLive = (liveHolder.__wissBotLive ??= new Map());
const LIVE_KEEP = 400;
const LIVE_HISTORY_KEEP = 100_000;
const LIVE_TTL_MS = 3 * 3600_000;

function prune(store: Map<string, { at: number }>) {
  if (store.size < 200) return;
  const cutoff = Date.now() - LIVE_TTL_MS;
  for (const [key, value] of store) if (value.at < cutoff) store.delete(key);
}

function rememberBrowserSegments(sessionId: string, segments: LiveSegment[]) {
  const entry = browserLive.get(sessionId) ?? { at: Date.now(), segments: [] };
  entry.segments = [...entry.segments, ...segments].sort((a, b) => a.start_ms - b.start_ms).slice(-LIVE_HISTORY_KEEP);
  entry.at = Date.now();
  browserLive.set(sessionId, entry);
  prune(browserLive);
}

/** The bot's running transcript, cached for a few seconds so several viewers cost one provider call. */
async function botSegments(session: SessionRow): Promise<LiveSegment[]> {
  if (!bot(session.external_bot_id).supportsLiveTranscript) return [];
  const cached = botLive.get(session.id);
  if (cached && Date.now() - cached.at < 3000) return cached.segments;
  try {
    const transcript = await bot(session.external_bot_id).transcript(session.external_bot_id!);
    const segments = transcript.segments.slice(-LIVE_HISTORY_KEEP).map((s) => ({
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      text: normaliseForStorage(s.text),
      speaker: s.speaker,
    }));
    botLive.set(session.id, { at: Date.now(), segments });
    prune(botLive);
    return segments;
  } catch (err) {
    // A provider hiccup costs a poll, not an error on screen mid-meeting.
    console.warn(`[live] ${session.id}:`, (err as Error).message);
    return cached?.segments ?? [];
  }
}

export const GET_live = route(async ({ principal, params, url }) => {
  const raw = Number(url.searchParams.get("after_ms") ?? 0);
  const after = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const includeInsights = url.searchParams.get("insights") === "1";
  const session = await withUser(principal.userId, (db) => readOwnedSession(db, params.id, principal.userId));

  if (session.source === "bot" && session.live_transcript_enabled) {
    const feed = await withUser(principal.userId, db => readLiveFeed(db, session, includeInsights));
    // A bounded snapshot includes late, out-of-order phrases and corrections;
    // a timestamp watermark would permanently skip those updates.
    return { status: session.status, source: session.source, live_available: true, replace: true, ...feed };
  }

  let segments: LiveSegment[] = [];
  if (session.source === "bot") {
    if (session.external_bot_id && ["joining", "waiting_room", "capturing"].includes(session.status)) {
      segments = await botSegments(session);
    } else {
      segments = botLive.get(session.id)?.segments ?? [];
    }
  } else if (session.source === "browser") {
    segments = browserLive.get(session.id)?.segments ?? [];
  }
  return {
    status: session.status,
    source: session.source,
    live_available: session.source !== "bot" || bot(session.external_bot_id).supportsLiveTranscript,
    segments: segments.filter((s) => s.end_ms > after).slice(-LIVE_KEEP),
    ...(includeInsights ? { insights: liveInsights(segments, session) } : {}),
  };
});

const LIVE_SLICE_MAX_BYTES = 3 * 1024 * 1024;

export const POST_live = route(
  async ({ principal, params, request, url }) => {
    requireWriter(principal);
    const mime = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!/^audio\/(webm|mp4|ogg|wav|mpeg)$/.test(mime)) {
      throw problem.validation("The body must be an audio slice.", { field: "content-type" });
    }
    const offset = Number(url.searchParams.get("offset_ms") ?? 0);
    const offsetMs = Number.isFinite(offset) ? Math.max(0, Math.min(Math.round(offset), 24 * 3600 * 1000)) : 0;

    const session = await withUser(principal.userId, async (db) => {
      const row = await readWritable(db, params.id);
      if (row.source !== "browser" || row.status !== "capturing") {
        throw problem.conflict("A live transcript is for a browser recording in progress.", { status: row.status });
      }
      await requireFeature(db, principal.planCode, "live_interim");
      return row;
    });

    const audio = Buffer.from(await request.arrayBuffer());
    if (audio.length === 0) return { segments: [] };
    if (audio.length > LIVE_SLICE_MAX_BYTES) {
      throw problem.validation("A live slice is at most 3 MB.", { field: "body" });
    }

    try {
      const result = await asr().transcribe(audio, {
        language: session.language,
        filename: `live.${mime.split("/")[1]}`,
        mime,
        slice: true,
        diarize: false,
      });
      const segments: LiveSegment[] = result.segments.map((s) => ({
        start_ms: offsetMs + s.start_ms,
        end_ms: offsetMs + Math.max(s.end_ms, s.start_ms),
        text: s.text,
        speaker: null,
      }));
      rememberBrowserSegments(session.id, segments);
      return { segments };
    } catch (err) {
      // An unreadable or silent slice costs one line of preview, not an error
      // on screen in the middle of a meeting.
      if (err instanceof AsrError) return { segments: [] };
      throw err;
    }
  },
  { rateLimit: { limit: 30, windowSeconds: 60 } },
);

// ---------------------------------------------------------------------------
// POST /sessions/:id/cancel — stop a bot. FR-CAP-003
//
// Before it is in the meeting: cancel the session and tell the bot to leave;
// the hold is given back. Once it is recording: ask it to leave now — the
// recording up to that point is kept and processed as usual.
// ---------------------------------------------------------------------------
export const POST_cancel = route(
  async ({ principal, params }) => {
    requireWriter(principal);
    const session = await withUser(principal.userId, (db) => readWritable(db, params.id));
    if (session.source !== "bot") throw problem.conflict("Only a meeting bot can be cancelled.");

    if (CANCELLABLE.includes(session.status)) {
      const row = await cancelSession(session.id, { reason: "user", actorUserId: principal.userId });
      if (row && session.calendar_event_id) {
        // Tenant predicate: the event is the session's own and the caller its owner.
        await withServiceTx((db) =>
          db.query(
            `update app.calendar_events set join_cancelled_at = coalesce(join_cancelled_at, now()), join_forced = false
              where id = $1 and user_id = $2 and workspace_id = $3`,
            [session.calendar_event_id, session.owner_user_id, session.workspace_id],
          ),
        );
      }
      return { session_id: session.id, status: row ? "cancelled" : session.status };
    }

    if (session.status === "capturing" && session.external_bot_id) {
      log.info("bot leave requested", { session_id: session.id, reason: "user_stop" });
      await bot(session.external_bot_id).leave(session.external_bot_id);
      // Tenant predicate: the session id, authorised writable through RLS above.
      await withServiceTx((db) =>
        db.query(
          "update app.sessions set leave_requested_at = coalesce(leave_requested_at, now()) where id = $1",
          [session.id],
        ),
      );
      return { session_id: session.id, status: "capturing", leaving: true };
    }

    throw problem.conflict("The bot can no longer be stopped for this meeting.", { status: session.status });
  },
  { idempotent: true },
);

// ---------------------------------------------------------------------------
// Recording consent. FR-CAP-041
// ---------------------------------------------------------------------------
export const GET_consent = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ accepted_at: Date | null; version: string | null }>(
      `select recording_consent_accepted_at as accepted_at, recording_consent_version as version
         from app.users where id = $1`,
      [principal.userId],
    );
    return {
      accepted: !!row?.accepted_at && row.version === RECORDING_CONSENT_VERSION,
      accepted_at: row?.accepted_at ?? null,
      version: row?.version ?? null,
      current_version: RECORDING_CONSENT_VERSION,
    };
  }),
);

export const POST_consent = route(
  async ({ principal, request }) => {
    const body = await readJson(request);
    const version = field.string(body, "version", { max: 40 });
    if (version !== RECORDING_CONSENT_VERSION) {
      throw problem.validation("That consent wording is out of date; reload and accept the current one.", {
        field: "version",
        current_version: RECORDING_CONSENT_VERSION,
      });
    }
    if (body.accepted !== true) throw problem.validation("Acceptance must be explicit.", { field: "accepted" });

    const row = await withUser(principal.userId, (db) =>
      db.one<{ accepted_at: Date }>(
        `update app.users
            set recording_consent_accepted_at = now(), recording_consent_version = $2
          where id = $1
          returning recording_consent_accepted_at as accepted_at`,
        [principal.userId, version],
      ),
    );
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "capture.consent_accepted",
      targetType: "user",
      targetId: principal.userId,
      ip: clientIp(request),
      userAgent: request.headers.get("user-agent"),
      metadata: { version },
    });
    return { accepted: true, accepted_at: row.accepted_at, version };
  },
  { idempotent: true },
);
