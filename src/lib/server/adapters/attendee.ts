import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env";
import { sha256 } from "../crypto";
import { parseMeetingUrl } from "../meetingLinks";
import { problem } from "../problem";
import { log } from "../log";
import { ObjectTooLargeError } from "../storage";
import { downloadArtifact, openRecording } from "./artifact";
import { BotError, decodeBotId, encodeBotId, mapFailure, type BotAdapter, type BotAnnouncementResult, type BotState, type ProviderTranscript } from "./bot";
import { parseObject, transportKind } from "./failure";
import type { MeetstreamLivePhrase } from "./meetstream-live";

/**
 * Attendee (app.attendee.dev), the hosted meeting-bot API. §8.2
 *
 * One bot per session joins Google Meet, Zoom or Teams. Attendee records the
 * meeting as the bot sees it (mp4 in gallery or speaker view, or mp3 for plans
 * without video), posts the join message itself, and transcribes each speaker
 * live, from the meeting's own captions or through the Deepgram key saved in
 * the Attendee dashboard (ATTENDEE_TRANSCRIPTION). It pushes
 * state changes and each transcribed utterance to a signed webhook
 * (api/attendee-webhook.ts); capture_scan polls the same state as a fallback.
 *
 * Attendee tracks who is in the meeting and leaves an emptied one itself
 * (only_participant_in_meeting_timeout_seconds), ignoring other notetakers by
 * name (bot_keywords), so Wiss runs no empty-room check of its own here.
 */

export interface AttendeeBot {
  id: string;
  state: string;
  events?: { type?: string; sub_type?: string | null; created_at?: string }[];
  transcription_state?: string;
  recording_state?: string;
  metadata?: Record<string, unknown> | null;
  meeting_url?: string;
  deduplication_key?: string;
}

const BOT_ID = /^[\w-]{1,128}$/;
const EMPTY_TRANSCRIPT: ProviderTranscript = { segments: [], startedAt: null, endedAt: null };
/** The bot has left; its media is processing or done. */
const LEFT = new Set(["post_processing", "ended", "data_deleted"]);
/** The longest plan cap (2 h) plus a minute; the plan cap itself is Wiss's to enforce. */
const MAX_UPTIME_SECONDS = 7260;
/**
 * Names that mark another participant as a bot, matched by Attendee word by
 * word: two notetakers must not keep each other in an emptied meeting.
 */
// Not "fred": that is a person's name. Fireflies' bot ("Fred from Fireflies.ai") is caught by "fireflies".
const BOT_KEYWORDS = ["notetaker", "bot", "fathom", "otter", "fireflies", "tldv", "meetgeek", "avoma", "recorder"];
/** Request fields a 400 may name; its prose is never kept (it can echo keys or meeting content). */
const KNOWN_FIELDS = [
  "meeting_url", "bot_name", "bot_image", "bot_chat_message", "metadata", "deduplication_key", "webhooks",
  "transcription_settings", "deepgram", "language", "model", "recording_settings", "view", "resolution", "format",
  "automatic_leave_settings", "callback_settings", "zoom_tokens_url", "credentials", "zoom", "google_meet", "teams",
];

/**
 * A participant that is another notetaker (or this one), by name, word by
 * word as Attendee matches bot_keywords: "Ron's Fathom Notetaker" is one.
 */
export function looksLikeBot(name: string | null | undefined): boolean {
  const lower = (name ?? "").trim().toLowerCase();
  if (!lower) return false;
  if (lower === env.botDisplayName.trim().toLowerCase() || /^העוזר של\s+/u.test(lower)) return true;
  return lower.split(/[^\p{L}\p{N}]+/u).some((word) => BOT_KEYWORDS.includes(word));
}

