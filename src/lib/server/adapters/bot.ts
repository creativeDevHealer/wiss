import "server-only";
import { env } from "../env";
import { log, redactString } from "../log";
import { problem, ProblemError, type FailureCode } from "../problem";
import { parseMeetingUrl } from "../meetingLinks";
import { noteRefusal, readRefusal, transportKind } from "./failure";
import { meetstreamAdapter } from "./meetstream";
import { attendeeAdapter } from "./attendee";
import { skribbyAdapter } from "./skribby";
import { browserRecorderAdapter } from "./browser-recorder";

/**
 * Meeting bot adapter. §8.2, [ADR-02], [ADR-09]
 *
 * A bot joins Zoom, Meet or Teams on the user's behalf. Skribby is the
 * current provider; Attendee, MeetStream and Vexa handles stay readable, so a
 * meeting dispatched before a switch finishes with the provider it started on.
 * "Call ended" must never be confused with "recording ready".
 *
 * Everything provider-specific stops at the adapters. The provider's status
 * vocabulary is mapped into the closed failure set of appendix 25.1 here, and
 * never surfaced raw — a provider string on a user's screen is untranslatable
 * and leaks vendor identity into the interface.
 *
 * Four rules the rest of the pipeline relies on:
 *
 *   Dispatch is idempotent. A 409 ("a bot is already active for this meeting")
 *   is resolved to the existing meeting and adopted — never a second bot, which
 *   every participant would see and the workspace would pay for twice (NFR-023).
 *
 *   "Done" is not "recording ready". `fetchRecording` distinguishes a recording
 *   that is still being produced (`pending`) from one that does not exist
 *   (`none`), and the caller waits out a grace window on the first.
 *
 *   The provider's own transcript is fetched and kept, because it carries real
 *   speaker names (FR-ASR-012) and is the transcript of record when no
 *   recording ever arrives.
 *
 *   The external bot id is opaque outside this file. It encodes
 *   `vexa:{meeting_id}:{platform}:{native_meeting_id}` — the meeting id for
 *   status and recordings, platform and native id for leaving and participants.
 */

export class BotError extends Error {
  readonly failureCode: FailureCode;
  readonly retryable: boolean;
  constructor(code: FailureCode, message: string, retryable: boolean) {
    super(message);
    this.name = "BotError";
    this.failureCode = code;
    this.retryable = retryable;
  }

}

/** One owner-facing name across every meeting provider and entry point. */
export function botDisplayNameFor(ownerName: string | null | undefined): string {
  const name = ownerName?.replace(/\s+/g, " ").trim();
  return `העוזר של ${name || "Wiss"}`;
}

export interface BotDispatchInput {
  /** Reserved recording budget; provider and worker both enforce it. */
  maxDurationSeconds?: number;
  joinUrl: string;
  displayName: string;
  sessionId: string;
  /** ISO language; omitted lets the provider auto-detect. */
  language?: string | null;
  /** Providers with native join messages post this after admission. */
  joinMessage?: string | null;
  /** Enabled only when the workspace plan includes video retention. */
  recordVideo?: boolean;
  /**
   * When the meeting starts (ISO), for a calendar meeting: a provider that
   * schedules bots books this one to be in the room just before it.
   */
  startsAt?: string | null;
  /**
   * A short-lived token from the session owner's own Zoom connection, for a
   * provider that signs its bot in when a Zoom meeting refuses guests. Null
   * without a usable connection. Never logged.
   */
  ownerZoomToken?: (type: "zak") => Promise<string | null>;
  /**
   * Set on a user's retry (sessions.ts retrySession), absent on the first
   * dispatch. A retry is a new bot: it must not be deduplicated onto the one
   * the session's earlier attempt created, which has finished.
   */
  attempt?: number | null;
}

export interface BotDispatch {
  externalBotId: string;
  liveTranscriptEnabled?: boolean;
  /** True when the provider already had a bot there and we adopted it. */
  adopted: boolean;
}

export type BotState =
  | { state: "joining" }
  | { state: "waiting_room"; needsHelp?: boolean }
  /** joinMessageConfigured: the provider holds a join message for this bot and posts it itself. */
  | { state: "capturing"; startedAt?: string | null; ending?: boolean; joinMessageConfigured?: boolean }
  | { state: "done"; endedAt?: string | null; provenance?: Record<string, unknown> | null }
  | { state: "failed"; code: FailureCode; detail?: string };

export interface ProviderSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  /** Null when the provider could not resolve who spoke. Never guessed. */
  speaker: string | null;
  confidence: number | null;
  language: string | null;
}

