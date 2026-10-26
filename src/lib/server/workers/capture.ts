import "server-only";
import { withService, withServiceTx } from "../db";
import { enqueue, enqueueNow, idempotencyKey, QUEUES } from "../jobs";
import { failSession, transition, type SessionRow } from "../sessions";
import { availableForSession, botCaptureBudget } from "../quota";
import { BUCKETS, copyObject, getObject, getVerified, hashObject, objectLocation, ObjectTooLargeError, objectKey, putObject, putObjectStream, removeObjects } from "../storage";
import { bot, botDisplayNameFor, BotError, type BotState, type RecordingFetch } from "../adapters/bot";
import { looksLikeBot } from "../adapters/attendee";
import { MediaError, processForIngest, processForIngestAt, type Encoded, type MediaProbe, type SourcePlayback } from "../media";
import { notify } from "../notify";
import { env } from "../env";
import { log } from "../log";
import { readLiveSnapshot } from "../live-transcripts";
import { ownerZoomToken } from "../zoom-tokens";
import { sha256 } from "../crypto";
import { hasCurrentRecordingConsent, RECORDING_CONSENT_VERSION } from "@/lib/recording-consent";
import { ProblemError, type FailureCode } from "../problem";
import { chunkKey, MAX_UPLOAD_BYTES } from "../api/capture";
import type { Handler, HandlerMap } from "./types";

/**
 * Capture: bot dispatch, bot status, the recording grace window, and ingest —
 * the durability boundary. §7, §8
 *
 * Two paths report what the bot is doing, and both end in applyBotState():
 *   capture.bot_event   a signed provider webhook (the fast path, §15.4);
 *   capture_scan        a poll every 30 s (the fallback when a webhook is lost).
 * The scan also asks who is still in the meeting, and capture.empty_check
 * removes a bot left alone past BOT_EMPTY_LEAVE_SECONDS.
 * Neither trusts the event itself for state: both ask the provider for the
 * meeting's current status and apply it with guarded transitions, so a late or
 * duplicated event is a no-op rather than a regression (§7.1, [ADR-08]).
 */

type SessionWithPlan = SessionRow & {
  plan_cap: number;
  features: Record<string, boolean> | null;
  owner_display_name?: string | null;
};

const IN_MEETING = ["joining", "waiting_room", "capturing"] as const;
/** Ingest reads a recording into memory only below this; above it, from storage. */
const IN_MEMORY_MEDIA_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// capture.dispatch — send a bot to a meeting. §8.2
// ---------------------------------------------------------------------------
const dispatchBot: Handler = async (payload) => {
  const sessionId = payload.session_id!;

  const session = await withService((db) =>
    // Tenant predicate: the primary key. §5.3 rule 3.
    db.maybe<SessionWithPlan & { recording_consent_accepted_at: Date | null; recording_consent_version: string | null }>(
      `select s.*, p.max_session_seconds as plan_cap, p.features, u.display_name as owner_display_name,
              u.recording_consent_accepted_at, u.recording_consent_version
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
         join app.users u on u.id = s.owner_user_id
        where s.id = $1`, [sessionId]),
  );
  if (!session) return { skipped: "session_gone" };
  if (session.status !== "scheduled" && session.status !== "dispatching") {
    // Someone else moved it — cancelled, or already joining. Never re-dispatch
    // a session past dispatching: that is how a meeting gets two bots.
    return { skipped: session.status };
  }
  if (!session.join_url) {
    log.error("bot dispatch refused", { session_id: sessionId, failure_code: "invalid_join_url", detail: "bot session without a join url" });
    await failSession(sessionId, "invalid_join_url", "bot session without a join url");
    return { failed: "invalid_join_url" };
  }

  if (session.status === "scheduled") {
    // Tenant predicate: the session's primary key from the job payload.
    const moved = await withServiceTx((db) => transition(db, sessionId, "scheduled", "dispatching"));
    if (!moved) return { skipped: "moved" };
  }

  // Missing consent is an actionable setup issue, not an exhausted quota.
  if (!hasCurrentRecordingConsent(session.recording_consent_accepted_at, session.recording_consent_version)) {
    await failSession(sessionId, "consent_required", "Recording consent must be accepted before a bot can join.");
    return { failed: "consent_required" };
  }

  // Tenant predicate: job sessionId, its workspace, and its active owner membership.
  const budget = await withServiceTx(async (db) => {
    // A revoked membership, removed owner, or deleted workspace cannot dispatch.
    const allowed = await db.maybe(`select s.id from app.sessions s
      join app.users u on u.id = s.owner_user_id and u.deleted_at is null
      join app.workspaces w on w.id = s.workspace_id and w.deleted_at is null
      join app.plans p on p.code = w.plan_code
      join app.memberships m on m.user_id = u.id and m.workspace_id = w.id
        and m.accepted_at is not null and m.revoked_at is null and m.role <> 'viewer'
      where s.id = $1 and s.deleted_at is null
        and u.recording_consent_accepted_at is not null and u.recording_consent_version = $2
        and (s.calendar_event_id is null or coalesce((p.features->>'auto_join')::boolean,false))`, [sessionId, RECORDING_CONSENT_VERSION]);
    if (!allowed) return 0;
    const seconds = await botCaptureBudget(db, session.workspace_id, sessionId, session.plan_cap);
    if (seconds > 0) await db.query('update app.sessions set capture_budget_seconds = $2 where id = $1', [sessionId, seconds]);
    return seconds;
  });
  if (budget < 60) {
    await failSession(sessionId, "quota_exceeded", "No available recording quota or active membership.");
    return { failed: "quota_exceeded" };
  }

  // Set by a user's retry (retrySession); the job's own retries keep it.
  const attempt = Number.isSafeInteger(payload.dispatch_attempt) && (payload.dispatch_attempt as number) > 0
    ? (payload.dispatch_attempt as number)
    : null;

  let dispatched;
  try {
    // A retry after a timeout reaches the provider again; its 409 is adopted
    // in the adapter, so the retry finds the bot the first attempt created.
    dispatched = await bot().dispatch({
      joinUrl: session.join_url,
      displayName: botDisplayNameFor(session.owner_display_name),
      sessionId,
      language: session.language,
      joinMessage: await joinMessageForSession(session),
      recordVideo: !!session.features?.video,
      maxDurationSeconds: budget,
      // A calendar meeting's start; a link sent by hand joins at once.
      startsAt: session.calendar_event_id && session.scheduled_at ? new Date(session.scheduled_at).toISOString() : null,
      attempt,
      // Asked for only by a provider that signs a bot in to a Zoom meeting refusing guests.
      ownerZoomToken: (type) => ownerZoomToken(session.owner_user_id, type, sessionId),
    });
  } catch (err) {
    if (err instanceof BotError && !err.retryable) {
      // The link is wrong, or the platform is unsupported: retrying cannot
      // change either, so fail now rather than burning the budget while the
      // meeting runs without us. No dead letter follows, so this is the only
      // record outside the session row.
      log.error("bot dispatch refused", { session_id: sessionId, failure_code: err.failureCode, detail: err.message });
      await failSession(sessionId, err.failureCode, err.message);
      return { failed: err.failureCode };
    }
    if (err instanceof ProblemError && err.code === "not_configured") {
      log.error("bot dispatch refused", { session_id: sessionId, failure_code: "internal_error", detail: err.message });
      await failSession(sessionId, "internal_error", "meeting bots are not configured in this deployment");
      return { failed: "not_configured" };
    }
    throw err; // retried; the dead letter maps to dispatch_timeout
  }

  // Tenant predicate: the session's primary key from the job payload.
  const joined = await withServiceTx((db) =>
    transition(db, sessionId, "dispatching", "joining", {
      external_bot_id: dispatched.externalBotId,
      live_transcript_enabled: dispatched.liveTranscriptEnabled ?? false,
    }),
  );
  if (!joined) {
    // Cancelled while the request was in flight. The bot must not stay behind.
    log.info("bot leave requested", { session_id: sessionId, reason: "cancelled_during_dispatch" });
    await bot(dispatched.externalBotId).leave(dispatched.externalBotId).catch(() => {});
    return { skipped: "cancelled_during_dispatch" };
  }
  return { external_bot_id: dispatched.externalBotId, adopted: dispatched.adopted };
};

