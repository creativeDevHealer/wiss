import "server-only";
import { env } from "../env";
import { hmacHex, sha256 } from "../crypto";
import { parseMeetingUrl } from "../meetingLinks";
import { problem } from "../problem";
import { log } from "../log";
import { ObjectTooLargeError } from "../storage";
import { downloadArtifact, readRecording } from "./artifact";
import { meetstreamAudioBridgeToken, meetstreamEventsToken, meetstreamLiveToken } from "./meetstream-live";
import { withService } from "../db";
import { botChatSeen, eventPresence } from "../meetstream-events";
import { teamsGuestName } from "./skribby";
import { BotError, decodeBotId, encodeBotId, mapFailure, type BotAdapter, type BotAnnouncementResult, type BotPresence, type BotState, type ProviderTranscript } from "./bot";
import { parseObject, providerErrorCode, transportKind } from "./failure";

interface MeetstreamDetails {
  BotID: string;
  Status: string;
  BotMessage?: string | null;
  RequestPayload?: unknown;
  StartTime?: string | null;
  EndTime?: string | null;
  StatusTimeline?: Record<string, unknown>;
}

const BOT_ID = /^[\w-]{1,128}$/;
const EMPTY_TRANSCRIPT: ProviderTranscript = { segments: [], startedAt: null, endedAt: null };
const ENDED = new Set(["stopped", "mediaprocessing", "done", "mediaexpired"]);
/**
 * MeetStream's in-call recording limit: the longest plan cap (2 h) plus a
 * minute, which MeetStream accepts (600–18 000 s). The plan cap itself is
 * Wiss's to enforce (capture_scan); the silence timer is a separate, shorter
 * setting (env.meetstreamVoiceInactivitySeconds, at most 1800).
 */
const RECORDING_LIMIT_SECONDS = 7260;
/**
 * MeetStream's ceiling on the lobby wait, by platform: a Google Meet bot asked
 * to wait longer is refused outright ("waiting_room_timeout for GMeet must not
 * exceed 600 seconds", 2026-10-12), and so is the meeting. Teams took 900.
 */
const WAITING_ROOM_MAX_SECONDS: Partial<Record<string, number>> = { meet: 600 };

/**
 * The bot's name as MeetStream takes it. Teams allows only letters, numbers,
 * spaces and - ' . _ @ (refused with 400 otherwise), so a bracketed word moves
 * after a dash, as for Skribby; other platforms keep the name as configured.
 */