function date(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function eventTime(bot: AttendeeBot, types: string[]): string | null {
  const hit = (bot.events ?? []).filter((e) => e && types.includes(String(e.type ?? "")));
  return hit.length ? date(hit[0].created_at) : null;
}

/** The last event naming why a bot could not join or had to stop, if any. */
function failureOf(bot: AttendeeBot): { type: string; subType: string } | null {
  const events = (bot.events ?? []).filter((e) => /could_not_join|fatal_error|removed|denied/.test(String(e?.type ?? "")));
  const last = events[events.length - 1];
  return last ? { type: String(last.type ?? ""), subType: String(last.sub_type ?? "") } : null;
}

/** Attendee's bot state in the closed set capture understands. Recording is available only once ended. */
export function mapAttendeeBot(bot: AttendeeBot): BotState {
  const state = String(bot.state ?? "").toLowerCase();
  const joined = (bot.events ?? []).some((e) => /^(joined_meeting|bot_joined_meeting)$/.test(String(e?.type ?? "")));
  if (["ready", "joining", "scheduled", "staged"].includes(state)) return { state: "joining" };
  if (state === "waiting_room") return { state: "waiting_room" };
  if (state === "joined_recording_permission_denied") {
    return { state: "failed", code: "not_admitted", detail: "attendee recording permission denied" };
  }
  if (["joined_not_recording", "joined_recording", "joined_recording_paused", "joining_breakout_room", "leaving_breakout_room", "leaving"].includes(state)) {
    return {
      state: "capturing",
      startedAt: eventTime(bot, ["joined_meeting", "bot_joined_meeting"]),
      ending: state === "leaving",
      // Wiss marks the bots it gave a join message; Attendee posts that message itself.
      ...(bot.metadata?.wiss_join_message === "1" ? { joinMessageConfigured: true } : {}),
    };
  }
  const failure = failureOf(bot);
  if (state === "fatal_error" || (LEFT.has(state) && !joined && failure)) {
    // A bot that never got in says why in its last event's sub-type:
    // "waiting room timeout", "meeting not started", "removed" and the like.
    const reason = `${failure?.type ?? state} ${failure?.subType ?? ""}`.replace(/_/g, " ");
    return { state: "failed", code: mapFailure(reason), detail: `attendee ${state}${failure ? ` (${failure.type}${failure.subType ? `/${failure.subType}` : ""})` : ""}` };
  }
  if (LEFT.has(state)) {
    const events = bot.events ?? [];
    return {
      state: "done",
      endedAt: date(events[events.length - 1]?.created_at),
      provenance: { state, recording_state: bot.recording_state ?? null, transcription_state: bot.transcription_state ?? null },
    };
  }
  return { state: "joining" };
}

/** An utterance's text: Attendee sends {transcript, words}, or a bare string. */
function utteranceText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof (value as { transcript?: unknown }).transcript === "string") {
    return ((value as { transcript: string }).transcript).trim();
  }
  return "";
}

/**
 * Attendee's utterances, on the recording's clock. Their timestamps are wall
 * clock milliseconds; the recording's own start (GET /recording) is subtracted
 * so a line lines up with the audio. A relative timestamp is taken as it is.
 */
export function parseAttendeeTranscript(payload: unknown, recordingStartMs: number | null): ProviderTranscript {
  if (!Array.isArray(payload)) throw new BotError("internal_error", "attendee transcript returned a malformed payload", true);
  const absolute = payload.some((u) => typeof u?.timestamp_ms === "number" && u.timestamp_ms > 1e11);
  const origin = absolute
    ? recordingStartMs ?? Math.min(...payload.map((u) => (typeof u?.timestamp_ms === "number" ? u.timestamp_ms : Infinity)))
    : 0;
  const segments: ProviderTranscript["segments"] = [];
  for (const value of payload) {
    if (!value || typeof value !== "object") continue;
    const u = value as Record<string, unknown>;
    const text = utteranceText(u.transcription);
    if (!text || typeof u.timestamp_ms !== "number" || !Number.isFinite(u.timestamp_ms)) continue;
    const start = Math.max(0, Math.round(u.timestamp_ms - origin));
    const duration = typeof u.duration_ms === "number" && Number.isFinite(u.duration_ms) ? Math.max(0, u.duration_ms) : 0;
    segments.push({
      start_ms: start,
      end_ms: start + Math.max(1, Math.round(duration)),
      text,
      speaker: typeof u.speaker_name === "string" ? u.speaker_name.trim().slice(0, 200) || null : null,
      confidence: null,
      language: null,
    });
  }
  return { ...EMPTY_TRANSCRIPT, segments: segments.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms) };
}