// ---------------------------------------------------------------------------
// Applying the provider's state
// ---------------------------------------------------------------------------

/** A public chat link is a destination, never an authorization token. */
export function botJoinMessage(input: {
  sessionId: string;
  language: "he" | "en";
  appUrl: string;
  assistantEnabled: boolean;
  ownerName?: string | null;
}): string | null {
  try {
    const name = input.ownerName?.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    const owner = name || (input.language === "en" ? "the meeting owner" : "בעל הפגישה");
    const path = input.assistantEnabled
      ? `/live/${encodeURIComponent(input.sessionId)}/float`
      : `/meetings/${encodeURIComponent(input.sessionId)}`;
    const url = new URL(path, input.appUrl);
    // Local development URLs are not reachable by meeting participants.
    if (url.protocol === "https:" && !url.username && !url.password) {
      // Keep the link last and on the same line: Teams can strip line breaks.
      if (!input.assistantEnabled) return input.language === "en"
        ? `Meeting page for ${owner} (account owner only): ${url.href}`
        : `עמוד הפגישה של ${owner} (גישה אישית בלבד): ${url.href}`;
      return input.language === "en"
        ? `Live assistant for ${owner} (account owner only): ${url.href}`
        : `העוזר בזמן אמת של ${owner} (גישה אישית בלבד): ${url.href}`;
    }
  } catch { /* A bad APP_URL must not interrupt the recording. */ }
  return null;
}

async function joinMessageForSession(session: SessionRow): Promise<string | null> {
  // Use the owner's interface language, Hebrew by default, not the transcript language.
  const pref = await withService((db) =>
    // Tenant predicate: only the session owner's preferences.
    db.maybe<{ ui_locale: string | null; features: Record<string, boolean> | null; display_name: string | null }>(
      `select u.ui_locale, p.features, u.display_name from app.users u
       join app.workspaces w on w.id = $2 and w.deleted_at is null
       join app.plans p on p.code = w.plan_code
       where u.id = $1 and u.deleted_at is null`,
      [session.owner_user_id, session.workspace_id],
    ),
  );
  return botJoinMessage({
    sessionId: session.id,
    ownerName: pref?.display_name,
    language: pref?.ui_locale === "en" ? "en" : "he",
    appUrl: env.appUrl,
    assistantEnabled: !!session.assistant_enabled && !!pref?.features?.assistant,
  });
}

/** Admission and chat readiness are separate; retry chat without retrying capture. */
const announceJoin: Handler = async (payload) => {
  const session = await withService(db =>
    // Tenant predicate: the session id and workspace recorded by the admission transaction.
    db.maybe<SessionRow>(
      "select * from app.sessions where id = $1 and workspace_id = $2 and deleted_at is null",
      [payload.session_id, payload.workspace_id],
    ),
  );
  if (!session || session.status !== "capturing" || session.leave_requested_at) return { skipped: "not_capturing" };
  const adapter = bot(session.external_bot_id);
  if (!adapter.supportsAnnounce || !session.external_bot_id) return { skipped: "unsupported" };
  const state = await adapter.status(session.external_bot_id);
  if (state.state === "done" || state.state === "failed" || (state.state === "capturing" && state.ending)) {
    return { skipped: "meeting_ended" };
  }
  if (state.state !== "capturing") throw new Error("meeting chat is not ready");
  const text = await joinMessageForSession(session);
  if (!text) return { skipped: "no_public_link" };
  // Match the session's link even if the provider reformats the surrounding notice.
  const destination = text.match(/https:\/\/\S+$/)?.[0] ?? text;
  const observed = await adapter.hasChatMessage?.(session.external_bot_id, destination);
  const fields = { session_id: session.id, provider: adapter.name };
  if (observed === true) {
    log.info("bot join announcement", { ...fields, announcement: "observed" });
    return { announcement: "observed" };
  }
  // The provider posted the invitation itself on admission (dispatch passed it
  // as the join message). Only a chat log that shows it missing justifies a
  // second send: sending whenever the log was unavailable posted it twice in
  // almost every meeting.
  if (state.joinMessageConfigured && observed !== false) {
    log.info("bot join announcement", { ...fields, announcement: "native_assumed" });
    return { announcement: "native_assumed" };
  }
  const history = observed === false ? "missing" : observed === null ? "unavailable" : "unsupported";
  const result = await adapter.announce(session.external_bot_id, text);
  if (result.sent) {
    log.info("bot join announcement", { ...fields, announcement: "accepted", status: result.httpStatus, chat_history: history });
    return { announcement: "accepted" };
  }
  log.warn("bot join announcement was not sent", {
    ...fields, announcement: "refused", reason: result.reason ?? "failed",
    status: result.httpStatus, failure_code: result.failureCode, chat_history: history,
  });
  if (result.reason === "unsupported" || result.retryable === false) {
    return { announcement: result.reason ?? "failed", http_status: result.httpStatus, failure_code: result.failureCode };
  }
  const detail = [adapter.name, result.httpStatus === undefined ? null : `HTTP ${result.httpStatus}`, result.failureCode].filter(Boolean).join("; ");
  throw new Error(`bot join announcement was not accepted (${detail})`);
};