export interface ProviderTranscript {
  segments: ProviderSegment[];
  startedAt: string | null;
  endedAt: string | null;
  /** Verified per-recording capability, not inferred from the current account settings. */
  timing?: "recording";
  final?: boolean;
}

export interface ProviderParticipant {
  name: string;
  email: string | null;
  /** "invite" (from the calendar invitation) or "speaker" (heard in the meeting). */
  source: string | null;
  response: string | null;
}

/**
 * Who the provider says is in the meeting right now, besides this bot.
 * Counts only: names never leave the adapter through here.
 */
export interface BotPresence {
  /** Entries for anyone other than this bot, whatever their status. */
  humans: number;
  /** Of those, the ones still in the meeting. */
  present: number;
  /** Field names and status values seen, for the log. Never names. */
  shape: { keys: string[]; statuses: string[] };
}

export type RecordingFetch =
  | { state: "ready"; body: Buffer; mime: string; recordingId: string | null }
  /**
   * A recording too long to hold in memory, still streaming from the
   * provider's storage: capture carries it into media-raw as it arrives.
   * `bytes` is the declared length when the provider sent one.
   */
  | { state: "ready"; stream: ReadableStream<Uint8Array>; bytes: number | null; mime: string; recordingId: string | null }
  | { state: "pending"; detail?: string }
  | { state: "none" };

export interface BotAnnouncementResult {
  sent: boolean;
  reason?: "unsupported" | "failed";
  retryable?: boolean;
  httpStatus?: number;
  /** Fixed categories only: provider prose can contain meeting content or credentials. */
  failureCode?: "delivery_timeout" | "delivery_failed" | "provider_rejected" | "invalid_response" | "transport_error";
}

export interface BotAdapter {
  readonly name: string;
  /** Whether transcript() can poll a running feed (push feeds are stored separately). */
  readonly supportsLiveTranscript: boolean;
  /** FR-CAP-042: whether an in-meeting chat announcement can be sent at all. */
  readonly supportsAnnounce: boolean;
  /**
   * Its participant list names everyone who came into the meeting, so an
   * empty list after admission means nobody came (not "unknown").
   */
  readonly reportsWhoJoined?: boolean;
  /**
   * Its transcript lines are timed from each speaker's own audio: exact, on
   * the meeting's clock, and one line per turn however long. Speakers are then
   * matched to the recording by time, not by words (which suit a provider
   * whose times lag and whose lines are short).
   */
  readonly exactTranscriptTimes?: boolean;
  dispatch(input: BotDispatchInput): Promise<BotDispatch>;
  /** Throws on a transient provider error; the caller retries on the next scan. */
  status(externalBotId: string): Promise<BotState>;
  leave(externalBotId: string): Promise<void>;
  fetchRecording(externalBotId: string, options?: { allowAudioFallback?: boolean }): Promise<RecordingFetch>;
  transcript(externalBotId: string): Promise<ProviderTranscript>;
  participants(externalBotId: string): Promise<ProviderParticipant[]>;
  /**
   * Who is still in the meeting, for leaving an empty room when the
   * provider's own timer does not. Null when the provider cannot say.
   */
  presence?(externalBotId: string): Promise<BotPresence | null>;
  /** Display the configured branding in the bot's camera tile, where supported. */
  showImage?(externalBotId: string, durationSeconds: number): Promise<void>;
  /**
   * Null means the provider cannot yet supply the chat log. That is not proof
   * of delivery either way; capture.announce then trusts a configured native
   * join message rather than risk posting the invitation twice.
   */
  hasChatMessage?(externalBotId: string, text: string): Promise<boolean | null>;
  announce(externalBotId: string, text: string): Promise<BotAnnouncementResult>;
}

// ---------------------------------------------------------------------------
// The opaque external id
// ---------------------------------------------------------------------------
export interface BotHandle {
  provider: string;
  meetingId: string;
  platform: string;
  nativeId: string;
}

export function encodeBotId(handle: BotHandle): string {
  return [handle.provider, handle.meetingId, handle.platform, encodeURIComponent(handle.nativeId)].join(":");
}

export function decodeBotId(externalBotId: string): BotHandle | null {
  const parts = externalBotId.split(":");
  if (parts.length !== 4 || parts.some((p) => !p)) return null;
  let nativeId: string;
  try {
    nativeId = decodeURIComponent(parts[3]);
  } catch {
    return null;
  }
  return { provider: parts[0], meetingId: parts[1], platform: parts[2], nativeId };
}