/**
 * One transcript.update webhook as a live phrase. Attendee sends each
 * utterance once, final, when the speaker pauses; its timestamp is wall clock
 * (stored against the session's start) or relative to the recording.
 */
export function parseAttendeeLive(data: unknown, botId: string): MeetstreamLivePhrase | "ignored" | "invalid" {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "invalid";
  if (!BOT_ID.test(botId)) return "invalid";
  const u = data as Record<string, unknown>;
  const text = utteranceText(u.transcription);
  if (!text) return "ignored";
  if (text.length > 16000) return "invalid";
  if (typeof u.timestamp_ms !== "number" || !Number.isFinite(u.timestamp_ms) || u.timestamp_ms < 0) return "invalid";
  const duration = typeof u.duration_ms === "number" && Number.isFinite(u.duration_ms) && u.duration_ms >= 0 ? Math.round(u.duration_ms) : null;
  const speaker = typeof u.speaker_name === "string" ? u.speaker_name.trim().slice(0, 200) || null : null;
  const absolute = u.timestamp_ms > 1e11;
  const startMs = absolute ? null : Math.round(u.timestamp_ms);
  return {
    botId,
    key: sha256(JSON.stringify(["attendee", botId, u.speaker_uuid ?? speaker, u.timestamp_ms])),
    startMs,
    endMs: startMs === null ? null : startMs + Math.max(1, duration ?? 1),
    atMs: absolute ? Math.round(u.timestamp_ms) : null,
    durationMs: duration,
    speaker,
    text,
  };
}

/**
 * transcription_settings for a bot. Captions are the meeting platform's own,
 * in the meeting's language (they cannot detect it): Hebrew unless the session
 * is English. Teams sets that caption language for everyone in the meeting.
 */
export function attendeeTranscriptionSettings(
  mode: "captions" | "deepgram" | "none",
  language: string | null | undefined,
  platform: string,
  model: string,
): Record<string, unknown> | null {
  if (mode === "none") return null;
  if (mode === "deepgram") {
    return { deepgram: { language: language === "he" || language === "en" ? language : "multi", model } };
  }
  const english = language === "en";
  return {
    meeting_closed_captions: platform === "teams"
      ? { teams_language: english ? "en-us" : "he-il" }
      : platform === "zoom"
        ? { zoom_language: english ? "English" : "Hebrew" }
        : { google_meet_language: english ? "en-US" : "iw-IL" },
  };
}

// ---------------------------------------------------------------------------
// Webhook signatures
// ---------------------------------------------------------------------------

/**
 * The JSON Attendee signs: object keys sorted, no spaces, non-ASCII as is —
 * Python's json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False).
 * Numbers keep the exact text they arrived with, so a float Python writes as
 * 1.0 is not re-written as 1 (JSON.parse would lose that and break the check).
 */