/**
 * One provider state, applied to one session. Idempotent: every transition is
 * guarded, and a notification is sent only by the call that won it.
 */
export async function applyBotState(session: SessionWithPlan, state: BotState): Promise<string> {
  switch (state.state) {
    case "joining":
      return "joining";

    case "waiting_room": {
      if (session.status !== "joining") return session.status;
      // Tenant predicate: the session id from the row being applied.
      const moved = await withServiceTx((db) => transition(db, session.id, "joining", "waiting_room"));
      if (moved) {
        // FR-CAP-012: the user may be the one who can admit it.
        await notify(session.owner_user_id, {
          kind: "joined",
          title: "bot.waiting_room",
          body: state.needsHelp ? "needs_help" : session.title,
          sessionId: session.id,
          workspaceId: session.workspace_id,
        });
      }
      return "waiting_room";
    }

    case "capturing": {
      // The provider has the bot leaving or processing: the meeting is no
      // longer being recorded, though the recording is not in yet. The same
      // marker as a leave Wiss asked for, which every screen reads as "saving".
      if (state.ending && session.status === "capturing" && !session.leave_requested_at) {
        await withService((db) =>
          // Tenant predicate: the session id from the row being applied.
          db.query(
            "update app.sessions set leave_requested_at = coalesce(leave_requested_at, now()) where id = $1 and status = 'capturing'",
            [session.id],
          ),
        );
        return "leaving";
      }
      if (session.status !== "joining" && session.status !== "waiting_room") return session.status;
      // Tenant predicate: the session id from the row being applied.
      const moved = await withServiceTx(async (db) => {
        const admitted = await transition(db, session.id, ["joining", "waiting_room"], "capturing", {
          started_at: state.startedAt ? new Date(state.startedAt) : new Date(),
        });
        const adapter = bot(session.external_bot_id);
        if (admitted && !state.ending && !admitted.leave_requested_at && adapter.supportsAnnounce) {
          if (state.joinMessageConfigured && !adapter.hasChatMessage) {
            // The provider posts the invitation itself and has no chat log that
            // could show it missing, so the job could only assume it too.
            log.info("bot join announcement", { session_id: admitted.id, provider: adapter.name, announcement: "native_assumed" });
          } else {
            // A native message is still checked where the chat log is readable;
            // announceJoin sends only when that log shows it missing.
            await enqueue(db, QUEUES.captureAnnounce, { session_id: admitted.id, workspace_id: admitted.workspace_id }, {
              key: idempotencyKey(QUEUES.captureAnnounce, [admitted.id, admitted.external_bot_id]),
              delaySeconds: 20,
            });
          }
        }
        return admitted;
      });
      if (moved) {
        // "Joined" is said when it is true — at admission, not at dispatch.
        await notify(session.owner_user_id, {
          kind: "joined",
          title: "bot.joined",
          body: session.title,
          sessionId: session.id,
          workspaceId: session.workspace_id,
        });
        // A bot avatar and its camera frame are separate provider features.
        const adapter = bot(moved.external_bot_id);
        if (adapter.showImage && moved.external_bot_id) {
          await adapter.showImage(moved.external_bot_id, session.plan_cap).catch((err) =>
            console.warn(`[capture] image ${session.id}:`, (err as Error).message),
          );
        }
      }
      return "capturing";
    }

    case "done":
      return finalizeBotCapture(session, { provenance: state.provenance ?? null });

    case "failed":
      if (session.status === "capturing") {
        // An error after admission ends the bot, not the meeting: failing the
        // session would drop what it recorded. Collected like any finished
        // meeting, the recording if the provider has one and its transcript
        // otherwise. An errored bot's media and post-call transcript may still
        // be in production, so it gets the recording grace window: collected
        // at the moment of the error, neither was likely ready and the meeting
        // failed anyway. A refusal (recording permission denied) has nothing
        // more coming, so it is collected now. Said once, not at every scan of
        // the grace window.
        if (!session.provider_completed_at) {
          log.warn("bot failed during capture; keeping what it recorded", { session_id: session.id, code: state.code });
        }
        return finalizeBotCapture(session, {
          force: state.code === "not_admitted",
          failure: { code: state.code, detail: state.detail },
        });
      }
      // A late error for a meeting already collected changes nothing.
      if (session.status !== "joining" && session.status !== "waiting_room") return session.status;
      await failSession(session.id, state.code, state.detail);
      return `failed:${state.code}`;
  }
}

const MIME_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

/**
 * The provider's transcript and participants, written to media-raw as one
 * JSON object at a fixed key — overwritten by every later, fuller fetch, so the
 * newest copy is always the one on disk. The transcript is the record of a bot
 * meeting (transcribe.ts), so it is written while the meeting runs, not only at
 * its end: a provider that fails or purges at the end still leaves the meeting
 * its transcript up to the last scan.
 */
async function writeProviderSnapshot(
  session: SessionRow,
  transcript: Awaited<ReturnType<ReturnType<typeof bot>["transcript"]>> | null,
  participants: Awaited<ReturnType<ReturnType<typeof bot>["participants"]>>,
  provenance: Record<string, unknown> | null,
): Promise<{ key: string; segments: number } | null> {
  if (!transcript?.segments.length && !participants.length) return null;
  const body = Buffer.from(
    JSON.stringify({
      provider: bot(session.external_bot_id).name,
      fetched_at: new Date().toISOString(),
      provenance,
      started_at: transcript?.startedAt ?? null,
      ended_at: transcript?.endedAt ?? null,
      timing: transcript?.timing,
      final: transcript?.final,
      segments: transcript?.segments ?? [],
      participants,
    }),
  );
  const stored = await putObject(
    BUCKETS.raw,
    objectKey(session.workspace_id, session.id, "provider-transcript", "json"),
    body,
    "application/json",
  );
  if (!session.provider_transcript_key) {
    // Tenant predicate: the session's primary key.
    await withService((db) =>
      db.query("update app.sessions set provider_transcript_key = coalesce(provider_transcript_key, $2) where id = $1", [
        session.id,
        stored.key,
      ]),
    );
  }
  return { key: stored.key, segments: transcript?.segments.length ?? 0 };
}