export function meetstreamBotName(name: string, platform: string): string {
  if (platform !== "teams") return name;
  return teamsGuestName(name).replace(/[^\p{L}\p{N} \-'._@]/gu, "").replace(/\s+/g, " ").trim() || "Wiss";
}

/** The realtime participant events asked for (recording_config.realtime_endpoints). */
const REALTIME_EVENTS = ["participant_events.join", "participant_events.leave", "participant_events.chat_message"];
/** A refusal naming one of these is about the realtime events, which are dropped before anything else. */
const REALTIME_FIELDS = ["realtime_endpoints", "participant_events", "chat_message"];

function validationMessage(body: string): string {
  const value = parseObject(body)?.message;
  return typeof value === "string" ? value.toLowerCase() : "";
}

/** The request fields a validation refusal names, from a fixed list; its prose is never kept. */
function validationFields(body: string): string[] {
  const message = validationMessage(body);
  return [
    "deepgram_streaming", "live_transcription_required", "webhook_url", "recording_config",
    "provider", "api key", "meeting_link", "bot_name", "bot_image_url", "callback_url",
    "automatic_leave", "waiting_room_timeout", "no_one_joined_timeout", "everyone_left_timeout",
    "voice_inactivity_timeout", "in_call_recording_timeout", "recording_permission_denied_timeout",
    // Why a live request is refused: a setting MeetStream does not accept for
    // deepgram_streaming, or the language itself. Names only, never the text.
    "language", "hebrew", "model", "nova", "transcription_mode", "punctuate", "smart_format",
    "endpointing", "vad_events", "utterance_end_ms", "encoding", "channels", "idempotency", "deduplication_key",
    "realtime_endpoints", "participant_events", "chat_message", "join_at",
  ].filter(field => message.includes(field));
}

/** Provider messages may echo keys, callback tokens or meeting content. Emit only fixed hints. */
function validationDetail(body: string): string {
  const message = validationMessage(body);
  const fields = validationFields(body);
  const reason = /unsupported|unconfigured|not configured|not supported/.test(message)
    ? "unsupported_or_unconfigured"
    : /required|missing|must be provided/.test(message) ? "missing_configuration" : "validation_failed";
  return `${reason}${fields.length ? `; fields=${fields.join(",")}` : ""}`;
}

function recordingRequest(value: MeetstreamDetails): Record<string, unknown> | null {
  let payload = value.RequestPayload;
  if (typeof payload === "string") return parseObject(payload);
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
}

function usesStreaming(value: MeetstreamDetails): boolean {
  const config = recordingRequest(value) as { recording_config?: { transcript?: { provider?: Record<string, unknown> } } } | null;
  return !!config?.recording_config?.transcript?.provider?.deepgram_streaming;
}

function usesAudioBridge(value: MeetstreamDetails): boolean {
  const config = recordingRequest(value) as { live_audio_required?: { websocket_url?: unknown } } | null;
  return typeof config?.live_audio_required?.websocket_url === "string" && config.live_audio_required.websocket_url.startsWith("wss://");
}

/**
 * Whether this bot was created with a join message, which MeetStream posts
 * itself on admission. The stored create_bot request is read too, in case the
 * detail omits the top-level copy: a miss here posts the invitation twice.
 */
function hasJoinMessage(value: MeetstreamDetails): boolean {
  const requested = (recordingRequest(value) as { bot_message?: unknown } | null)?.bot_message;
  return [value.BotMessage, requested].some(message => typeof message === "string" && !!message.trim());
}

function date(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Leaving and media processing must never be treated as an available recording. */
export function mapMeetstreamBot(value: MeetstreamDetails): BotState {
  const status = value.Status.toLowerCase();
  if (status === "inwaitingroom") return { state: "waiting_room" };
  if (["inmeeting", "recording", "recordingpermissionallowed", "leaving"].includes(status)) {
    return {
      state: "capturing", startedAt: date(value.StartTime), ending: status === "leaving",
      // Persisted provider configuration, not a chat-delivery receipt.
      ...(hasJoinMessage(value) ? { joinMessageConfigured: true } : {}),
    };
  }
  if (ENDED.has(status)) return { state: "done", endedAt: date(value.EndTime), provenance: { status: value.Status } };
  if (["denied", "notallowed", "recordingpermissiondenied"].includes(status)) {
    return { state: "failed", code: "not_admitted", detail: `meeting bot ${status}` };
  }
  if (status === "error") return { state: "failed", code: "internal_error", detail: "meeting bot reported an error" };
  // A scheduled bot cancelled before it was dispatched never joins.
  if (status === "cancelled") return { state: "failed", code: "internal_error", detail: "meeting bot was cancelled before joining" };
  // "Scheduled" (join_at in the future) and every not-yet-admitted state.
  return { state: "joining" };
}

/** The formatted transcript uses seconds, unlike some providers' raw word payloads. */
export function parseMeetstreamTranscript(payload: unknown): ProviderTranscript {
  if (!Array.isArray(payload)) throw new BotError("internal_error", "meetstream transcript returned a malformed payload", true);
  const segments: ProviderTranscript["segments"] = [];
  for (const value of payload) {
    if (!value || typeof value !== "object") continue;
    const s = value as Record<string, unknown>;
    if (typeof s.transcript !== "string" || !s.transcript.trim()) continue;
    if (typeof s.start_time !== "number" || typeof s.end_time !== "number" || !Number.isFinite(s.start_time) || !Number.isFinite(s.end_time)) continue;
    const start = Math.max(0, Math.round(s.start_time * 1000));
    segments.push({
      start_ms: start,
      end_ms: Math.max(start, Math.round(s.end_time * 1000)),
      text: s.transcript.trim(),
      speaker: typeof s.speaker === "string" ? s.speaker.trim() || null : null,
      confidence: null,
      language: null,
    });
  }
  return { ...EMPTY_TRANSCRIPT, segments: segments.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms) };
}

/**
 * A participant status that means the person is no longer in the meeting,
 * matched word by word after LeftMeeting becomes Left_Meeting. Only clear
 * departures: "inactive" or "idle" can describe someone still there.
 */
const GONE_STATUS = /(^|[^a-z])(left|leave|leaving|disconnected|removed|kicked|offline|ended|exited|gone|dropped)([^a-z]|$)/i;
const NOT_IN_STATUS = /(^|[^a-z])not_?(in|present|joined)([^a-z]|$)/i;
/** A status that says the person is there now; it outranks any leftover leave time. */
const PRESENT_STATUS = /(^|[^a-z])(active|joined|in_?meeting|in_?call|present|connected|online|speaking|muted|unmuted)([^a-z]|$)/i;
/** Timestamp fields, in either naming style: leave_call_time, leftAt, join_time. */
const LEAVE_TIME_KEY = /^(leave|left)(_?call)?_?(time|at|timestamp)$/i;
const JOIN_TIME_KEY = /^(join|joined)(_?call)?_?(time|at|timestamp)$/i;
/** A boolean for being in the meeting: in_meeting, isInCall, is_present. */
const PRESENT_FLAG_KEY = /^(is_?)?(in_?(meeting|call)|present)$/i;
/**
 * Other notetakers. Two recording bots would otherwise keep each other in an
 * empty meeting; "notetaker" also covers this bot under any display name.
 */
const BOT_NAME = /^העוזר של\s+|(^|[^a-z])(notetaker|note taker|otter(\.ai)?|fireflies|fathom|read\.ai|tl;?dv|meetgeek|avoma|bot)([^a-z]|$)/i;

/** A timestamp as milliseconds, or null for a placeholder ("None", "", 0) that names no time. */
function instant(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !/\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** "Name (You)" and "Name" are the same entry; so is a renamed "Wiss Notetaker". */
function sameName(a: string, b: string): boolean {
  const bare = (n: string) => n.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
  return !!bare(a) && bare(a) === bare(b);
}

/**
 * Who get_participants says is still in the meeting. MeetStream lists
 * participants with a status. A person counts as gone only on clear evidence
 * — a departure status, a not-in-meeting flag, or a leave time later than
 * their join time — and a status saying they are there outranks a stale leave
 * time. This bot's own entry and other notetakers never count.
 */
export function meetstreamPresence(payload: unknown[], botName: string): BotPresence {
  const keys = new Set<string>();
  const statuses = new Set<string>();
  let humans = 0;
  let present = 0;
  for (const value of payload) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const p = value as Record<string, unknown>;
    for (const key of Object.keys(p)) keys.add(key);
    const name = [p.fullName, p.displayName, p.name].find((n): n is string => typeof n === "string" && !!n.trim());
    if (p.is_bot === true || p.isBot === true || (name && (sameName(name, botName) || BOT_NAME.test(name)))) continue;
    humans++;
    const status = typeof p.status === "string" ? p.status.trim() : "";
    if (status) statuses.add(status.toLowerCase().slice(0, 32));
    const words = status.replace(/([a-z])([A-Z])/g, "$1_$2");
    const entries = Object.entries(p);
    const flag = entries.find(([key, v]) => PRESENT_FLAG_KEY.test(key) && typeof v === "boolean")?.[1] as boolean | undefined;
    const latest = (key: RegExp) => Math.max(-1, ...entries.filter(([k]) => key.test(k)).map(([, v]) => instant(v) ?? -1));
    const leftAt = latest(LEAVE_TIME_KEY);
    let gone: boolean;
    if (GONE_STATUS.test(words) || NOT_IN_STATUS.test(words)) gone = true;
    else if (PRESENT_STATUS.test(words) || flag === true) gone = false;
    else gone = flag === false || (leftAt > 0 && leftAt > latest(JOIN_TIME_KEY));
    if (!gone) present++;
  }
  return { humans, present, shape: { keys: [...keys].sort().slice(0, 40), statuses: [...statuses].sort().slice(0, 10) } };
}

/**
 * A UUID made from a stable string. MeetStream documents Idempotency-Key as a
 * UUID; the same request shape for the same dispatch always yields the same one.
 */
export function idempotencyUuid(key: string): string {
  const h = sha256(key).slice(0, 32).split("");
  h[12] = "5"; // version 5 (name-based)
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16); // RFC 4122 variant
  const x = h.join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export function meetstreamAdapter(): BotAdapter {
  const imageUrl = () => env.botImageUrl ?? (env.appUrl.startsWith("https://") ? `${env.appUrl.replace(/\/+$/, "")}/brand/wiss-meeting-cover-video.png` : undefined);
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!env.meetstreamApiKey) throw problem.notConfigured("Meeting bots (MEETSTREAM_API_KEY)");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Token ${env.meetstreamApiKey}`);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    try {
      return await fetch(`${env.meetstreamApiUrl}${path}`, { ...init, headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new BotError("internal_error", `provider unreachable (${transportKind(err)})`, true);
    }
  }

  /** `text` is the body when the caller has already read it to decide on a fallback. */
  async function refusal(res: Response, action: string, text?: string): Promise<BotError> {
    const body = text ?? await res.text().catch(() => "");
    const code = providerErrorCode(body);
    const detail = res.status === 400 ? validationDetail(body) : code;
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    if (res.status === 401 || res.status === 403) return new BotError("internal_error", `provider refused the credentials (${res.status})`, false);
    return new BotError(code ? mapFailure(code) : "internal_error", `meetstream ${action} ${res.status}${detail ? ` (${detail})` : ""}`, retryable);
  }

  async function json(res: Response): Promise<unknown> {
    try { return await res.json(); } catch {
      throw new BotError("internal_error", "meetstream returned a malformed payload", true);
    }
  }

  async function object(res: Response): Promise<Record<string, unknown>> {
    const value = await json(res);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new BotError("internal_error", "meetstream returned a malformed payload", true);
  }

  function pathFor(externalBotId: string): string {
    const handle = decodeBotId(externalBotId);
    if (handle?.provider !== "meetstream" || !BOT_ID.test(handle.meetingId)) throw new BotError("internal_error", "not a MeetStream bot id", false);
    return `/bots/${handle.meetingId}`;
  }

  function audioBridge(sessionId: string): string | undefined {
    if (!env.meetstreamAudioBridgeUrl && !env.meetstreamAudioBridgeSecret) return undefined;
    if (!env.meetstreamAudioBridgeUrl || !env.meetstreamAudioBridgeSecret) {
      throw problem.notConfigured("MeetStream audio bridge");
    }
    let url: URL;
    try { url = new URL(env.meetstreamAudioBridgeUrl); }
    catch { throw problem.notConfigured("MeetStream audio bridge URL"); }
    if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash) {
      throw problem.notConfigured("MeetStream audio bridge WSS URL");
    }
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("token", meetstreamAudioBridgeToken(env.meetstreamAudioBridgeSecret, sessionId, "connect"));
    return url.href;
  }

  async function details(externalBotId: string): Promise<MeetstreamDetails> {
    const res = await request(`${pathFor(externalBotId)}/detail`);
    if (!res.ok) throw await refusal(res, "details");
    const body = await object(res);
    const data = body.bot_details as MeetstreamDetails | undefined;
    if (!data || data.BotID !== decodeBotId(externalBotId)?.meetingId || typeof data.Status !== "string") {
      throw new BotError("internal_error", "meetstream details returned a malformed payload", true);
    }
    return data;
  }

  async function presence(id: string): Promise<BotPresence | null> {
    const res = await request(`${pathFor(id)}/get_participants`);
    if (res.status === 404 || res.status === 410) {
      // Said once per scan: whether MeetStream lists participants mid-meeting
      // at all is what decides if this check can work.
      log.info("meetstream participants unavailable", { status: res.status });
      return null;
    }
    if (!res.ok) throw await refusal(res, "participants");
    const body = await json(res);
    if (!Array.isArray(body)) throw new BotError("internal_error", "meetstream participants returned a malformed payload", true);
    return meetstreamPresence(body, env.botDisplayName);
  }

  return {
    name: "meetstream",
    supportsLiveTranscript: false,
    supportsAnnounce: true,

    async dispatch(input) {
      const parsed = parseMeetingUrl(input.joinUrl);
      if (!parsed.ok) throw new BotError(parsed.code, "invalid meeting URL", false);
      const target = parsed.target;
      if (!target.meetingUrl.startsWith("https://")) throw new BotError("invalid_join_url", "meeting URL must be HTTPS", false);
      const image = imageUrl();
      if (image && !/^https:\/\//i.test(image)) throw problem.notConfigured("Meeting bot image (BOT_IMAGE_URL must be HTTPS)");
      let callback: string | undefined;
      if (env.meetstreamCallbackSecret && env.appUrl.startsWith("https://")) {
        const url = new URL("/api/v1/webhooks/bots", env.appUrl);
        url.searchParams.set("provider", "meetstream");
        url.searchParams.set("session_id", input.sessionId);
        url.searchParams.set("token", hmacHex(env.meetstreamCallbackSecret, input.sessionId));
        callback = url.href;
      }
      const bridge = audioBridge(input.sessionId);
      // Nova-3 supports both application languages. The bridge takes priority
      // when configured because it does not depend on a MeetStream STT add-on.
      const live = !bridge && env.meetstreamLiveTranscript &&
        !!input.language && env.meetstreamLiveLanguages.includes(input.language) && !!callback;
      const liveUrl = new URL("/api/v1/webhooks/meetstream/transcript", env.appUrl);
      if (live) {
        liveUrl.searchParams.set("session_id", input.sessionId);
        liveUrl.searchParams.set("token", meetstreamLiveToken(env.meetstreamCallbackSecret!, input.sessionId));
      }
      const dedupe = input.attempt ? `wiss:${input.sessionId}:${input.attempt}` : `wiss:${input.sessionId}`;
      // Live participant joins, leaves and chat messages, to a session-bound
      // webhook (MeetStream does not sign them).
      let eventsUrl: string | undefined;
      if (env.meetstreamRealtimeEvents && env.meetstreamCallbackSecret && env.appUrl.startsWith("https://")) {
        const url = new URL("/api/v1/webhooks/meetstream/events", env.appUrl);
        url.searchParams.set("session_id", input.sessionId);
        url.searchParams.set("token", meetstreamEventsToken(env.meetstreamCallbackSecret, input.sessionId));
        eventsUrl = url.href;
      }
      // A calendar meeting is booked with join_at: MeetStream dispatches a
      // scheduled bot about two minutes before that time, its punctual and
      // fastest start. Too close to it, or a link sent by hand, joins at once.
      let joinAt: string | undefined;
      if (env.meetstreamScheduledJoin && input.startsAt) {
        const at = Date.parse(input.startsAt) - env.meetstreamJoinEarlySeconds * 1000;
        if (Number.isFinite(at) && at - Date.now() >= 30_000) joinAt = new Date(at).toISOString();
      }
      const create = (streaming: boolean, realtime: boolean) => request("/bots/create_bot", {
        method: "POST",
        // MeetStream's idempotency is this header (its own client sends it; a
        // repeat returns the original bot as 507). One key per request shape:
        // a key is not reused with a different body, so a refused variant's
        // answer can never be replayed to the fallback that follows it.
        headers: {
          "idempotency-key": idempotencyUuid(
            `${dedupe}|${streaming ? "live" : "post"}|${realtime ? "events" : "quiet"}${joinAt ? `|at:${joinAt}` : ""}`,
          ),
        },
        body: JSON.stringify({
          meeting_link: target.meetingUrl,
          bot_name: meetstreamBotName(input.displayName, target.platform),
          bot_message: input.joinMessage || undefined,
          // Shows as the bot's camera tile from the moment it joins.
          bot_image_url: image,
          video_required: input.recordVideo === true,
          join_at: joinAt,
          // Stable for one dispatch, including worker retries and the
          // fallbacks below, so a repeat adopts the bot the first request
          // created. A user's retry is a new dispatch with its own key; on the
          // session's key MeetStream returned the earlier, finished bot.
          deduplication_key: dedupe,
          custom_attributes: { session_id: input.sessionId },
          callback_url: callback,
          live_audio_required: bridge ? { websocket_url: bridge } : undefined,
          live_transcription_required: streaming ? { webhook_url: liveUrl.href } : undefined,
          recording_config: {
            transcript: { provider: streaming
              ? { deepgram_streaming: {
                  transcription_mode: "sentence",
                  model: env.meetstreamLiveModel,
                  language: input.language,
                  punctuate: true,
                  smart_format: true,
                  endpointing: 300,
                  vad_events: true,
                  utterance_end_ms: 1000,
                  encoding: "linear16",
                  channels: 1,
                } }
              : { meetstream: { language: input.language || "auto", translate: false } } },
            ...(realtime && eventsUrl
              ? { realtime_endpoints: [{ type: "webhook", url: eventsUrl, events: REALTIME_EVENTS }] }
              : {}),
          },
          automatic_leave: {
            waiting_room_timeout: Math.min(env.botWaitingRoomSeconds, WAITING_ROOM_MAX_SECONDS[target.platform] ?? env.botWaitingRoomSeconds),
            no_one_joined_timeout: env.botNoOneJoinedSeconds,
            everyone_left_timeout: env.botEmptyLeaveSeconds,
            // Continuous silence, at most 1800 s (MeetStream refuses more).
            voice_inactivity_timeout: env.meetstreamVoiceInactivitySeconds,
            in_call_recording_timeout: RECORDING_LIMIT_SECONDS,
          },
        }),
      });
      let streaming = live;
      let realtime = !!eventsUrl;
      let res = await create(streaming, realtime);
      // MeetStream guarantees 400 creates no bot. Each optional feature it
      // refuses is dropped once and the request repeated with the same
      // deduplication key — the realtime events when the refusal names them
      // (or nothing else is left), otherwise live transcription — so this
      // makes at most three create calls. The meeting itself never waits on
      // either.
      while (res.status === 400 && (streaming || realtime)) {
        const text = await res.text().catch(() => "");
        const rejected = await refusal(res, "dispatch", text);
        const fields = { session_id: input.sessionId, provider: "meetstream", status: res.status, detail: rejected.message };
        const realtimeNamed = validationFields(text).some(field => REALTIME_FIELDS.includes(field));
        if (realtime && (realtimeNamed || !streaming)) {
          log.warn("MeetStream refused realtime participant events; dispatching without them", fields);
          realtime = false;
        } else if (streaming) {
          log.warn("MeetStream live dispatch rejected; trying post-call transcription", fields);
          streaming = false;
        } else {
          throw rejected;
        }
        res = await create(streaming, realtime);
      }
      if (!res.ok && res.status !== 507) throw await refusal(res, "dispatch");
      const body = await object(res);
      if (typeof body.bot_id !== "string" || !BOT_ID.test(body.bot_id)) throw new BotError("dispatch_timeout", "meetstream dispatch returned no bot id", true);
      if (body.meeting_url && body.meeting_url !== target.meetingUrl) throw new BotError("dispatch_timeout", "meetstream replay belongs to a different meeting", false);
      const externalBotId = encodeBotId({ provider: "meetstream", meetingId: body.bot_id, platform: target.platform, nativeId: target.nativeId });
      const adopted = res.status === 200 || res.status === 507;
      // A dispatch retry can adopt a bot created by an older deployment.
      const adoptedDetails = adopted && (live || bridge) ? await details(externalBotId) : null;
      const liveEnabled = adoptedDetails
        ? usesStreaming(adoptedDetails) || usesAudioBridge(adoptedDetails)
        : streaming || !!bridge;
      return {
        externalBotId, adopted,
        ...(liveEnabled ? { liveTranscriptEnabled: true } : {}),
      };
    },

    async status(id) { return mapMeetstreamBot(await details(id)); },

    async leave(id) {
      // A bot still waiting for its join_at is cancelled through the
      // scheduler, so it never dials in. Only a Scheduled bot can be.
      const current = await details(id).catch(() => null);
      if (current?.Status.toLowerCase() === "scheduled") {
        const cancelled = await request(`/calendar/scheduled_bots/${decodeBotId(id)!.meetingId}`, { method: "DELETE" });
        if (cancelled.ok || cancelled.status === 404) return;
        // 400: dispatched in the meantime — stop it as a running bot.
        if (cancelled.status !== 400) throw await refusal(cancelled, "cancel scheduled");
      }
      // MeetStream documents GET for this operation; this is not a data deletion.
      const res = await request(`${pathFor(id)}/remove_bot`);
      if (res.ok || res.status === 404 || res.status === 410) return;
      if (res.status === 409 && ENDED.has((await details(id)).Status.toLowerCase())) return;
      throw await refusal(res, "leave");
    },

    async fetchRecording(id, options) {
      const value = await details(id);
      if (value.Status === "MediaExpired") return { state: "none" };
      // Streaming bots do not emit bot.done. After leaving, get_audio is the
      // readiness authority; a 202/missing artifact still means processing.
      const streaming = usesStreaming(value);
      // A bot that errored mid-meeting may still have uploaded what it
      // recorded. Once the caller has stopped waiting, look for it.
      const errored = value.Status.toLowerCase() === "error" && !!options?.allowAudioFallback;
      if (value.Status !== "Done" && !errored && !(streaming && ENDED.has(value.Status.toLowerCase()))) return { state: "pending", detail: "provider processing" };
      if (recordingRequest(value)?.video_required === true) {
        const video = await request(`${pathFor(id)}/get_video`);
        if (video.status === 202 || video.status === 404 || video.status === 410) {
          if (!options?.allowAudioFallback && video.status !== 410 && (video.status !== 404 || value.Status !== "Done")) {
            return { state: "pending", detail: "provider processing video" };
          }
        } else {
          if (!video.ok) {
            const refused = await refusal(video, "video");
            // An errored bot's video may simply not exist; its audio is still worth asking for.
            if (!errored || refused.retryable) throw refused;
          }
          const data = video.ok ? await object(video) : {};
          if (typeof data.video_url === "string" && data.video_url) {
            const res = await downloadArtifact(data.video_url);
            const mime = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
            if (mime && !mime.startsWith("video/") && mime !== "application/octet-stream") {
              throw new BotError("internal_error", "meetstream video returned an invalid media type", true);
            }
            // A video too large to hold will not shrink; its audio is a fraction
            // of the size and still a recording, so take that now.
            const body = await readRecording(res, "video", id, "meetstream").catch((err: unknown) => {
              if (err instanceof ObjectTooLargeError) return null;
              throw err;
            });
            if (body) {
              if (!body.length) throw new BotError("internal_error", "empty video download", true);
              return { state: "ready", body, mime: mime?.startsWith("video/") ? mime : "video/mp4", recordingId: value.BotID };
            }
          } else if (!options?.allowAudioFallback) return { state: "pending", detail: "provider video not ready" };
        }
        log.warn("MeetStream video unavailable; preserving audio recording", { provider: "meetstream", bot_id: id });
      }
      const audio = await request(`${pathFor(id)}/get_audio`);
      if (audio.status === 404 || audio.status === 410) return { state: value.Status === "Done" ? "none" : "pending" };
      if (audio.status === 202) return { state: "pending" };
      if (!audio.ok) {
        const refused = await refusal(audio, "audio");
        // Nor may its audio: a refusal ends the search rather than failing every scan.
        if (errored && !refused.retryable) return { state: "none" };
        throw refused;
      }
      const data = await object(audio);
      if (typeof data.audio_url !== "string" || !data.audio_url) return { state: value.Status === "Done" ? "none" : "pending" };
      const res = await downloadArtifact(data.audio_url);
      const mime = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const ext = new URL(data.audio_url).pathname.split(".").pop()?.toLowerCase();
      const fallback = ({ wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", webm: "audio/webm" } as Record<string, string>)[ext ?? ""];
      try {
        const body = await readRecording(res, "audio", id, "meetstream");
        if (!body.length) throw new BotError("internal_error", "empty recording download", true);
        return { state: "ready", body, mime: mime && !mime.includes("octet-stream") ? mime : fallback ?? "audio/wav", recordingId: value.BotID };
      } catch (err) {
        // Too large is final: capture falls back to the provider's transcript.
        if (err instanceof BotError || err instanceof ObjectTooLargeError) throw err;
        throw new BotError("internal_error", `recording download failed (${transportKind(err)})`, true);
      }
    },

    async transcript(id) {
      const value = await details(id);
      if (usesStreaming(value)) return { ...EMPTY_TRANSCRIPT, segments: [] };
      if (value.Status === "MediaExpired") return { ...EMPTY_TRANSCRIPT, segments: [] };
      const res = await request(`${pathFor(id)}/transcriptions`);
      if (res.status === 404 || res.status === 410) return { ...EMPTY_TRANSCRIPT, segments: [] };
      if (!res.ok) throw await refusal(res, "transcriptions");
      const body = await object(res);
      if (!Array.isArray(body.transcriptions)) throw new BotError("internal_error", "meetstream transcriptions returned a malformed payload", true);
      const runs = body.transcriptions as { transcript_id?: string; status?: string; created_at?: string }[];
      const ready = runs.filter((run) => run.status === "Success" && typeof run.transcript_id === "string" && BOT_ID.test(run.transcript_id))
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))[0];
      if (!ready) return { ...EMPTY_TRANSCRIPT, segments: [] };
      const transcript = await request(`/transcript/${encodeURIComponent(ready.transcript_id!)}/get_transcript`);
      if (!transcript.ok) throw await refusal(transcript, "transcript");
      return { ...parseMeetstreamTranscript(await json(transcript)), startedAt: date(value.StartTime), endedAt: date(value.EndTime) };
    },

    async participants(id) {
      const res = await request(`${pathFor(id)}/get_participants`);
      if (res.status === 404 || res.status === 410) return [];
      if (!res.ok) throw await refusal(res, "participants");
      const body = await json(res);
      if (!Array.isArray(body)) throw new BotError("internal_error", "meetstream participants returned a malformed payload", true);
      const names = new Set<string>();
      for (const p of body) {
        const name = typeof p?.fullName === "string" && p.fullName.trim() ? p.fullName : p?.displayName;
        if (typeof name === "string" && name.trim()) names.add(name.trim());
      }
      return [...names].map((name) => ({ name, email: null, source: null, response: null }));
    },

    // get_participants is written after the meeting (MeetStream support), so
    // mid-meeting presence comes from the realtime join and leave events;
    // the list is asked only when none has arrived.
    presence: env.meetstreamPresenceCheck
      ? async (id: string) => {
          if (env.meetstreamRealtimeEvents) {
            const meetingId = decodeBotId(id)?.meetingId;
            // Tenant predicate: events keyed to this bot's own provider id.
            const seen = meetingId ? await withService((db) => eventPresence(db, meetingId)) : null;
            if (seen) return seen;
          }
          return presence(id);
        }
      : undefined,

    // No showImage: the cover already goes out as bot_image_url in create_bot
    // and shows as the bot's camera tile from the moment it joins. A second
    // send_image after admission was refused (400 validation_failed) in every
    // meeting, and changed nothing anyone could see.

    async hasChatMessage(id, text) {
      try {
        // The bot's own chat message, seen live: its join message is posted.
        // Only ever a yes — MeetStream does not document whether a bot's own
        // messages are reported, so their absence proves nothing, and posting
        // the invitation twice is the failure this check exists to prevent.
        if (env.meetstreamRealtimeEvents) {
          const meetingId = decodeBotId(id)?.meetingId;
          // Tenant predicate: events keyed to this bot's own provider id.
          if (meetingId && (await withService((db) => botChatSeen(db, meetingId)))) return true;
        }
        const res = await request(`${pathFor(id)}/get_chats`);
        if (!res.ok || res.status === 202) return null;
        const body = await object(res);
        if (!Array.isArray(body.chatMessages)) return null;
        const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
        const expected = normalize(text);
        if (!expected) return null;
        return body.chatMessages.some(value => value && typeof value.text === "string" && normalize(value.text).includes(expected));
      } catch {
        return null;
      }
    },

    async announce(id, message) {
      let httpStatus: number | undefined;
      try {
        const res = await request(`${pathFor(id)}/send_message`, { method: "POST", body: JSON.stringify({ message }) });
        httpStatus = res.status;
        if (res.ok) {
          const body = await object(res);
          if (body.status === "accepted" &&
            (body.bot_id === undefined || body.bot_id === decodeBotId(id)?.meetingId) &&
            (body.command === undefined || body.command === "sendmsg")) return { sent: true, httpStatus };
          log.warn("meeting chat command was not accepted", { provider: "meetstream", bot_id: id, status: httpStatus });
          return { sent: false, reason: "failed", httpStatus, failureCode: "invalid_response" };
        }
        const body = parseObject(await res.text().catch(() => ""));
        const description = [body?.error, body?.detail, body?.message].filter(value => typeof value === "string").join(" ");
        const failureCode: BotAnnouncementResult["failureCode"] = /timed?\s*out|timeout/i.test(description)
          ? "delivery_timeout" : /delivery failed/i.test(description) ? "delivery_failed" : "provider_rejected";
        log.warn("meeting chat command refused", { provider: "meetstream", bot_id: id, status: httpStatus, failure_code: failureCode });
        if ([405, 501].includes(res.status)) return { sent: false, reason: "unsupported", httpStatus, failureCode };
        return {
          sent: false, reason: "failed", httpStatus, failureCode,
          ...([400, 401, 403, 404, 422].includes(res.status) ? { retryable: false } : {}),
        };
      } catch {
        const failureCode = httpStatus === undefined ? "transport_error" : "invalid_response";
        log.warn("meeting chat command failed", { provider: "meetstream", bot_id: id, status: httpStatus, failure_code: failureCode });
        return { sent: false, reason: "failed", ...(httpStatus === undefined ? {} : { httpStatus }), failureCode };
      }
    },
  };
}