export function canonicalJson(raw: string): string {
  let i = 0;
  const ws = () => { while (i < raw.length && /\s/.test(raw[i])) i++; };
  const fail = (): never => { throw new Error("invalid JSON"); };
  const stringToken = (): string => {
    const start = i;
    if (raw[i] !== '"') fail();
    i++;
    while (i < raw.length && raw[i] !== '"') i += raw[i] === "\\" ? 2 : 1;
    if (i >= raw.length) fail();
    i++;
    return JSON.parse(raw.slice(start, i)) as string;
  };
  const value = (): string => {
    ws();
    const c = raw[i];
    if (c === "{") {
      i++;
      const pairs: [string, string][] = [];
      ws();
      if (raw[i] === "}") { i++; return "{}"; }
      for (;;) {
        ws();
        const key = stringToken();
        ws();
        if (raw[i] !== ":") fail();
        i++;
        pairs.push([key, value()]);
        ws();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === "}") { i++; break; }
        fail();
      }
      pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${pairs.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(",")}}`;
    }
    if (c === "[") {
      i++;
      const items: string[] = [];
      ws();
      if (raw[i] === "]") { i++; return "[]"; }
      for (;;) {
        items.push(value());
        ws();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === "]") { i++; break; }
        fail();
      }
      return `[${items.join(",")}]`;
    }
    if (c === '"') return JSON.stringify(stringToken());
    const literal = /^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)/.exec(raw.slice(i));
    if (!literal) fail();
    i += literal![0].length;
    return literal![0];
  };
  const out = value();
  ws();
  if (i !== raw.length) fail();
  return out;
}

/** X-Webhook-Signature: base64 HMAC-SHA256, keyed by the base64-decoded project secret. */
export function verifyAttendeeSignature(raw: string, header: string | null, secretB64: string): boolean {
  if (!header) return false;
  const key = Buffer.from(secretB64, "base64");
  if (!key.length) return false;
  const offered = Buffer.from(header.trim(), "utf8");
  const matches = (text: string) => {
    const expected = Buffer.from(createHmac("sha256", key).update(text, "utf8").digest("base64"), "utf8");
    return expected.length === offered.length && timingSafeEqual(expected, offered);
  };
  // The raw body first: when it is already the signed canonical form, no re-serialising.
  if (matches(raw)) return true;
  try {
    return matches(canonicalJson(raw));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

/** The bot's camera image, fetched once from BOT_IMAGE_URL (or the app's cover) and sent inline as base64. */
type BotImage = { type: "image/png" | "image/jpeg"; data: string };
let imageCache: Promise<BotImage | null> | null = null;
function botImage(): Promise<BotImage | null> {
  const url = env.botImageUrl ?? (env.appUrl.startsWith("https://") ? `${env.appUrl.replace(/\/+$/, "")}/brand/wiss-meeting-cover-video.png` : undefined);
  if (!url) return Promise.resolve(null);
  imageCache ??= (async (): Promise<BotImage | null> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (!res.ok || (type !== "image/png" && type !== "image/jpeg")) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      // A cover larger than this would bloat every create request; the bot simply shows no image.
      if (!bytes.length || bytes.length > 3 * 1024 * 1024) return null;
      return { type, data: bytes.toString("base64") };
    } catch {
      return null;
    }
  })().then((image) => {
    if (!image) imageCache = null; // retried on the next bot, never cached as missing
    return image;
  });
  return imageCache ?? Promise.resolve(null);
}

export function attendeeAdapter(): BotAdapter {
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!env.attendeeApiKey) throw problem.notConfigured("Meeting bots (ATTENDEE_API_KEY)");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Token ${env.attendeeApiKey}`);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    try {
      return await fetch(`${env.attendeeApiUrl}${path}`, { ...init, headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new BotError("internal_error", `provider unreachable (${transportKind(err)})`, true);
    }
  }

  /** A refusal as a BotError. A 400 names the request fields it objects to, from a fixed list. */
  async function refusal(res: Response, action: string, text?: string): Promise<BotError> {
    const body = text ?? await res.text().catch(() => "");
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    if (res.status === 401 || res.status === 403) return new BotError("internal_error", `provider refused the credentials (${res.status})`, false);
    const parsed = parseObject(body);
    const named = parsed ? KNOWN_FIELDS.filter((field) => field in parsed || JSON.stringify(Object.keys(parsed)).includes(field)) : [];
    const detail = res.status === 400 ? `validation_failed${named.length ? `; fields=${named.join(",")}` : ""}` : "";
    return new BotError("internal_error", `attendee ${action} ${res.status}${detail ? ` (${detail})` : ""}`, retryable);
  }

  async function object(res: Response): Promise<Record<string, unknown>> {
    let value: unknown;
    try { value = await res.json(); } catch {
      throw new BotError("internal_error", "attendee returned a malformed payload", true);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new BotError("internal_error", "attendee returned a malformed payload", true);
  }

  function pathFor(externalBotId: string): string {
    const handle = decodeBotId(externalBotId);
    if (handle?.provider !== "attendee" || !BOT_ID.test(handle.meetingId)) throw new BotError("internal_error", "not an Attendee bot id", false);
    return `/api/v1/bots/${encodeURIComponent(handle.meetingId)}`;
  }

  async function details(externalBotId: string): Promise<AttendeeBot> {
    const res = await request(pathFor(externalBotId));
    if (!res.ok) throw await refusal(res, "details");
    const body = await object(res);
    if (body.id !== decodeBotId(externalBotId)?.meetingId || typeof body.state !== "string") {
      throw new BotError("internal_error", "attendee details returned a malformed payload", true);
    }
    return body as unknown as AttendeeBot;
  }

  /** The bot a repeated create found, by its deduplication key; still running, so adoptable. */
  async function existing(dedupe: string): Promise<AttendeeBot | null> {
    const res = await request(`/api/v1/bots?deduplication_key=${encodeURIComponent(dedupe)}`);
    if (!res.ok) return null;
    const body = await object(res);
    const results = Array.isArray(body.results) ? body.results as AttendeeBot[] : [];
    return results.find((b) => b && typeof b.id === "string" && !["ended", "fatal_error", "data_deleted"].includes(String(b.state))) ?? null;
  }

  /** Where the recording's clock starts, to put transcript lines on it. */
  async function recordingStart(id: string): Promise<number | null> {
    const res = await request(`${pathFor(id)}/recording`);
    if (!res.ok) return null;
    const body = await object(res).catch(() => null);
    return typeof body?.start_timestamp_ms === "number" ? body.start_timestamp_ms : null;
  }

  return {
    name: "attendee",
    // Live lines arrive by webhook into the shared store, not by polling transcript().
    supportsLiveTranscript: false,
    supportsAnnounce: true,
    // GET /participants lists everyone who came in (and never the bot itself).
    reportsWhoJoined: true,
    // Per-participant audio: each utterance's timestamp_ms is when it was said.
    exactTranscriptTimes: true,

    async dispatch(input) {
      const parsed = parseMeetingUrl(input.joinUrl);
      if (!parsed.ok) throw new BotError(parsed.code, "invalid meeting URL", false);
      const target = parsed.target;
      if (!target.meetingUrl.startsWith("https://")) throw new BotError("invalid_join_url", "meeting URL must be HTTPS", false);
      // Without a signing secret and a public HTTPS address, nothing can be
      // pushed to us: the bot still records, and capture_scan polls its state.
      let webhookUrl: string | null = null;
      if (env.attendeeWebhookSecret && env.appUrl.startsWith("https://")) {
        const url = new URL("/api/v1/webhooks/attendee", env.appUrl);
        url.searchParams.set("session_id", input.sessionId);
        webhookUrl = url.href;
      }
      // Zoom lets a bot into a meeting another account hosts only on behalf
      // of a user (an on-behalf token, required since March 2026). Attendee
      // asks for one as the bot joins; Wiss answers from the owner's Zoom
      // connection (api/attendee-webhook.ts, POST_attendeeZoomTokens).
      let zoomTokensUrl: string | null = null;
      if (webhookUrl && target.platform === "zoom") {
        const url = new URL("/api/v1/webhooks/attendee/zoom-tokens", env.appUrl);
        url.searchParams.set("session_id", input.sessionId);
        zoomTokensUrl = url.href;
      }
      const transcription = attendeeTranscriptionSettings(env.attendeeTranscription, input.language, target.platform, env.attendeeDeepgramModel);
      const live = transcription !== null;
      const dedupe = input.attempt ? `wiss:${input.sessionId}:${input.attempt}` : `wiss:${input.sessionId}`;
      const create = (image: BotImage | null) => request("/api/v1/bots", {
        method: "POST",
        body: JSON.stringify({
          meeting_url: target.meetingUrl,
          bot_name: input.displayName,
          ...(image ? { bot_image: image } : {}),
          // Posted by Attendee once the bot is in; Wiss does not post it again.
          ...(input.joinMessage ? { bot_chat_message: { to: "everyone", message: input.joinMessage } } : {}),
          metadata: { wiss_session_id: input.sessionId, wiss_join_message: input.joinMessage ? "1" : "0" },
          // A repeat of this dispatch finds the running bot instead of adding one.
          deduplication_key: dedupe,
          ...(webhookUrl ? {
            webhooks: [{ url: webhookUrl, triggers: ["bot.state_change", "transcript.update", "participant_events.join_leave"] }],
          } : {}),
          ...(transcription ? { transcription_settings: transcription } : {}),
          ...(zoomTokensUrl ? { callback_settings: { zoom_tokens_url: zoomTokensUrl } } : {}),
          recording_settings: {
            format: input.recordVideo ? "mp4" : "mp3",
            view: env.attendeeRecordingView,
            resolution: env.attendeeRecordingResolution,
          },
          automatic_leave_settings: {
            // Silence alone never ends a meeting (a quiet screen share is still one);
            // the plan cap and an emptied room do.
            silence_timeout_seconds: MAX_UPTIME_SECONDS,
            only_participant_in_meeting_timeout_seconds: env.botEmptyLeaveSeconds,
            wait_for_host_to_start_meeting_timeout_seconds: env.botNoOneJoinedSeconds,
            waiting_room_timeout_seconds: env.botWaitingRoomSeconds,
            max_uptime_seconds: MAX_UPTIME_SECONDS,
            bot_keywords: BOT_KEYWORDS,
          },
        }),
      });
      const image = await botImage();
      let res = await create(image);
      // The camera image is cosmetic: a create refused for it is sent again
      // without it, so the bot still joins on time.
      if (image && (res.status === 413 || (res.status === 400 && /bot_image/.test(await res.clone().text().catch(() => ""))))) {
        log.warn("attendee refused the bot image; dispatching without it", { session_id: input.sessionId, status: res.status });
        res = await create(null);
      }
      let bot: AttendeeBot | null = null;
      let adopted = false;
      if (res.status === 201 || res.status === 200) {
        bot = await object(res) as unknown as AttendeeBot;
      } else {
        const text = await res.text().catch(() => "");
        // A bot with this key already running is this dispatch's own, from an
        // earlier attempt whose answer was lost: adopt it.
        if (res.status === 400 && /dedup/i.test(text)) {
          bot = await existing(dedupe);
          adopted = !!bot;
        }
        if (!bot) throw await refusal(res, "dispatch", text);
      }
      if (!bot || typeof bot.id !== "string" || !BOT_ID.test(bot.id)) throw new BotError("dispatch_timeout", "attendee dispatch returned no bot id", true);
      const externalBotId = encodeBotId({ provider: "attendee", meetingId: bot.id, platform: target.platform, nativeId: target.nativeId });
      return { externalBotId, adopted, ...(live && webhookUrl ? { liveTranscriptEnabled: true } : {}) };
    },

    async status(id) { return mapAttendeeBot(await details(id)); },

    async leave(id) {
      const res = await request(`${pathFor(id)}/leave`, { method: "POST" });
      if (res.ok || res.status === 404) return;
      // Already gone (leaving, processing, ended): nothing left to stop.
      if (res.status === 400) {
        const state = String((await details(id)).state);
        if (["leaving", ...LEFT, "fatal_error"].includes(state)) return;
      }
      throw await refusal(res, "leave");
    },

    async fetchRecording(id, options) {
      const value = await details(id);
      const state = String(value.state);
      if (state === "data_deleted") return { state: "none" };
      // The file exists once post-processing is over; before that it is still coming.
      const errored = state === "fatal_error" && !!options?.allowAudioFallback;
      if (state !== "ended" && !errored) return { state: "pending", detail: `provider ${state}` };
      const res = await request(`${pathFor(id)}/recording`);
      if (res.status === 404 || res.status === 400) return { state: state === "ended" && value.recording_state !== "in_progress" ? "none" : "pending" };
      if (!res.ok) throw await refusal(res, "recording");
      const body = await object(res);
      if (typeof body.url !== "string" || !body.url) return { state: value.recording_state === "complete" ? "none" : "pending" };
      // A meeting's video runs to hundreds of MB (303 MB for 34 minutes at
      // 720p): it is streamed into storage, never held, and given the job
      // runner's time box to arrive.
      const download = await downloadArtifact(body.url, 230_000);
      const header = download.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const ext = new URL(body.url).pathname.split(".").pop()?.toLowerCase();
      const video = header?.startsWith("video/") || ext === "mp4";
      const mime = header && header.includes("/") && !header.includes("octet-stream") ? header : video ? "video/mp4" : "audio/mpeg";
      // Too large is final: capture falls back to the provider's transcript.
      const { stream, bytes } = await openRecording(download, video ? "video" : "audio", id, "attendee");
      return { state: "ready", stream, bytes, mime, recordingId: value.id };
    },

    async transcript(id) {
      const res = await request(`${pathFor(id)}/transcript`);
      if (res.status === 404) return { ...EMPTY_TRANSCRIPT, segments: [] };
      if (!res.ok) throw await refusal(res, "transcript");
      let payload: unknown;
      try { payload = await res.json(); } catch {
        throw new BotError("internal_error", "attendee transcript returned a malformed payload", true);
      }
      const start = Array.isArray(payload) && payload.length ? await recordingStart(id) : null;
      return parseAttendeeTranscript(payload, start);
    },

    async participants(id) {
      const names = new Set<string>();
      let path: string | null = `${pathFor(id)}/participants`;
      // Paginated by cursor; a meeting rarely needs a second page, never ten.
      for (let page = 0; path && page < 10; page++) {
        const res: Response = await request(path);
        if (res.status === 404) break;
        if (!res.ok) throw await refusal(res, "participants");
        const body = await object(res);
        for (const p of Array.isArray(body.results) ? body.results as Record<string, unknown>[] : []) {
          if (typeof p?.name === "string" && p.name.trim()) names.add(p.name.trim());
        }
        const next: string | null = typeof body.next === "string" && body.next ? body.next : null;
        path = next && next.startsWith(env.attendeeApiUrl) ? next.slice(env.attendeeApiUrl.length) : null;
      }
      return [...names].map((name) => ({ name, email: null, source: null, response: null }));
    },

    // No hasChatMessage: Attendee's chat log holds what participants sent, not
    // the bot's own join message, so it cannot confirm that. The message is
    // Attendee's to post (bot_chat_message), and Wiss does not post it twice.

    async announce(id, message) {
      let httpStatus: number | undefined;
      try {
        const res = await request(`${pathFor(id)}/send_chat_message`, { method: "POST", body: JSON.stringify({ to: "everyone", message }) });
        httpStatus = res.status;
        if (res.ok) return { sent: true, httpStatus };
        const failureCode: BotAnnouncementResult["failureCode"] = res.status === 408 || res.status === 504 ? "delivery_timeout" : "provider_rejected";
        log.warn("meeting chat command refused", { provider: "attendee", bot_id: id, status: httpStatus, failure_code: failureCode });
        return {
          sent: false, reason: "failed", httpStatus, failureCode,
          ...([400, 401, 403, 404].includes(res.status) ? { retryable: false } : {}),
        };
      } catch {
        const failureCode = httpStatus === undefined ? "transport_error" : "invalid_response";
        log.warn("meeting chat command failed", { provider: "attendee", bot_id: id, status: httpStatus, failure_code: failureCode });
        return { sent: false, reason: "failed", ...(httpStatus === undefined ? {} : { httpStatus }), failureCode };
      }
    },
  };
}