/** Our platform names → Vexa's. */
const VEXA_PLATFORM = { meet: "google_meet", zoom: "zoom", teams: "teams" } as const;

// ---------------------------------------------------------------------------
// Status and failure mapping. Pure, so the table can be tested on its own.
// ---------------------------------------------------------------------------

/**
 * Provider wording → appendix 25.1. An unrecognised reason is `internal_error`,
 * and every occurrence of that is a gap in this table.
 */
export function mapFailure(reason: string): FailureCode {
  const s = reason.toLowerCase();
  if (/host.{0,40}(absent|not (yet )?(start|join|present|arriv))|meeting (has )?not (yet )?started|waiting for (the )?host/.test(s)) {
    return "host_absent";
  }
  if (/never.?admitted|not.?admitted|admission|waiting.?room|lobby|rejected|denied|declined/.test(s)) {
    return "not_admitted";
  }
  if (/removed|kicked|expelled|evicted/.test(s)) return "removed_by_host";
  if (/locked/.test(s)) return "meeting_locked";
  if (/unsupported|not supported/.test(s)) return "platform_unsupported";
  if (/invalid|not.?found|does not exist|no such meeting|malformed|bad.?(url|link)|incorrect passcode|wrong passcode/.test(s)) {
    return "invalid_join_url";
  }
  if (/time.?out|timed out/.test(s)) return "join_timeout";
  return "internal_error";
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

interface VexaMeeting {
  id?: number | string;
  status?: string;
  platform?: string;
  native_meeting_id?: string;
  start_time?: string | null;
  end_time?: string | null;
  data?: Record<string, unknown> | null;
  recordings?: unknown;
}

/** One Vexa meeting record → our bot state. */
export function mapVexaMeeting(meeting: VexaMeeting): BotState {
  const status = String(meeting.status ?? "").toLowerCase();
  const data = (meeting.data ?? {}) as Record<string, unknown>;
  const nestedMeeting = (data.meeting ?? {}) as Record<string, unknown>;
  const provenance =
    ((data.service_provenance ?? nestedMeeting.service_provenance) as Record<string, unknown> | undefined) ?? null;
  const transitions = Array.isArray(data.status_transition) ? (data.status_transition as Record<string, unknown>[]) : [];
  const lastTransition = transitions.at(-1) ?? {};
  const reason = [
    data.last_error,
    data.error_details,
    data.error,
    data.reason,
    data.completion_reason,
    data.failure_stage,
    lastTransition.reason,
    provenance?.bot_outcome,
  ]
    .map(text)
    .filter(Boolean)
    .join(" ");
  // The provider's own words become failure_detail: masked and kept short.
  const detail = redactString(reason).slice(0, 200);

  switch (status) {
    case "awaiting_admission":
      return { state: "waiting_room" };
    case "needs_help":
      // The bot is stuck and a human can help (admit it, answer a prompt).
      return { state: "waiting_room", needsHelp: true };
    case "active":
      return {
        state: "capturing",
        startedAt: meeting.start_time ?? (typeof lastTransition.timestamp === "string" ? lastTransition.timestamp : null),
      };
    case "stopping":
      return { state: "capturing", startedAt: meeting.start_time ?? null, ending: true };
    case "completed": {
      if (provenance?.bot_outcome === "never_admitted") {
        const code = mapFailure(reason);
        return {
          state: "failed",
          code: code === "host_absent" ? "host_absent" : "not_admitted",
          detail: detail || "never admitted",
        };
      }
      return { state: "done", endedAt: meeting.end_time ?? null, provenance };
    }
    case "failed":
      return { state: "failed", code: mapFailure(reason), detail: detail || "provider reported failure" };
    // requested, joining, and the planned idle/scheduled states.
    default:
      return { state: "joining" };
  }
}

// A segment time at or past this many seconds is a Unix time, not an offset:
// it is September 2001, and no meeting runs for 31 years.
const UNIX_SECONDS = 1e9;

function seconds(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * A Vexa transcript payload → segments, de-duplicated by segment id, in time order.
 *
 * Offsets are milliseconds from the meeting start. The hosted API sends segment
 * `start`/`end` as Unix seconds; older deployments send seconds from the start.
 * Unix times are rebased on the meeting's start_time (or, without one, on the
 * earliest segment) — left as they are they overflow every int column they
 * reach, and the idle-leave check that reads them fails on each scan.
 */
export function parseVexaTranscript(payload: unknown): ProviderTranscript {
  const body = (payload ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(body.segments) ? (body.segments as Record<string, unknown>[]) : [];
  const meetingStart = typeof body.start_time === "string" ? Date.parse(body.start_time) : NaN;
  const unixStarts = raw.map((s) => seconds(s.start)).filter((n): n is number => n !== null && n >= UNIX_SECONDS);
  const originMs = Number.isFinite(meetingStart) ? meetingStart : unixStarts.length ? Math.min(...unixStarts) * 1000 : 0;
  const offsetMs = (value: unknown): number => {
    const n = seconds(value);
    if (n === null) return 0;
    return Math.max(0, Math.round(n >= UNIX_SECONDS ? n * 1000 - originMs : n * 1000));
  };

  const byId = new Map<string, ProviderSegment>();
  raw.forEach((s, index) => {
    const content = String(s.text ?? "").trim();
    if (!content) return;
    const start = offsetMs(s.start);
    const end = Math.max(start, offsetMs(s.end));
    const speakerRaw = typeof s.speaker === "string" ? s.speaker.trim() : "";
    const confidence = typeof s.confidence === "number" ? Math.max(0, Math.min(1, s.confidence)) : null;
    // A live segment is rewritten as it completes; the later version wins.
    const id = s.segment_id !== undefined && s.segment_id !== null ? String(s.segment_id) : `${start}:${index}`;
    byId.set(id, {
      start_ms: start,
      end_ms: end,
      text: content,
      speaker: speakerRaw || null,
      confidence,
      language: typeof s.language === "string" ? s.language : null,
    });
  });
  return {
    segments: [...byId.values()].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms),
    startedAt: typeof body.start_time === "string" ? body.start_time : null,
    endedAt: typeof body.end_time === "string" ? body.end_time : null,
  };
}

interface VexaRecording {
  id?: number | string;
  meeting_id?: number | string;
  status?: string;
  media_files?: VexaMediaFile[];
  files?: VexaMediaFile[];
  media?: VexaMediaFile[];
  created_at?: string;
}

interface VexaMediaFile {
  id?: number | string;
  type?: string;
  media_type?: string;
  format?: string;
  content_type?: string;
}

/** Recordings wherever a payload keeps them: top level or under `data`. */
export function collectRecordings(payload: unknown): VexaRecording[] {
  const body = (payload ?? {}) as Record<string, unknown>;
  const data = (body.data ?? {}) as Record<string, unknown>;
  const out: VexaRecording[] = [];
  for (const source of [body.recordings, data.recordings]) {
    if (Array.isArray(source)) {
      for (const item of source) if (item && typeof item === "object") out.push(item as VexaRecording);
    }
  }
  return out;
}

const EXT_MIME: Record<string, string> = {
  webm: "audio/webm",
  weba: "audio/webm",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};

function mimeOf(res: Response, url: string, hint?: string | null): string {
  const header = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (header && header !== "application/octet-stream" && header !== "binary/octet-stream") return header;
  const ext = (hint ?? url.split("?")[0].split(".").pop() ?? "").toLowerCase();
  return EXT_MIME[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Vexa
// ---------------------------------------------------------------------------
function vexaAdapter(): BotAdapter {
  const base = env.vexaApiUrl;
  const baseOrigin = new URL(base).origin;
  const PENDING = new Set(["in_progress", "recording", "processing", "uploading", "pending", "queued", "started"]);

  /**
   * The key a path is sent on (env.ts: the hosted keys are scoped). Bot control
   * — everything under /bots — goes out on the Bot key; meeting data, recordings
   * included, on the Transcription key. Only VEXA_API_KEY set means one key for
   * both. Sending a read on the Bot key is what used to 403 every status poll,
   * fail the session, and have failSession stop the bot it had just started.
   */
  function keyFor(path: string): { key: string | undefined; name: string } {
    if (path.startsWith("/bots")) return { key: env.vexaApiKey, name: "VEXA_API_KEY" };
    return env.vexaTranscriptionApiKey
      ? { key: env.vexaTranscriptionApiKey, name: "VEXA_TRANSCRIPTION_API_KEY" }
      : { key: env.vexaApiKey, name: "VEXA_API_KEY" };
  }

  async function call(path: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<Response> {
    const { key, name } = keyFor(path);
    if (!key) throw problem.notConfigured(`Meeting bots (${name})`);
    const headers = new Headers(init.headers);
    headers.set("X-API-Key", key);
    headers.set("accept", "application/json");
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  }

  const isAuthFailure = (status: number) => status === 401 || status === 403;

  /**
   * call(), with a transport failure — a timeout, a reset — as a retryable
   * BotError rather than the raw exception. A missing key stays a
   * configuration problem.
   */
  async function request(
    path: string,
    init: RequestInit = {},
    timeoutMs = 30_000,
    code: FailureCode = "internal_error",
  ): Promise<Response> {
    try {
      return await call(path, init, timeoutMs);
    } catch (err) {
      if (err instanceof ProblemError) throw err;
      const kind = transportKind(err);
      log.warn("vexa request did not complete", { path: path.split("?")[0], kind });
      throw new BotError(code, `provider unreachable (${kind})`, true);
    }
  }

  /**
   * A refused call as a BotError. 401/403 is the key — wrong or revoked — and
   * no retry can fix it, so it is not retryable and names the cause for the
   * operator; 408, 429 and 5xx pass; any other status is our request's fault.
   * The provider's words go to the log, not the message.
   */
  async function refusal(res: Response, what: string): Promise<BotError> {
    const { detail } = await readRefusal("vexa", res, { call: what });
    if (isAuthFailure(res.status)) {
      return new BotError("internal_error", `provider refused the credentials (${res.status})`, false);
    }
    return new BotError("internal_error", `vexa ${what} ${detail}`, res.status === 408 || res.status === 429 || res.status >= 500);
  }

  /** request(), where a refused key throws rather than reading as "nothing there". */
  async function authorised(what: string, path: string, timeoutMs = 30_000): Promise<Response> {
    const res = await request(path, {}, timeoutMs);
    if (isAuthFailure(res.status)) throw await refusal(res, what);
    return res;
  }

  /** A download's bytes, with a transport failure as a retryable BotError. */
  async function bytes(res: Response): Promise<Buffer> {
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      const kind = transportKind(err);
      log.warn("vexa recording download did not complete", { kind });
      throw new BotError("internal_error", `recording download failed (${kind})`, true);
    }
  }

  async function readJson<T>(res: Response): Promise<T | null> {
    try {
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  function handle(externalBotId: string): BotHandle {
    const h = decodeBotId(externalBotId);
    if (!h || h.provider !== "vexa") throw new BotError("internal_error", "not a Vexa bot id", false);
    return h;
  }

  const botPath = (h: BotHandle) => `/bots/${encodeURIComponent(h.platform)}/${encodeURIComponent(h.nativeId)}`;

  /** A 409's body may name the meeting; otherwise find the live one by listing. */
  async function adoptExisting(conflictBody: string, platform: string, nativeId: string): Promise<string | null> {
    try {
      const parsed = JSON.parse(conflictBody) as Record<string, unknown>;
      const detail = (parsed.detail ?? {}) as Record<string, unknown>;
      const id = parsed.meeting_id ?? detail.meeting_id ?? (parsed.meeting as Record<string, unknown> | undefined)?.id;
      if (id !== undefined && id !== null && String(id)) return String(id);
    } catch {
      /* not JSON; list instead */
    }
    const res = await request("/meetings", {}, 30_000, "dispatch_timeout");
    if (!res.ok) return null;
    const json = await readJson<unknown>(res);
    const list = (Array.isArray(json) ? json : ((json as { meetings?: unknown[] } | null)?.meetings ?? [])) as VexaMeeting[];
    const live = list
      .filter(
        (m) =>
          m.platform === platform &&
          String(m.native_meeting_id ?? "") === nativeId &&
          !["completed", "failed"].includes(String(m.status ?? "").toLowerCase()),
      )
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
    return live[0]?.id !== undefined ? String(live[0].id) : null;
  }

  /** Downloads a recording URL. The API key goes only to the provider's own origin. */
  async function download(rawUrl: string, hint?: string | null): Promise<{ body: Buffer; mime: string } | null> {
    const url = new URL(rawUrl, `${base}/`);
    const sameOrigin = url.origin === baseOrigin;
    // A recording is meeting data: it reads on the Transcription key.
    const { key } = keyFor("/recordings");
    let res: Response;
    try {
      res = await fetch(url, {
        headers: sameOrigin && key ? { "X-API-Key": key } : undefined,
        signal: AbortSignal.timeout(15 * 60_000),
      });
    } catch (err) {
      const kind = transportKind(err);
      log.warn("vexa recording download did not complete", { same_origin: sameOrigin, kind });
      throw new BotError("internal_error", `recording download failed (${kind})`, true);
    }
    // Only the provider's own origin sees our key, so only there is a 401 about it.
    if (sameOrigin && isAuthFailure(res.status)) throw await refusal(res, "recording download");
    if (!res.ok) return null;
    const body = await bytes(res);
    if (body.length === 0) return null;
    return { body, mime: mimeOf(res, url.pathname, hint) };
  }

  return {
    name: "vexa",
    supportsLiveTranscript: true,
    supportsAnnounce: env.vexaChatEnabled,

    async dispatch(input) {
      const parsed = parseMeetingUrl(input.joinUrl);
      if (!parsed.ok) throw new BotError(parsed.code, "The link names no joinable meeting.", false);
      const target = parsed.target;
      const platform = VEXA_PLATFORM[target.platform];

      const body: Record<string, unknown> = {
        platform,
        native_meeting_id: target.nativeId,
        bot_name: input.displayName,
        task: "transcribe",
        transcribe_enabled: true,
        recording_enabled: true,
      };
      if (target.passcode) body.passcode = target.passcode;
      // Teams: sending the full URL settles host and passcode together.
      if (target.platform === "teams") body.meeting_url = target.meetingUrl;
      if (target.baseHost) body.teams_base_host = target.baseHost;
      if (input.language) body.language = input.language;

      const res = await request("/bots", { method: "POST", body: JSON.stringify(body) }, 30_000, "dispatch_timeout");

      if (res.ok) {
        const json = await readJson<{ id?: number | string }>(res);
        if (json?.id === undefined || json.id === null) {
          throw new BotError("dispatch_timeout", "provider accepted the bot but returned no meeting id", true);
        }
        return {
          externalBotId: encodeBotId({ provider: "vexa", meetingId: String(json.id), platform, nativeId: target.nativeId }),
          adopted: false,
        };
      }

      const text = await res.text().catch(() => "");
      if (res.status === 409) {
        // A bot is already there — ours from a retried dispatch, most likely.
        // Adopt it rather than sending a second one. NFR-023
        const existing = await adoptExisting(text, platform, target.nativeId);
        if (existing) {
          return {
            externalBotId: encodeBotId({ provider: "vexa", meetingId: existing, platform, nativeId: target.nativeId }),
            adopted: true,
          };
        }
        throw new BotError("dispatch_timeout", "409 from provider but no active meeting to adopt", true);
      }
      // The body classifies the refusal below; the message keeps only its status and code.
      const { detail } = noteRefusal("vexa", res.status, text, { call: "dispatch" });
      if (res.status === 429 || res.status >= 500) {
        // Concurrency limit, or the provider's speech service is down. Both pass.
        throw new BotError("dispatch_timeout", `provider ${detail}`, true);
      }
      if (isAuthFailure(res.status)) {
        throw new BotError("internal_error", `provider refused the credentials (${res.status})`, false);
      }
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        const code = /platform/i.test(text) && /support/i.test(text) ? "platform_unsupported" : "invalid_join_url";
        throw new BotError(code, `provider rejected the meeting: ${detail}`, false);
      }
      throw new BotError("dispatch_timeout", `provider ${detail}`, true);
    },

    async status(externalBotId) {
      const h = handle(externalBotId);
      const res = await request(`/meetings/${encodeURIComponent(h.meetingId)}`);
      if (res.status === 404) {
        return { state: "failed", code: "internal_error", detail: "the provider has no record of this meeting" };
      }
      if (isAuthFailure(res.status)) {
        // Not retried. The scan calls this every minute and would retry a
        // refused key for as long as the meeting ran, unrecorded; the session
        // fails instead, with a detail an operator can act on.
        await readRefusal("vexa", res, { call: "status" });
        return { state: "failed", code: "internal_error", detail: `provider refused the credentials (${res.status})` };
      }
      if (!res.ok) throw await refusal(res, "status");
      const meeting = await readJson<VexaMeeting>(res);
      if (!meeting || typeof meeting !== "object") {
        throw new BotError("internal_error", "vexa status returned a malformed payload", true);
      }
      return mapVexaMeeting(meeting);
    },

    async leave(externalBotId) {
      const h = handle(externalBotId);
      try {
        const res = await call(botPath(h), { method: "DELETE" });
        // 404/409: already gone or already stopping. Both are the outcome wanted.
        if (!res.ok && res.status !== 404 && res.status !== 409) {
          console.warn(`[bot] leave ${h.meetingId}: provider ${res.status}`);
        }
      } catch (err) {
        if (err instanceof ProblemError) throw err;
        console.warn(`[bot] leave ${h.meetingId}:`, (err as Error).message);
      }
    },

    async fetchRecording(externalBotId) {
      const h = handle(externalBotId);
      const candidates: VexaRecording[] = [];

      // A refused key throws at every step here (authorised): read as "no
      // recording", it would settle the meeting on the provider transcript or
      // fail it with the wrong code.
      const meeting = await authorised("recording", `/meetings/${encodeURIComponent(h.meetingId)}`);
      if (meeting.ok) candidates.push(...collectRecordings(await readJson(meeting)));
      if (!candidates.length) {
        const transcript = await authorised("recording", `/transcripts/by-id/${encodeURIComponent(h.meetingId)}`);
        if (transcript.ok) candidates.push(...collectRecordings(await readJson(transcript)));
      }
      if (!candidates.length) {
        const list = await authorised("recording", `/recordings?meeting_id=${encodeURIComponent(h.meetingId)}`);
        if (list.ok) {
          const json = await readJson<unknown>(list);
          const items = (Array.isArray(json)
            ? json
            : ((json as { recordings?: unknown[]; items?: unknown[] } | null)?.recordings ??
              (json as { items?: unknown[] } | null)?.items ??
              [])) as VexaRecording[];
          candidates.push(
            ...items.filter((r) => r && (r.meeting_id === undefined || r.meeting_id === null || String(r.meeting_id) === h.meetingId)),
          );
        }
      }
      if (!candidates.length) return { state: "none" };

      const recording =
        candidates.filter((r) => r.id !== undefined && r.id !== null).sort((a, b) => Number(b.id) - Number(a.id))[0] ??
        candidates[0];
      const status = String(recording.status ?? "").toLowerCase();
      if (PENDING.has(status)) return { state: "pending", detail: status };
      if (recording.id === undefined || recording.id === null) return { state: "pending", detail: "no recording id yet" };
      const rid = encodeURIComponent(String(recording.id));

      // The mixed-audio master first: one file, the whole meeting.
      const master = await authorised("recording", `/recordings/${rid}/master?type=audio`, 120_000);
      if (master.ok) {
        const json = await readJson<{ raw_url?: string; url?: string; download_url?: string }>(master);
        const url = json?.raw_url ?? json?.url ?? json?.download_url;
        if (url) {
          const got = await download(url);
          if (got) return { state: "ready", ...got, recordingId: String(recording.id) };
        }
      }

      // Otherwise a media file, audio preferred.
      const files = recording.media_files ?? recording.files ?? recording.media ?? [];
      const ordered = [...files].sort((a, b) => {
        const audio = (f: VexaMediaFile) => /audio/i.test(`${f.type ?? ""} ${f.media_type ?? ""} ${f.content_type ?? ""}`);
        return Number(audio(b)) - Number(audio(a));
      });
      for (const file of ordered) {
        if (file.id === undefined || file.id === null) continue;
        const res = await authorised("recording", `/recordings/${rid}/media/${encodeURIComponent(String(file.id))}/raw`, 15 * 60_000);
        if (!res.ok) continue;
        const body = await bytes(res);
        if (body.length === 0) continue;
        return {
          state: "ready",
          body,
          mime: mimeOf(res, "", file.format ?? null),
          recordingId: String(recording.id),
        };
      }
      return { state: "pending", detail: "recording listed but not yet downloadable" };
    },

    async transcript(externalBotId) {
      const h = handle(externalBotId);
      let res = await request(`/transcripts/by-id/${encodeURIComponent(h.meetingId)}`);
      if (res.status === 404) res = await request(`/transcripts/${encodeURIComponent(h.platform)}/${encodeURIComponent(h.nativeId)}`);
      if (res.status === 404) return { segments: [], startedAt: null, endedAt: null };
      if (!res.ok) throw await refusal(res, "transcript");
      const json = await readJson<unknown>(res);
      if (!json || typeof json !== "object") throw new BotError("internal_error", "vexa transcript returned a malformed payload", true);
      return parseVexaTranscript(json);
    },

    async participants(externalBotId) {
      const h = handle(externalBotId);
      const res = await request(`/meetings/${encodeURIComponent(h.platform)}/${encodeURIComponent(h.nativeId)}/participants`);
      if (res.status === 404) return [];
      if (!res.ok) throw await refusal(res, "participants");
      const json = await readJson<{ participants?: Record<string, unknown>[] }>(res);
      if (!json || typeof json !== "object") {
        throw new BotError("internal_error", "vexa participants returned a malformed payload", true);
      }
      return (json.participants ?? [])
        .map((p) => ({
          name: String(p.name ?? "").trim(),
          email: typeof p.email === "string" && p.email.includes("@") ? p.email.trim().toLowerCase() : null,
          source: typeof p.source === "string" ? p.source : null,
          response: typeof p.response_status === "string" ? p.response_status : null,
        }))
        .filter((p) => p.name || p.email);
    },

    async announce(externalBotId, message) {
      // The open core answers 404 on chat; only a deployment that adds it says so.
      if (!env.vexaChatEnabled) return { sent: false, reason: "unsupported" };
      const h = handle(externalBotId);
      try {
        const res = await call(`${botPath(h)}/chat`, { method: "POST", body: JSON.stringify({ text: message }) });
        if (res.ok) return { sent: true };
        if (res.status === 404 || res.status === 405 || res.status === 501) return { sent: false, reason: "unsupported" };
        return { sent: false, reason: "failed" };
      } catch {
        return { sent: false, reason: "failed" };
      }
    },
  };
}

/**
 * No provider configured. Dispatch fails loudly with a configuration problem
 * rather than leaving a session in `dispatching` until the sweeper times it out
 * — a silent stall is much harder to diagnose than a 503.
 */
function noneAdapter(): BotAdapter {
  return {
    name: "none",
    supportsLiveTranscript: false,
    supportsAnnounce: false,
    async dispatch() {
      throw problem.notConfigured("Meeting bots (BOT_PROVIDER)");
    },
    async status() {
      return { state: "failed", code: "internal_error", detail: "no bot provider configured" };
    },
    async leave() {},
    async fetchRecording() {
      return { state: "none" };
    },
    async transcript() {
      return { segments: [], startedAt: null, endedAt: null };
    },
    async participants() {
      return [];
    },
    async announce() {
      return { sent: false, reason: "unsupported" };
    },
  };
}

/** A silent mono 16 kHz WAV of the given length: enough for ingest to probe and transcode. */
function silentWav(seconds: number): Buffer {
  const dataBytes = seconds * 16000 * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

/** Deterministic stub: joins, waits briefly to be admitted, captures, ends. */
function stubAdapter(): BotAdapter {
  const started = new Map<string, number>();
  const age = (id: string) => Date.now() - (started.get(id) ?? Date.now() - 60_000);
  return {
    name: "stub/bot-v2",
    supportsLiveTranscript: true,
    supportsAnnounce: false,
    async dispatch(input) {
      const id = encodeBotId({ provider: "stub", meetingId: input.sessionId, platform: "google_meet", nativeId: "stub-meet-001" });
      started.set(id, Date.now());
      return { externalBotId: id, adopted: false };
    },
    async status(externalBotId) {
      const t = age(externalBotId);
      if (t < 2_000) return { state: "joining" };
      if (t < 4_000) return { state: "waiting_room" };
      if (t < 8_000) return { state: "capturing", startedAt: new Date(Date.now() - t + 4_000).toISOString() };
      return { state: "done", endedAt: new Date().toISOString(), provenance: { bot_outcome: "served" } };
    },
    async leave() {},
    async fetchRecording() {
      return { state: "ready", body: silentWav(5), mime: "audio/wav", recordingId: "stub" };
    },
    async transcript() {
      return {
        startedAt: null,
        endedAt: null,
        segments: [
          { start_ms: 0, end_ms: 3800, text: "תודה שהצטרפתם, נתחיל בסקירה", speaker: "דנה כהן", confidence: 0.9, language: "he" },
          { start_ms: 4000, end_ms: 7800, text: "המספרים של הרבעון נראים טוב", speaker: "יוסי לוי", confidence: 0.9, language: "he" },
          { start_ms: 8000, end_ms: 11800, text: "אשלח סיכום אחרי הפגישה", speaker: "דנה כהן", confidence: 0.9, language: "he" },
        ],
      };
    },
    async participants() {
      return [
        { name: "דנה כהן", email: "dana@example.com", source: "invite", response: "accepted" },
        { name: "יוסי לוי", email: null, source: "speaker", response: null },
      ];
    },
    async announce() {
      return { sent: false, reason: "unsupported" };
    },
  };
}

const cached = new Map<string, BotAdapter>();

/** Stored handles retain their provider when the deployment switches suppliers. */
export function bot(externalBotId?: string | null): BotAdapter {
  const provider = env.useStubProviders ? "stub" : externalBotId ? decodeBotId(externalBotId)?.provider ?? "none" : env.botProvider;
  const existing = cached.get(provider);
  if (existing) return existing;
  const adapter = provider === "stub" ? stubAdapter()
    : provider === "meetstream" ? meetstreamAdapter()
    : provider === "attendee" ? attendeeAdapter()
    : provider === "skribby" ? skribbyAdapter()
    : provider === "browser" ? browserRecorderAdapter()
    : provider === "vexa" ? vexaAdapter()
    : noneAdapter();
  cached.set(provider, adapter);
  return adapter;
}