/** The final snapshot, at capture end: transcript and participants together. */
async function snapshotProvider(
  session: SessionRow,
  provenance: Record<string, unknown> | null,
): Promise<{ key: string; segments: number } | null> {
  const id = session.external_bot_id!;
  const adapter = bot(id);
  // Tenant predicate: the session and workspace of the bot being finalized.
  const live = () => withService(db => readLiveSnapshot(db, session));
  const [transcript, participants] = await Promise.all([
    (adapter.exactTranscriptTimes
      // Exactly timed: the provider's whole transcript on the recording's own
      // clock (the live feed is the same lines, timed from admission, and
      // misses any whose delivery failed); the live feed when it has none.
      ? adapter.transcript(id).then((t) => (t.segments.length || !session.live_transcript_enabled ? t : live()))
      : session.live_transcript_enabled
        ? live()
        : adapter.transcript(id))
      .catch((err) => {
        console.warn(`[capture] transcript ${session.id}:`, (err as Error).message);
        return null;
      }),
    bot(id)
      .participants(id)
      .catch(() => []),
  ]);
  return writeProviderSnapshot(session, transcript, participants, provenance);
}

/**
 * The provider says the meeting is over. §8.2 bot.done → captured.
 *
 * "Done" is not "recording ready": the recording is collected when it exists,
 * and waited for (BOT_RECORDING_GRACE_SECONDS from the first "done") while it
 * is still being produced. If none arrives, the provider's own segments — with
 * their speaker names — become the transcript of record, so a completed
 * meeting is never lost; transcript_provenance says which happened.
 */
export async function finalizeBotCapture(
  session: SessionRow,
  options: {
    force?: boolean;
    provenance?: Record<string, unknown> | null;
    /** The provider's reason, which is the truer one when the bot left nothing behind. */
    failure?: { code: FailureCode; detail?: string };
  } = {},
): Promise<string> {
  if (!(IN_MEETING as readonly string[]).includes(session.status) || !session.external_bot_id) return session.status;

  let completedAt = session.provider_completed_at ? new Date(session.provider_completed_at) : null;
  if (!completedAt) {
    completedAt = new Date();
    await withService((db) =>
      // Tenant predicate: the session's primary key.
      db.query(
        "update app.sessions set provider_completed_at = coalesce(provider_completed_at, now()) where id = $1",
        [session.id],
      ),
    );
  }

  const graceOver = options.force || Date.now() - completedAt.getTime() > env.botRecordingGraceSeconds * 1000;
  let tooLarge: { bytes: number; limit: string } | null = null;
  let recordingEmpty = false;
  let recording: RecordingFetch;
  try {
    recording = await bot(session.external_bot_id).fetchRecording(session.external_bot_id, { allowAudioFallback: graceOver });
  } catch (err) {
    // Over RECORDING_MAX_BYTES: waiting cannot shrink it, so fall back now.
    if (!(err instanceof ObjectTooLargeError)) throw err;
    tooLarge = { bytes: err.bytes ?? 0, limit: "RECORDING_MAX_BYTES" };
    recording = { state: "none" };
  }
  if (recording.state !== "ready" && !graceOver && !tooLarge) return `awaiting_recording:${recording.state}`;

  const snapshot = await snapshotProvider(session, options.provenance ?? null).catch((err) => {
    console.warn(`[capture] snapshot ${session.id}:`, (err as Error).message);
    return null;
  });
  const provider = bot(session.external_bot_id).name;

  if (recording.state === "ready") {
    // Media first, state second. Principle 1: nothing advances past capture
    // until the bytes are durable.
    const mime = recording.mime.split(";")[0].trim().toLowerCase();
    const ext = MIME_EXT[mime] ?? "bin";
    const key = objectKey(session.workspace_id, session.id, "capture", ext);
    const known = "stream" in recording ? recording.bytes : recording.body.length;
    const stored = await ("stream" in recording
      // Streamed, never held: a long meeting's video is hundreds of MB.
      ? putObjectStream(BUCKETS.raw, key, recording.stream, mime, { length: recording.bytes, maxBytes: env.recordingMaxBytes })
      : putObject(BUCKETS.raw, key, recording.body, mime))
      .catch((err: unknown) => {
        // A completed provider can repeatedly return an empty transfer even
        // though its final transcript is available. After the grace window,
        // keep that durable transcript instead of trapping the meeting in
        // capturing forever. Never mask storage/auth errors or accept an
        // empty transcript, and never claim the video was saved.
        if (graceOver && snapshot && snapshot.segments > 0 &&
            err instanceof ProblemError && err.meta.code === "media_empty") {
          recordingEmpty = true;
          log.warn("recording transfer empty; using provider transcript", { session_id: session.id, provider });
          return null;
        }
        // Refused for its size: every later scan would download the same
        // bytes and be refused again. Fall back to the provider's transcript.
        if (!(err instanceof ObjectTooLargeError)) throw err;
        const bytes = err.bytes ?? known ?? 0;
        tooLarge = { bytes, limit: bytes > env.recordingMaxBytes ? "RECORDING_MAX_BYTES" : "the storage upload limit" };
        log.warn("recording too large to store", { session_id: session.id, bytes });
        return null;
      });
    if (stored) return storeRecording(session, stored, mime, recording.recordingId, snapshot, provider, options.provenance ?? null, completedAt);
  }

  if (!snapshot || snapshot.segments === 0) {
    if (tooLarge) {
      await failSession(session.id, "media_too_large", `recording of ${tooLarge.bytes} bytes exceeds ${tooLarge.limit}, and no provider transcript`);
      return "failed:media_too_large";
    }
    if (options.failure) {
      await failSession(session.id, options.failure.code, options.failure.detail);
      return `failed:${options.failure.code}`;
    }
    await failSession(session.id, "media_empty", `no recording (${recording.state}) and no provider transcript`);
    return "failed:media_empty";
  }

  // Tenant predicate: the session id and workspace from the row being finalised.
  const moved = await withServiceTx(async (db) => {
    const row = await transition(db, session.id, [...IN_MEETING], "captured", {
      ended_at: completedAt,
      provider_transcript_key: snapshot.key,
      transcript_provenance: {
        source: "provider_transcript",
        provider,
        reason: tooLarge ? "recording_too_large" : recordingEmpty ? "recording_transfer_empty" : recording.state === "pending" ? "recording_not_ready" : "no_recording",
        service_provenance: options.provenance ?? null,
      },
    });
    if (row) {
      await enqueue(
        db,
        QUEUES.ingestFinalise,
        { session_id: session.id, workspace_id: session.workspace_id },
        { key: idempotencyKey(QUEUES.ingestFinalise, [session.id, "provider", snapshot.key]) },
      );
    }
    return row;
  });
  return moved ? "captured:provider_transcript" : "moved";
}

/** The recording is durable: the meeting moves on to ingest. */
async function storeRecording(
  session: SessionRow,
  stored: Awaited<ReturnType<typeof putObject>>,
  mime: string,
  recordingId: string | null,
  snapshot: { key: string; segments: number } | null,
  provider: string,
  provenance: Record<string, unknown> | null,
  completedAt: Date,
): Promise<string> {
  // Tenant predicate: the session id and workspace from the row being finalised.
  const moved = await withServiceTx(async (db) => {
    const row = await transition(db, session.id, [...IN_MEETING], "captured", {
      media_key: stored.key,
      media_bytes: stored.bytes,
      media_sha256: stored.sha256,
      // Media transfer/processing can finish minutes after the bot departed.
      ended_at: completedAt,
      has_video: mime.startsWith("video/"),
      // The interim snapshot stands when the final fetch returned nothing.
      provider_transcript_key: snapshot?.key ?? session.provider_transcript_key ?? undefined,
      transcript_provenance: {
        source: "asr",
        provider,
        recording_id: recordingId,
        service_provenance: provenance,
      },
    });
    if (row) {
      await enqueue(
        db,
        QUEUES.ingestFinalise,
        { session_id: session.id, workspace_id: session.workspace_id },
        { key: idempotencyKey(QUEUES.ingestFinalise, [session.id, stored.sha256]) },
      );
    }
    return row;
  });
  return moved ? "captured" : "moved";
}

/** Asks the bot to leave, once. The recording grace window then runs from the provider's "done". */
async function requestLeave(session: SessionRow, reason: string): Promise<string> {
  await bot(session.external_bot_id).leave(session.external_bot_id!);
  await withService((db) =>
    // Tenant predicate: the session's primary key.
    db.query("update app.sessions set leave_requested_at = coalesce(leave_requested_at, now()) where id = $1", [session.id]),
  );
  console.log(JSON.stringify({ level: "info", msg: "bot leave requested", session_id: session.id, reason }));
  return `leaving:${reason}`;
}

/**
 * Enforce the plan's hard cap and retain live transcript snapshots.
 * Missing speech is not evidence of an empty room: only the provider's
 * participant tracking can decide that everyone has left.
 */
async function enforceCaptureLimits(session: SessionWithPlan): Promise<string> {
  if (session.leave_requested_at) return "leaving";
  const now = Date.now();
  const started = new Date(session.started_at ?? session.status_changed_at).getTime();
  if (now - started >= Math.min(session.plan_cap, session.capture_budget_seconds ?? session.plan_cap) * 1000) return requestLeave(session, "hard_cap");
  const empty = await nobodyCame(session, started, now);
  if (empty) return empty;
  const alone = await aloneInMeeting(session);
  if (alone) {
    // Alone now; leave only if still alone BOT_EMPTY_LEAVE_SECONDS later. One
    // re-check per window, so a room that empties again gets a fresh one.
    const wait = env.botEmptyLeaveSeconds;
    await enqueueNow(QUEUES.captureEmptyCheck, { session_id: session.id, humans: alone.humans }, {
      key: idempotencyKey(QUEUES.captureEmptyCheck, [session.id, Math.floor(now / (wait * 1000))]),
      delaySeconds: wait,
    });
    return "capturing:alone";
  }

  // Batch-only providers cannot supply an interim snapshot. The plan cap
  // applies to every provider, independently of transcript availability.
  if (!bot(session.external_bot_id).supportsLiveTranscript) return "capturing";

  const transcript = await bot(session.external_bot_id)
    .transcript(session.external_bot_id!)
    .catch(() => null);
  if (!transcript) return "capturing";
  // Saved as it grows: the meeting's transcript so far, every scan.
  if (transcript.segments.length) {
    await writeProviderSnapshot(session, transcript, [], null).catch((err) =>
      console.warn(`[capture] interim snapshot ${session.id}:`, (err as Error).message),
    );
  }
  const lastEnd = transcript.segments.reduce((max, s) => Math.max(max, s.end_ms), 0);
  if (lastEnd > (session.provider_last_segment_end_ms ?? -1)) {
    await withService((db) =>
      // Tenant predicate: the session's primary key.
      db.query(
        "update app.sessions set provider_last_segment_end_ms = $2, provider_last_segment_at = now() where id = $1",
        [session.id, lastEnd],
      ),
    );
    return "capturing";
  }
  return "capturing";
}

/**
 * A bot let into a room nobody else came to. The provider's own timers do not
 * cover it: its waiting-for-host timer stops once the bot is in, and its
 * alone-in-the-meeting timer starts only after someone else has been there.
 * So the bot sat in an empty room until the meeting closed, and the recording
 * failed as "no speech". After BOT_NO_ONE_JOINED_SECONDS in the room with
 * nobody (other notetakers aside) in the provider's participant list, the bot
 * leaves and the meeting says why. Someone seen once ends the check for good.
 */
async function nobodyCame(session: SessionRow, started: number, now: number): Promise<string | null> {
  const adapter = bot(session.external_bot_id);
  if (!adapter.reportsWhoJoined) return null;
  const captureStart = new Date(session.started_at ?? session.status_changed_at);
  if (session.humans_seen_at && new Date(session.humans_seen_at) >= captureStart) return null;
  if (now - started < env.botNoOneJoinedSeconds * 1000) return null;
  const people = await adapter
    .participants(session.external_bot_id!)
    .then((list) => list.filter((p) => !looksLikeBot(p.name)))
    .catch((err: unknown) => {
      console.warn(`[capture] participants ${session.id}:`, (err as Error).message);
      return null; // unknown is not empty: stay
    });
  if (!people) return null;
  if (people.length) {
    await withService((db) =>
      // Tenant predicate: the session's primary key.
      db.query("update app.sessions set humans_seen_at = now() where id = $1", [session.id]),
    );
    return null;
  }
  log.warn("bot alone since admission", { session_id: session.id, minutes: Math.round((now - started) / 60_000) });
  // Failing a live session sends the bot away with it (sessions.ts).
  await failSession(session.id, "no_one_joined", `nobody else joined within ${Math.round(env.botNoOneJoinedSeconds / 60)} minutes of the bot being admitted`);
  return "failed:no_one_joined";
}

/**
 * Whether everyone but the bot has left. The provider is asked to leave an
 * empty room itself (everyone_left_timeout at dispatch), but a person Google
 * Meet removes for inactivity can leave the bot recording alone, so the scan
 * checks too.
 *
 * Only a room someone was in counts: a bot early to its meeting is the
 * provider's no-one-joined timeout's business. "Someone was in it" is either
 * a departed entry still in the provider's list, or a person this capture saw
 * on an earlier scan (humans_seen_at), for providers that drop people from the
 * list when they go. Seeing anyone cancels a pending re-check, so the bot
 * leaves only if no scan saw a person for the whole wait.
 */
async function aloneInMeeting(session: SessionRow): Promise<{ humans: number } | null> {
  const adapter = bot(session.external_bot_id);
  if (!adapter.presence) return null;
  const presence = await adapter.presence(session.external_bot_id!).catch((err) => {
    console.warn(`[capture] presence ${session.id}:`, (err as Error).message);
    return null;
  });
  if (!presence) {
    log.info("bot presence", { session_id: session.id, available: false });
    return null;
  }
  log.info("bot presence", {
    session_id: session.id,
    humans: presence.humans,
    present: presence.present,
    keys: presence.shape.keys.join(","),
    statuses: presence.shape.statuses.join(","),
  });
  const captureStart = new Date(session.started_at ?? session.status_changed_at);
  if (presence.present > 0) {
    await withService(async (db) => {
      // Tenant predicate: the session's primary key; the pending re-check is this session's own.
      await db.query(
        "delete from jobs.queue where queue = $1 and payload->>'session_id' = $2 and locked_by is null",
        [QUEUES.captureEmptyCheck, session.id],
      );
      // Tenant predicate: the session's primary key. Written only when stale, not every scan.
      await db.query(
        "update app.sessions set humans_seen_at = now() where id = $1 and (humans_seen_at is null or humans_seen_at < $2)",
        [session.id, captureStart],
      );
    }).catch((err) => console.warn(`[capture] presence record ${session.id}:`, (err as Error).message));
    return null;
  }
  const seenThisCapture = !!session.humans_seen_at && new Date(session.humans_seen_at) >= captureStart;
  return presence.humans > 0 || seenThisCapture ? { humans: presence.humans } : null;
}

/**
 * capture.empty_check — scheduled when a scan found the bot alone. Any scan
 * since that saw a person deleted it, so running means none did; leave if the
 * room is still empty now.
 */
const checkEmptyRoom: Handler = async (payload) => {
  const sessionId = String(payload.session_id ?? "");
  const session = await withService((db) =>
    // Tenant predicate: the session's primary key, from the job this scan scheduled.
    db.maybe<SessionRow>(
      "select * from app.sessions where id = $1 and deleted_at is null and status = 'capturing' and external_bot_id is not null",
      [sessionId],
    ),
  );
  if (!session) return { skipped: "not_capturing" };
  if (session.leave_requested_at || session.provider_completed_at) return { skipped: "leaving" };
  // The row stays 'capturing' through the recording grace window: ask the
  // provider, as the scan does, whether the bot is still in the meeting.
  const state = await bot(session.external_bot_id).status(session.external_bot_id!);
  if (state.state !== "capturing" || state.ending) return { skipped: "not_capturing" };
  const alone = await aloneInMeeting(session);
  if (!alone) return { skipped: "not_alone" };
  // More entries than the scan saw: someone came and went during the wait.
  // The next scan starts a fresh one from their departure.
  if (alone.humans > Number(payload.humans ?? 0)) return { skipped: "changed" };
  return { outcome: await requestLeave(session, "everyone_left") };
};

// ---------------------------------------------------------------------------
// maintenance.capture_scan — the polling fallback
// ---------------------------------------------------------------------------
async function scanSessions(statuses: readonly string[]) {
  // tenancy: exempt — bot polling sweep across all workspaces; each row carries its own tenant.
  const active = await withService((db) =>
    db.query<SessionWithPlan>(
      `select s.*, p.max_session_seconds as plan_cap, p.features
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
        where s.external_bot_id is not null
          and s.deleted_at is null
          and s.status = any($1::app.session_status[])
        order by s.status_changed_at
        limit 50`,
      [statuses],
    ),
  );

  const results: string[] = [];
  for (const session of active.rows) {
    try {
      const state = await bot(session.external_bot_id).status(session.external_bot_id!);
      let outcome = await applyBotState(session, state);
      if (state.state === "capturing" && session.status === "capturing" && !state.ending) {
        outcome = await enforceCaptureLimits(session);
      }
      results.push(`${session.id}:${outcome}`);
    } catch (err) {
      // One bot's failure must not stop the scan for the rest.
      console.error(`[capture_scan] ${session.id}`, err instanceof Error ? err.message : err);
    }
  }
  return { scanned: active.rows.length, results };
}

const scanCaptures: Handler = () => scanSessions(IN_MEETING);

// ---------------------------------------------------------------------------
// capture.bot_event — a signed provider webhook, applied. §8.2, §15.4
// ---------------------------------------------------------------------------
/** Providers whose events name their bot (data.bot_id) and the session Wiss registered them for. */
const BOT_ID_PROVIDERS = new Set(["meetstream", "attendee", "skribby"]);

function meetingIdOf(payload: Record<string, unknown>, provider: string): string | null {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const meeting = (payload.meeting ?? data.meeting ?? {}) as Record<string, unknown>;
  const candidate = BOT_ID_PROVIDERS.has(provider) ? data.bot_id : meeting.id ?? payload.meeting_id ?? data.meeting_id ?? data.id;
  if (candidate === undefined || candidate === null) return null;
  const id = String(candidate);
  return /^[\w-]{1,64}$/.test(id) ? id : null;
}

const handleBotEvent: Handler = async (payload) => {
  const eventId = String(payload.webhook_event_id ?? "");
  const event = await withService((db) =>
    // Tenant predicate: the webhook event's primary key; it names no tenant until resolved below.
    db.maybe<{ id: string; provider: string; payload: Record<string, unknown>; applied_at: Date | null }>(
      "select id, provider, payload, applied_at from app.webhook_events where id = $1 and provider in ('vexa', 'meetstream', 'attendee', 'skribby')",
      [eventId],
    ),
  );
  if (!event) return { skipped: "event_gone" };
  if (event.applied_at) return { skipped: "applied" };

  const markApplied = (error: string | null) =>
    withService((db) =>
      // Tenant predicate: the webhook event's primary key.
      db.query("update app.webhook_events set applied_at = now(), apply_error = $2 where id = $1", [event.id, error]),
    );

  const meetingId = meetingIdOf(event.payload, event.provider);
  if (!meetingId) {
    if (BOT_ID_PROVIDERS.has(event.provider)) {
      await markApplied("missing bot id");
      return { skipped: "missing_bot_id" };
    }
    // The hosted API's meeting.status_change names only a connection id, which
    // no session stores — yet it is the event that says the bot was admitted.
    // Nothing in it is trusted for state anyway, so ask about the bots it could
    // concern: those not yet capturing, or all of them once one is ending.
    const data = (event.payload.data ?? {}) as Record<string, unknown>;
    const change = (data.status_change ?? {}) as Record<string, unknown>;
    const next = String(change.new_status ?? "").toLowerCase();
    const scan = await scanSessions(
      ["requested", "joining", "awaiting_admission", "needs_help", "active"].includes(next)
        ? ["joining", "waiting_room"]
        : IN_MEETING,
    );
    await markApplied(null);
    return { resolved_by: "scan", ...scan };
  }

  const session = await withService((db) =>
    // tenancy: exempt — resolving which tenant a provider event belongs to; the prefix names exactly one bot handle.
    db.maybe<SessionWithPlan>(
      `select s.*, p.max_session_seconds as plan_cap, p.features
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
        where s.external_bot_id like $1 and s.deleted_at is null
        order by s.created_at desc limit 1`,
      [`${event.provider}:${meetingId.replace(/[_%\\]/g, "\\$&")}:%`],
    ),
  );
  if (!session) {
    await markApplied("no session for meeting");
    return { skipped: "no_session" };
  }
  if (BOT_ID_PROVIDERS.has(event.provider) && event.payload.session_id && event.payload.session_id !== session.id) {
    await markApplied("callback session mismatch");
    return { skipped: "session_mismatch" };
  }

  // The event says something changed; the provider says what is true now.
  const state = await bot(session.external_bot_id).status(session.external_bot_id!);
  const data = (event.payload.data ?? {}) as Record<string, unknown>;
  const meeting = (event.payload.meeting ?? data.meeting ?? {}) as Record<string, unknown>;
  const eventProvenance = (meeting.service_provenance ?? data.service_provenance ?? null) as Record<string, unknown> | null;
  const outcome = await applyBotState(
    session,
    state.state === "done" ? { ...state, provenance: state.provenance ?? eventProvenance } : state,
  );
  await markApplied(null);
  return { session_id: session.id, outcome };
};

// ---------------------------------------------------------------------------
// ingest.finalise — the durability boundary. §8.5
//
//   1  assemble the raw artefact (browser chunks) or take the stored one
//   2  write to media-raw; compute sha256
//   3  update media_key, media_bytes, media_sha256
//      ── from here the capture is recoverable; everything after is re-runnable ──
//   4  probe: duration, audio present, video present
//   5  transcode → mono 16 kHz FLAC → media-canonical
//   6  transcode → compressed playback → media-playback (video only with `video`)
//   7  an upload longer than the quota left is refused (§8.4)
//   8  status → transcribing; enqueue asr
//
// Quota is not consumed here. A session is charged once, when a usable
// transcript exists, at the probed duration (workers/transcribe.ts).
// ---------------------------------------------------------------------------
function notFound(err: unknown): boolean {
  return /\b404\b|not.?found|no such|ENOENT/i.test(err instanceof Error ? err.message : String(err));
}

async function assembleChunks(session: SessionRow): Promise<{ key: string; sha256: string; bytes: number } | "empty"> {
  const expected = session.chunk_count ?? session.chunks_signed;
  const parts: Buffer[] = [];
  const keys: string[] = [];
  let missing = 0;
  for (let seq = 0; seq < expected; seq++) {
    const key = chunkKey(session.workspace_id, session.id, seq, session.chunk_mime);
    try {
      const part = await getObject(BUCKETS.raw, key);
      if (part.length) {
        parts.push(part);
        keys.push(key);
      }
    } catch (err) {
      // A chunk that never arrived is a gap; anything else is a storage fault,
      // and proceeding would bake the gap in before deleting the chunks.
      if (!notFound(err)) throw err;
      missing++;
    }
  }
  if (!parts.length) return "empty";
  const mime = session.chunk_mime ?? "audio/webm";
  const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
  const stored = await putObject(BUCKETS.raw, objectKey(session.workspace_id, session.id, "capture", ext), Buffer.concat(parts), mime);
  await withService((db) =>
    // Tenant predicate: the session's primary key.
    db.query("update app.sessions set media_key = $2, media_bytes = $3, media_sha256 = $4 where id = $1", [
      session.id,
      stored.key,
      stored.bytes,
      stored.sha256,
    ]),
  );
  // The assembled file is durable; the pieces are now redundant.
  await removeObjects(BUCKETS.raw, keys).catch((err) => console.warn(`[ingest] chunk cleanup ${session.id}:`, (err as Error).message));
  if (missing) console.warn(`[ingest] ${session.id}: ${missing} of ${expected} chunks never reached storage`);
  return { key: stored.key, sha256: stored.sha256, bytes: stored.bytes };
}

const finaliseIngest: Handler = async (payload) => {
  const sessionId = payload.session_id!;

  // Tenant predicate: the session's primary key from the job payload.
  const session = await withService((db) =>
    db.maybe<SessionWithPlan>(
      `select s.*, p.max_session_seconds as plan_cap, p.features
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
        where s.id = $1`,
      [sessionId],
    ),
  );
  if (!session) return { skipped: "session_gone" };
  if (session.status !== "captured") return { skipped: session.status };

  let mediaKey = session.media_key;
  let digest = session.media_sha256;

  // §8.3: a browser recording arrives as chunks.
  if (!mediaKey && session.source === "browser" && (session.chunk_count ?? session.chunks_signed) > 0) {
    const assembled = await assembleChunks(session);
    if (assembled === "empty") {
      await failSession(sessionId, "media_empty", "no recording chunks reached storage");
      return { failed: "media_empty" };
    }
    mediaKey = assembled.key;
    digest = assembled.sha256;
  }

  // A bot meeting whose provider never produced a recording: its own
  // transcript is the record, and there is nothing to probe or transcode.
  if (!mediaKey) {
    if (session.provider_transcript_key) {
      // Tenant predicate: the session's primary key and its workspace.
      await withServiceTx(async (db) => {
        const moved = await transition(db, sessionId, "captured", "transcribing");
        if (moved) {
          await enqueue(
            db,
            QUEUES.asrBatch,
            { session_id: sessionId, workspace_id: session.workspace_id },
            { key: idempotencyKey(QUEUES.asrBatch, [sessionId, "provider", session.provider_transcript_key]) },
          );
        }
      });
      return { transcript_source: "provider" };
    }
    await failSession(sessionId, "media_empty", "no media at ingest");
    return { failed: "media_empty" };
  }

  // A recording larger than this is never read into memory: it is hashed as a
  // stream and ffmpeg reads it from storage (a 34-minute 720p meeting is
  // 303 MB, and held whole it killed the worker at every retry).
  const streamed = (session.media_bytes ?? 0) > IN_MEMORY_MEDIA_BYTES;
  let media: Buffer | null = null;
  let mediaBytes: number;
  let contentDigest: string;
  try {
    // §6.4: the digest taken at capture is verified before anything reads the bytes.
    if (streamed) {
      const check = await hashObject(BUCKETS.raw, mediaKey);
      if (digest && check.sha256 !== digest) {
        throw new Error(`Object ${BUCKETS.raw}/${mediaKey} failed integrity check: stored ${digest}, read ${check.sha256}.`);
      }
      mediaBytes = check.bytes;
      contentDigest = check.sha256;
    } else {
      media = await getVerified(BUCKETS.raw, mediaKey, digest);
      mediaBytes = media.length;
      contentDigest = digest ?? sha256(media);
    }
  } catch (err) {
    if (notFound(err)) {
      await failSession(sessionId, "media_empty", "the upload never reached storage");
      return { failed: "media_empty" };
    }
    throw err; // transient storage fault: retried hardest of any queue
  }
  if (mediaBytes === 0) {
    await failSession(sessionId, "media_empty", "zero-length object");
    return { failed: "media_empty" };
  }
  if (session.source === "upload" && mediaBytes > MAX_UPLOAD_BYTES) {
    await failSession(sessionId, "media_too_large", `${mediaBytes} bytes`);
    return { failed: "media_too_large" };
  }

  const allowVideo = !!session.features?.video;
  let processed: { probe: MediaProbe; canonical: Encoded; playback: Encoded | SourcePlayback };
  try {
    processed = media
      ? await processForIngest(media, { allowVideo })
      : await processForIngestAt(await objectLocation(BUCKETS.raw, mediaKey), { allowVideo });
  } catch (err) {
    if (err instanceof MediaError) {
      // A missing transcoder is a deployment fault, not the recording's: retry.
      if (err.code === "transcoder_missing") throw err;
      await failSession(sessionId, err.code, err.message);
      return { failed: err.code };
    }
    throw err;
  }
  const duration = processed.probe.durationSeconds;
  if (duration <= 0) {
    await failSession(sessionId, "media_empty", "zero duration");
    return { failed: "media_empty" };
  }

  // §8.4: the probed duration is authoritative. An upload that does not fit is
  // refused with the top-up path; a bot or browser capture already happened
  // and is allowed to overdraw up to the plan cap (§14.3).
  if (session.source === "upload") {
    // Tenant predicate: the session's own workspace and id.
    const available = await withService((db) => availableForSession(db, session.workspace_id, sessionId));
    if (duration > available) {
      await failSession(sessionId, "quota_exceeded", `probed ${duration}s; ${available}s available`);
      return { failed: "quota_exceeded" };
    }
  }

  const canonical = await putObject(
    BUCKETS.canonical,
    objectKey(session.workspace_id, sessionId, "audio-16k", "flac"),
    processed.canonical.body,
    processed.canonical.mime,
  );
  const videoKept = processed.playback.mime.startsWith("video/");
  const playbackKey = objectKey(session.workspace_id, sessionId, videoKept ? "video" : "audio", processed.playback.ext);
  const playback = "source" in processed.playback
    // Already what the player streams: copied inside the store, not re-encoded.
    ? await copyObject({ bucket: BUCKETS.raw, key: mediaKey }, { bucket: BUCKETS.playback, key: playbackKey }).then(() => ({ key: playbackKey }))
    : await putObject(BUCKETS.playback, playbackKey, processed.playback.body, processed.playback.mime);

  // Tenant predicate: the session's primary key; the job carries its workspace.
  await withServiceTx(async (db) => {
    await db.query(
      `update app.sessions
          set media_key = $2, media_bytes = $3, media_sha256 = $4,
              canonical_key = $5, playback_key = $6, has_video = $7,
              duration_seconds = $8, billable_seconds = $8
        where id = $1`,
      [sessionId, mediaKey, mediaBytes, contentDigest, canonical.key, playback.key, videoKept, duration],
    );
    const moved = await transition(db, sessionId, "captured", "transcribing");
    if (moved) {
      await enqueue(
        db,
        QUEUES.asrBatch,
        { session_id: sessionId, workspace_id: session.workspace_id },
        // Re-runs on new media, not on retry. §17.3
        { key: idempotencyKey(QUEUES.asrBatch, [sessionId, contentDigest]) },
      );
    }
  });

  return {
    bytes: mediaBytes,
    duration_seconds: duration,
    sha256: contentDigest.slice(0, 12),
    had_video: processed.probe.hasVideo,
    video_kept: videoKept,
  };
};

export const captureHandlers: HandlerMap = {
  [QUEUES.captureDispatch]: { run: dispatchBot, deadLetterCode: "dispatch_timeout" },
  [QUEUES.captureAnnounce]: { run: announceJoin },
  [QUEUES.captureScan]: { run: scanCaptures },
  [QUEUES.captureEmptyCheck]: { run: checkEmptyRoom },
  [QUEUES.captureBotEvent]: { run: handleBotEvent },
  [QUEUES.ingestFinalise]: { run: finaliseIngest, deadLetterCode: "media_unreadable" },
};
