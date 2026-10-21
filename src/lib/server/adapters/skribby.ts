import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env";
import { parseMeetingUrl } from "../meetingLinks";
import { problem, type FailureCode } from "../problem";
import { log, redactString } from "../log";
import { downloadArtifact, openRecording } from "./artifact";
import { looksLikeBot } from "./attendee";
import {
  BotError, decodeBotId, encodeBotId,
  type BotAdapter, type BotAnnouncementResult, type BotPresence, type BotState, type ProviderSegment, type ProviderTranscript,
} from "./bot";
import { parseObject, transportKind } from "./failure";
import { tapLiveSnapshot } from "../diagnostics/live-capture";

/**
 * Skribby (platform.skribby.io), the hosted meeting-bot API. §8.2
 *
 * One bot per session joins Google Meet, Zoom or Teams through the platform's
 * own web client, as a guest: Zoom needs no Marketplace app for that. A
 * meeting that refuses guests gets a signed-in bot where Wiss has one to
 * offer — a ZAK from the owner's Zoom connection, or a stored Meet or Teams
 * account (SKRIBBY_MEET_ACCOUNT_ID, SKRIBBY_TEAMS_ACCOUNT_ID). Skribby tries as
 * a guest first either way.
 *
 * Skribby records the meeting (WebM), posts the join message itself, and
 * transcribes it live with a realtime model (SKRIBBY_TRANSCRIPTION_MODEL).
 * Its webhooks carry status changes only, sent once and never retried, so
 * capture_scan's polling stays the backstop. Live lines, participants and
 * chat travel only over a WebSocket, which a serverless function cannot hold
 * for a whole meeting — but the first message on every connection is a
 * snapshot of the meeting so far. Wiss connects, reads that snapshot and
 * disconnects: the live transcript is polled like any other provider's.
 *
 * Skribby leaves an empty meeting itself (empty_meeting_timeout,
 * last_person_detection). It cannot tell another notetaker from a person, so
 * Wiss's own presence check (by name, as for Attendee) covers a room left to
 * the bots.
 */

export interface SkribbyBot {
  id: string;
  status: string;
  stop_reason?: string | null;
  video?: boolean;
  recording_url?: string | null;
  websocket_url?: string | null;
  websocket_read_only_url?: string | null;
  lang?: string | null;
  detected_lang?: string | null;
  custom_metadata?: Record<string, unknown> | null;
  transcript?: unknown;
  transcription_model?: string | null;
  transcription_model_key?: string | null;
  participants?: unknown;
  events?: { event?: string; type?: string; data?: Record<string, unknown> | null; created_at?: string | null }[];
  finished_at?: string | null;
}

/** The first message on a live connection: the meeting so far. */
export interface SkribbySnapshot {
  transcripts: unknown[];
  participants: unknown[];
  chatMessages: unknown[];
  status: string | null;
}

const BOT_ID = /^[\w-]{1,64}$/;
const EMPTY_TRANSCRIPT: ProviderTranscript = { segments: [], startedAt: null, endedAt: null };
const SERVICE = { meet: "gmeet", zoom: "zoom", teams: "teams" } as const;
/** Not in the meeting yet. "joining" includes the waiting room: Skribby does not tell them apart. */
const JOINING = new Set(["scheduled", "booting", "joining", "waiting_to_record"]);
/** In the meeting, recording. */
const IN_MEETING = new Set(["recording", "breakout_waiting_room"]);
/** Out of the meeting, its recording and final transcript still being made. */
const WRAPPING_UP = new Set(["leaving", "processing", "transcribing"]);
/** Ended without a meeting to keep. A blocked bot ends this way once Skribby has stopped retrying it. */
const FAILED = new Set(["not_admitted", "auth_required", "invalid_credentials", "invalid_api_key", "failed", "bot_detected"]);
/** Where a live connection still has a meeting to describe. */
const LIVE = new Set(["recording", "breakout_waiting_room", "leaving"]);
/** The longest plan cap (2 h) plus a minute; the plan cap itself is Wiss's to enforce. */
const MAX_UPTIME_MINUTES = 121;
const SNAPSHOT_TIMEOUT_MS = 10_000;
/** How long after "finished" Skribby's recording is left to settle before it is fetched. */
const RECORDING_SETTLE_MS = 60_000;
/** Several readers in one scan (presence, transcript) share one connection. */
const SNAPSHOT_REUSE_MS = 5_000;
/** Request fields a 400 or 422 may name; its prose is never kept (it can echo keys or meeting content). */
const KNOWN_FIELDS = [
  "transcription_model", "service", "meeting_url", "bot_name", "bot_avatar_url", "lang", "video", "webhook_url",
  "custom_metadata", "initial_chat_message", "stop_options", "authentication", "time_limit",
];

/** Why a bot was never let in, in the closed failure set. */
const NOT_ADMITTED: Record<string, FailureCode> = {
  invalid_meeting_url: "invalid_join_url",
  call_already_finished: "join_timeout",
  waiting_room_timeout: "not_admitted",
  request_denied: "not_admitted",
  host_in_another_meeting: "host_absent",
  manually_stopped: "cancelled_by_user",
};

function date(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** When the bot started recording: its first status change to "recording". */
function recordingStart(bot: SkribbyBot): string | null {
  const starts = (bot.events ?? [])
    .filter(e => (e?.event ?? e?.type) === "status_update" && e.data?.new_status === "recording")
    .map(e => date(e.created_at)).filter((s): s is string => s !== null).sort();
  return starts[0] ?? null;
}

/** Skribby's bot status in the closed set capture understands. Recording is available once finished. */
export function mapSkribbyBot(bot: SkribbyBot): BotState {
  const status = String(bot.status ?? "").toLowerCase();
  const reason = typeof bot.stop_reason === "string" ? bot.stop_reason.toLowerCase().slice(0, 64) : "";
  const detail = `skribby ${status}${reason ? ` (${reason})` : ""}`;
  // Skribby retries a blocked bot up to three times on fresh addresses,
  // toggling between bot_detected and booting; a finished one has given up.
  if (status === "bot_detected") return bot.finished_at ? { state: "failed", code: "join_timeout", detail } : { state: "joining" };
  if (JOINING.has(status)) return { state: "joining" };
  if (IN_MEETING.has(status)) {
    return {
      state: "capturing",
      startedAt: recordingStart(bot),
      ending: false,
      // Wiss marks the bots it gave a join message; Skribby posts that message itself.
      ...(bot.custom_metadata?.wiss_join_message === "1" ? { joinMessageConfigured: true } : {}),
    };
  }
  if (WRAPPING_UP.has(status)) return { state: "capturing", startedAt: recordingStart(bot), ending: true };
  if (status === "finished") {
    return { state: "done", endedAt: date(bot.finished_at), provenance: { status, stop_reason: reason || null } };
  }
  if (status === "not_admitted") return { state: "failed", code: NOT_ADMITTED[reason] ?? "not_admitted", detail };
  // The meeting admits signed-in users only, and the bot had no account it could use.
  if (status === "auth_required" || status === "invalid_credentials") return { state: "failed", code: "meeting_locked", detail };
  if (FAILED.has(status)) return { state: "failed", code: "internal_error", detail };
  return { state: "joining" };
}

const GENERIC_SPEAKER = /^speaker\s*(\d{1,2})$/i;

/**
 * Who spoke: the participant's name where Skribby matched the voice, else
 * Wiss's anonymous label ("S2" for Skribby's "Speaker 2", as the recogniser
 * labels voices), so voices stay apart while a label never passes for a name
 * (participants.ts isAnonymousLabel). Skribby's index is zero-based.
 */
function speakerLabel(name: unknown, index: unknown): string | null {
  const value = typeof name === "string" ? name.trim().slice(0, 200) : "";
  const generic = GENERIC_SPEAKER.exec(value);
  if (generic) return `S${Number(generic[1])}`;
  if (value) return value;
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 99 ? `S${index + 1}` : null;
}

/** Skribby's segments (seconds, from the recording's start) on Wiss's millisecond clock. */
export function parseSkribbySegments(payload: unknown, language: string | null): ProviderSegment[] {
  if (!Array.isArray(payload)) return [];
  const segments: ProviderSegment[] = [];
  for (const value of payload) {
    if (!value || typeof value !== "object") continue;
    const s = value as Record<string, unknown>;
    const text = typeof s.transcript === "string" ? s.transcript.trim() : "";
    if (!text || typeof s.start !== "number" || !Number.isFinite(s.start) || s.start < 0) continue;
    const start = Math.round(s.start * 1000);
    const end = typeof s.end === "number" && Number.isFinite(s.end) ? Math.max(start + 1, Math.round(s.end * 1000)) : start + 1;
    segments.push({
      start_ms: start,
      end_ms: end,
      text,
      speaker: speakerLabel(s.speaker_name, s.speaker),
      confidence: typeof s.confidence === "number" && Number.isFinite(s.confidence) ? s.confidence : null,
      language,
    });
  }
  segments.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  // Soniox's live feed sends a question's "?" (and other closing marks) as a
  // line of its own (production, 2026-10-02): it belongs to the line before.
  const merged: ProviderSegment[] = [];
  for (const s of segments) {
    const previous = merged[merged.length - 1];
    if (!/[\p{L}\p{N}]/u.test(s.text)) {
      if (previous) merged[merged.length - 1] = { ...previous, text: `${previous.text}${s.text}`, end_ms: Math.max(previous.end_ms, s.end_ms) };
      continue;
    }
    merged.push(s);
  }
  return merged;
}

const ANONYMOUS = /^S\d+$/;

/**
 * When each person was speaking, from the meeting platform's own speaking
 * indicator (Skribby's participant timeline, epoch ms). Other notetakers are
 * left out. A live snapshot's entries carry a name but no timeline.
 */
function speakingTimelines(participants: unknown, nowMs: number): { name: string; spans: [number, number][] }[] {
  const people: { name: string; spans: [number, number][] }[] = [];
  for (const value of Array.isArray(participants) ? participants : []) {
    if (!value || typeof value !== "object") continue;
    const p = value as Record<string, unknown>;
    const raw = typeof p.name === "string" ? p.name : typeof p.participantName === "string" ? p.participantName : "";
    const name = raw.trim().slice(0, 200);
    if (!name || looksLikeBot(name) || people.some((other) => other.name === name)) continue;
    const events = (Array.isArray(p.events) ? p.events : [])
      .filter((e): e is { type: string; timestamp: number } => !!e && typeof e.type === "string" && typeof e.timestamp === "number")
      .sort((a, b) => a.timestamp - b.timestamp);
    const spans: [number, number][] = [];
    let open: number | null = null;
    for (const e of events) {
      if (e.type === "started-speaking") open ??= e.timestamp;
      else if (["stopped-speaking", "muted", "left"].includes(e.type) && open !== null) {
        spans.push([open, e.timestamp]);
        open = null;
      }
    }
    if (open !== null) spans.push([open, nowMs]);
    people.push({ name, spans });
  }
  return people;
}

/**
 * Names for the lines Skribby left anonymous. Each takes the person the
 * meeting platform showed speaking for most of it. Numeric labels are local
 * to recogniser windows and must never be propagated across the meeting. With
 * one person in the meeting, every line is theirs. With no evidence, the line
 * keeps its anonymous label: a name is never guessed.
 */
export function attributeSpeakers(
  segments: ProviderSegment[], participants: unknown, recordingStartMs: number | null, nowMs = Date.now(),
): ProviderSegment[] {
  const people = speakingTimelines(participants, nowMs);
  if (!people.length || !segments.some((s) => !s.speaker || ANONYMOUS.test(s.speaker))) return segments;
  if (people.length === 1) {
    return segments.map((s) => (!s.speaker || ANONYMOUS.test(s.speaker) ? { ...s, speaker: people[0].name } : s));
  }
  if (recordingStartMs === null) return segments;
  const overlaps = (s: ProviderSegment) => people.map((p) => p.spans.reduce(
    (sum, [from, to]) => sum + Math.max(0, Math.min(to, recordingStartMs + s.end_ms) - Math.max(from, recordingStartMs + s.start_ms)), 0,
  ));
  const best = (scores: number[]) => {
    const top = Math.max(...scores);
    const total = scores.reduce((a, b) => a + b, 0);
    return top > 0 && top / total >= 0.8 ? people[scores.indexOf(top)].name : null;
  };
  return segments.map((s) => {
    if (s.speaker && !ANONYMOUS.test(s.speaker)) return s;
    const scores = overlaps(s);
    const name = Math.max(...scores) >= (s.end_ms - s.start_ms) * 0.5 ? best(scores) : null;
    return name ? { ...s, speaker: name } : s;
  });
}

/** Display names from the bot's participant list or a live snapshot's, each once. */
function participantNames(payload: unknown, field: "name" | "participantName"): string[] {
  const names = new Set<string>();
  for (const p of Array.isArray(payload) ? payload : []) {
    const name = p && typeof p === "object" ? (p as Record<string, unknown>)[field] : null;
    if (typeof name === "string" && name.trim()) names.add(name.trim().slice(0, 200));
  }
  return [...names];
}

/** Who a live snapshot shows in the meeting besides this bot and other notetakers. Counts only. */
export function presenceOf(snapshot: SkribbySnapshot): BotPresence {
  const keys = new Set<string>();
  const statuses = new Set<string>();
  let humans = 0;
  let present = 0;
  for (const value of snapshot.participants) {
    if (!value || typeof value !== "object") continue;
    const p = value as Record<string, unknown>;
    for (const key of Object.keys(p)) keys.add(key);
    if (looksLikeBot(typeof p.participantName === "string" ? p.participantName : "")) continue;
    const active = (p.state as { active?: unknown } | undefined)?.active === true;
    statuses.add(active ? "active" : "inactive");
    humans++;
    if (active) present++;
  }
  return { humans, present, shape: { keys: [...keys].sort(), statuses: [...statuses].sort() } };
}

/**
 * The bot's name for a Teams meeting. A guest named with brackets never
 * reached the Teams lobby: "Wiss Notetaker (recording)" and "Wiss (recording)"
 * sat in "joining", while "Wiss Notetaker - recording" got in (2026-10-02;
 * Teams adds its own "(Guest)"). Bracketed words keep their place after a dash.
 */
export function teamsGuestName(name: string): string {
  const plain = name
    .replace(/\s*[([]\s*([^)\]]*?)\s*[)\]]\s*/g, (_, inner: string) => (inner ? ` - ${inner} ` : " "))
    .replace(/[()[\]]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s-]+|[\s-]+$/g, "")
    .replace(/(\s-)+\s-/g, " -");
  return plain || "Wiss";
}

/** A language Skribby takes: the session's, or none (Soniox detects it; other realtime models need one). */
export function skribbyLanguage(language: string | null | undefined, model: string): string | null {
  if (language && /^[a-z]{2}$/.test(language)) return language;
  return model.startsWith("soniox/") ? null : env.asrDefaultLanguage;
}

// ---------------------------------------------------------------------------
// Webhook signatures
// ---------------------------------------------------------------------------

/**
 * X-Skribby-Signature: "sha256=" + hex HMAC-SHA256 of "{timestamp}.{raw body}"
 * under the webhook secret, with X-Skribby-Timestamp no more than five
 * minutes from now (a replayed delivery is refused).
 */
export function verifySkribbySignature(
  raw: string, signature: string | null, timestamp: string | null, secret: string, nowMs = Date.now(),
): boolean {
  const stamp = timestamp?.trim() ?? "";
  if (!signature || !secret || !/^\d{1,12}$/.test(stamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(stamp)) > 300) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(`${stamp}.${raw}`, "utf8").digest("hex")}`, "utf8");
  const offered = Buffer.from(signature.trim(), "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered);
}

// ---------------------------------------------------------------------------
// The live connection
// ---------------------------------------------------------------------------

interface SocketLike {
  addEventListener(type: "message" | "error" | "close", listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

/** The WebSocket constructor, replaceable in tests. The URL is the credential: it is never logged. */
export const skribbySockets = {
  open: (url: string): SocketLike => new WebSocket(url) as unknown as SocketLike,
  /** How long a chat message is given to appear in the meeting chat before the connection closes. */
  actionWaitMs: 30_000,
};

function messageText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return null;
}

/**
 * Connects, reads the "connected" snapshot, optionally sends one action, and
 * disconnects. An action is given a moment to leave before the close.
 */
function readSnapshot(url: string): Promise<SkribbySnapshot> {
  return connect(url).then((result) => result.snapshot);
}

/**
 * Connects, reads the "connected" snapshot and disconnects. With an action,
 * sends it once connected and stays until the meeting chat shows `echo` (a
 * chat-message event containing it) or `skribbySockets.actionWaitMs` passes:
 * the bot types into the meeting's own chat box, and a connection closed at
 * once left a Zoom message typed but never sent (2026-10-02).
 */
function connect(
  url: string, send?: { action: Record<string, unknown>; echo?: string },
): Promise<{ snapshot: SkribbySnapshot; echoed: boolean }> {
  return new Promise((resolve, reject) => {
    let socket: SocketLike | null = null;
    let settled = false;
    let snapshot: SkribbySnapshot | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (err: BotError | null, echoed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* already closed */ }
      if (err) reject(err);
      else resolve({ snapshot: snapshot!, echoed });
    };
    timer = setTimeout(() => finish(new BotError("internal_error", "skribby live snapshot timed out", true)), SNAPSHOT_TIMEOUT_MS);
    try {
      socket = skribbySockets.open(url);
    } catch {
      finish(new BotError("internal_error", "skribby live connection refused", true));
      return;
    }
    socket.addEventListener("message", (event) => {
      const text = messageText(event.data);
      if (!text) return;
      let message: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        message = value as Record<string, unknown>;
      } catch {
        return;
      }
      const type = message.type ?? message.event;
      const data = (message.data && typeof message.data === "object" ? message.data : {}) as Record<string, unknown>;
      if (snapshot && type === "chat-message") {
        if (send?.echo && typeof data.content === "string" && data.content.includes(send.echo)) finish(null, true);
        return;
      }
      if (type !== "connected" || snapshot) return;
      snapshot = {
        transcripts: Array.isArray(data.transcripts) ? data.transcripts : [],
        participants: Array.isArray(data.participants) ? data.participants : [],
        chatMessages: Array.isArray(data.chat_messages) ? data.chat_messages : [],
        status: typeof data.status === "string" ? data.status : null,
      };
      if (!send) {
        finish(null);
        return;
      }
      try {
        socket!.send(JSON.stringify(send.action));
      } catch {
        finish(new BotError("internal_error", "skribby live action not sent", true));
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => finish(null, false), send.echo ? skribbySockets.actionWaitMs : 750);
    });
    socket.addEventListener("error", () => finish(new BotError("internal_error", "skribby live connection failed", true)));
    socket.addEventListener("close", () => finish(new BotError("internal_error", "skribby live connection closed before its snapshot", true)));
  });
}

const snapshotHolder = globalThis as { __wissSkribbySnapshots?: Map<string, { at: number; value: Promise<SkribbySnapshot> }> };
const snapshots = (snapshotHolder.__wissSkribbySnapshots ??= new Map());

/**
 * The live snapshot, shared for a few seconds by everything asking about the
 * same bot. Each one actually read is offered to the operator capture
 * (diagnostics/live-capture.ts), which keeps it only while its session is
 * armed and never holds up this read.
 */
function liveSnapshot(botId: string, url: string, sessionId?: unknown): Promise<SkribbySnapshot> {
  const now = Date.now();
  const cached = snapshots.get(botId);
  if (cached && now - cached.at < SNAPSHOT_REUSE_MS) return cached.value;
  if (snapshots.size > 100) {
    for (const [key, entry] of snapshots) if (now - entry.at > 60_000) snapshots.delete(key);
  }
  const value = readSnapshot(url);
  snapshots.set(botId, { at: now, value });
  value.then((snapshot) => tapLiveSnapshot(sessionId, snapshot.transcripts, snapshot.status), () => {});
  // A failure is not kept: the next reader connects again.
  value.catch(() => { if (snapshots.get(botId)?.value === value) snapshots.delete(botId); });
  return value;
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

/**
 * The bot's picture: a public HTTPS image Skribby fetches itself, at most
 * 1.5 MB. Not BOT_IMAGE_URL: the meeting cover PNG is 2.5 MB, so Skribby gets
 * the same cover as a JPEG.
 */
function avatarUrl(): string | null {
  const url = env.skribbyAvatarUrl ?? (env.appUrl.startsWith("https://") ? `${env.appUrl.replace(/\/+$/, "")}/brand/wiss-meeting-cover-avatar.jpg` : null);
  return url && url.startsWith("https://") ? url : null;
}

export function skribbyAdapter(): BotAdapter {
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!env.skribbyApiKey) throw problem.notConfigured("Meeting bots (SKRIBBY_API_KEY)");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${env.skribbyApiKey}`);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    try {
      return await fetch(`${env.skribbyApiUrl}${path}`, { ...init, headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new BotError("internal_error", `provider unreachable (${transportKind(err)})`, true);
    }
  }

  /** A refusal as a BotError. A 400 or 422 names the request fields it objects to, from a fixed list. */
  async function refusal(res: Response, action: string, text?: string): Promise<BotError> {
    const body = text ?? await res.text().catch(() => "");
    const parsed = parseObject(body);
    if (res.status === 401) return new BotError("internal_error", "provider refused the credentials (401)", false);
    if (res.status === 403) {
      // A plan refusal, named by a fixed code. At the concurrent-bot limit
      // nothing is created or queued, so another attempt can succeed; the
      // Free plan's hours and models are the account's to change.
      const reason = /limit of concurrent/i.test(body) ? "concurrency_limit"
        : /monthly bot hours/i.test(body) ? "monthly_hours_exceeded"
        : /video/i.test(body) ? "plan_refused_video"
        : /model|transcri/i.test(body) ? "plan_refused_model"
        : /plan/i.test(body) ? "plan_refused"
        : "forbidden";
      // Skribby's 403s are its own account and plan notices, not meeting
      // content: the operator log keeps the wording, redacted and short.
      const said = typeof parsed?.message === "string" ? parsed.message : body;
      log.warn("skribby refused the request", {
        action, status: 403, reason,
        provider_text: redactString(said.split(env.skribbyApiKey ?? "\u0000").join("[key]").replace(/\s+/g, " ").slice(0, 200)),
      });
      return new BotError("internal_error", `skribby ${action} 403 (${reason})`, reason === "concurrency_limit");
    }
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    const errors = parsed?.errors && typeof parsed.errors === "object" ? Object.keys(parsed.errors as Record<string, unknown>) : [];
    const named = KNOWN_FIELDS.filter((field) => errors.some((key) => key === field || key.startsWith(`${field}.`)));
    const detail = res.status === 400 || res.status === 422 ? `validation_failed${named.length ? `; fields=${named.join(",")}` : ""}` : "";
    return new BotError("internal_error", `skribby ${action} ${res.status}${detail ? ` (${detail})` : ""}`, retryable);
  }

  function idOf(externalBotId: string): string {
    const handle = decodeBotId(externalBotId);
    if (handle?.provider !== "skribby" || !BOT_ID.test(handle.meetingId)) throw new BotError("internal_error", "not a Skribby bot id", false);
    return handle.meetingId;
  }

  /** The bot; with `speaking`, each participant's speaking timeline too. */
  async function details(externalBotId: string, speaking = false): Promise<SkribbyBot> {
    const id = idOf(externalBotId);
    const res = await request(`/bot/${encodeURIComponent(id)}${speaking ? "?with-speaker-events=true" : ""}`);
    if (!res.ok) throw await refusal(res, "details");
    let body: unknown;
    try { body = await res.json(); } catch {
      throw new BotError("internal_error", "skribby details returned a malformed payload", true);
    }
    const bot = body as Partial<SkribbyBot> | null;
    if (!bot || typeof bot !== "object" || bot.id !== id || typeof bot.status !== "string") {
      throw new BotError("internal_error", "skribby details returned a malformed payload", true);
    }
    return bot as SkribbyBot;
  }

  /** The bot's live snapshot, while it has a meeting to describe. */
  function snapshotOf(bot: SkribbyBot): Promise<SkribbySnapshot> | null {
    const url = bot.websocket_read_only_url;
    if (!LIVE.has(bot.status) || typeof url !== "string" || !/^wss?:\/\//.test(url)) return null;
    return liveSnapshot(bot.id, url, bot.custom_metadata?.wiss_session_id);
  }

  return {
    name: "skribby",
    // transcript() reads the live snapshot while the meeting runs.
    supportsLiveTranscript: true,
    supportsAnnounce: true,
    // The bot's participant list (or, mid-meeting, the live snapshot's) names everyone it saw.
    reportsWhoJoined: true,

    async dispatch(input) {
      const parsed = parseMeetingUrl(input.joinUrl);
      if (!parsed.ok) throw new BotError(parsed.code, "invalid meeting URL", false);
      const target = parsed.target;
      if (!target.meetingUrl.startsWith("https://")) throw new BotError("invalid_join_url", "meeting URL must be HTTPS", false);
      // Without a signing secret and a public HTTPS address, nothing can be
      // pushed to us: the bot still records, and capture_scan polls its state.
      let webhookUrl: string | null = null;
      if (env.skribbyWebhookSecret && env.appUrl.startsWith("https://")) {
        const url = new URL("/api/v1/webhooks/skribby", env.appUrl);
        url.searchParams.set("session_id", input.sessionId);
        webhookUrl = url.href;
      }
      // Used only if the meeting refuses a guest; the bot then appears under
      // the account's own name.
      let authentication: Record<string, string> | null = null;
      if (target.platform === "zoom" && input.ownerZoomToken) {
        const zak = await input.ownerZoomToken("zak").catch(() => null);
        if (zak) authentication = { zoom_zak_token: zak };
      } else if (target.platform === "meet" && env.skribbyMeetAccountId) {
        authentication = { account_id: env.skribbyMeetAccountId };
      } else if (target.platform === "teams" && env.skribbyTeamsAccountId) {
        authentication = { account_id: env.skribbyTeamsAccountId };
      }
      // On Zoom, Skribby's own join message goes to whichever chat the Zoom
      // window has selected, and in production (2026-10-02) it never appeared.
      // Wiss posts it there itself after admission, addressed to everyone
      // (announce). Meet and Teams have one chat, and Skribby posts it.
      const nativeJoinMessage = !!input.joinMessage && target.platform !== "zoom";
      const lang = skribbyLanguage(input.language, env.skribbyTranscriptionModel);
      const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));
      const avatar = avatarUrl();
      const create = (withAvatar: boolean) => request("/bot", {
        method: "POST",
        body: JSON.stringify({
          transcription_model: env.skribbyTranscriptionModel,
          service: SERVICE[target.platform],
          meeting_url: target.meetingUrl,
          bot_name: target.platform === "teams" ? teamsGuestName(input.displayName) : input.displayName,
          ...(withAvatar && avatar ? { bot_avatar_url: avatar } : {}),
          ...(lang ? { lang } : {}),
          video: !!input.recordVideo && env.skribbyVideo,
          ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
          custom_metadata: {
            wiss_session_id: input.sessionId,
            wiss_join_message: nativeJoinMessage ? "1" : "0",
            ...(input.attempt ? { wiss_attempt: String(input.attempt) } : {}),
          },
          // Posted by Skribby once the bot is in; Wiss does not post it again.
          ...(nativeJoinMessage ? { initial_chat_message: input.joinMessage } : {}),
          stop_options: {
            time_limit: input.maxDurationSeconds == null ? MAX_UPTIME_MINUTES
              : Math.max(1, Math.min(MAX_UPTIME_MINUTES, Math.floor(input.maxDurationSeconds / 60))),
            waiting_room_timeout: minutes(env.botWaitingRoomSeconds),
            empty_meeting_timeout: minutes(env.botNoOneJoinedSeconds),
            last_person_detection: minutes(env.botEmptyLeaveSeconds),
            // Silence alone never ends a meeting (a quiet screen share is still
            // one); the plan cap and an emptied room do.
            silence_detection: 0,
          },
          ...(authentication ? { authentication } : {}),
        }),
      });
      // Skribby keeps no deduplication key. A create whose answer was lost
      // (a timeout after the request left) is retried by the job and can add
      // a second bot; every other refusal is answered before anything exists.
      let res = await create(true);
      // The picture is cosmetic: a create refused for it is sent again
      // without it, so the bot still joins on time.
      // Skribby refuses an oversized picture with 403, a malformed one with 422.
      if (avatar && [400, 403, 413, 422].includes(res.status) && /avatar/i.test(await res.clone().text().catch(() => ""))) {
        log.warn("skribby refused the bot avatar; dispatching without it", { session_id: input.sessionId, status: res.status });
        res = await create(false);
      }
      if (res.status !== 201 && res.status !== 200) throw await refusal(res, "dispatch");
      let bot: Partial<SkribbyBot> | null = null;
      try { bot = await res.json() as Partial<SkribbyBot>; } catch { bot = null; }
      if (!bot || typeof bot.id !== "string" || !BOT_ID.test(bot.id)) throw new BotError("dispatch_timeout", "skribby dispatch returned no bot id", true);
      const externalBotId = encodeBotId({ provider: "skribby", meetingId: bot.id, platform: target.platform, nativeId: target.nativeId });
      return { externalBotId, adopted: false };
    },

    async status(id) { return mapSkribbyBot(await details(id)); },

    async leave(id) {
      const res = await request(`/bot/${encodeURIComponent(idOf(id))}/stop`, { method: "POST" });
      if (res.ok || res.status === 404) return;
      // "Cannot be stopped": already leaving, processing or ended, so nothing is left to stop.
      if ([400, 403, 409, 422].includes(res.status)) {
        const status = String((await details(id)).status);
        if (!JOINING.has(status) && !IN_MEETING.has(status)) return;
      }
      throw await refusal(res, "leave");
    },

    async fetchRecording(id, options) {
      const value = await details(id);
      const status = String(value.status);
      const url = typeof value.recording_url === "string" && value.recording_url.startsWith("https://") ? value.recording_url : null;
      if (FAILED.has(status)) {
        // An errored bot's file can still be in production: waited for through the grace window, then taken as it is.
        if (!url) return { state: "none" };
        if (!options?.allowAudioFallback) return { state: "pending", detail: `provider ${status}` };
      } else if (status !== "finished") {
        return { state: "pending", detail: `provider ${status}` };
      }
      if (!url) return { state: "none" };
      // Skribby says "finished" a moment before its file is whole: fetched at
      // once (2026-10-01) it came back empty, then cut short, and each failed
      // attempt cost a retry's backoff. It is given a minute, unless the grace
      // window is over and whatever is there is taken.
      const finishedAt = value.finished_at ? Date.parse(value.finished_at) : Number.NaN;
      if (!options?.allowAudioFallback && Number.isFinite(finishedAt) && Date.now() - finishedAt < RECORDING_SETTLE_MS) {
        return { state: "pending", detail: "provider finalising the recording" };
      }
      // A meeting's video runs to hundreds of MB: streamed into storage, never
      // held, and given the job runner's time box to arrive.
      let download = await downloadArtifact(url, 230_000);
      const empty = { state: "pending" as const, detail: "provider recording still empty" };
      if (download.headers.get("content-length") === "0") {
        await download.body?.cancel().catch(() => {});
        return empty;
      }
      if (!download.headers.get("content-length") && download.body) {
        // No declared length: its first bytes say whether there is a file yet.
        const reader = download.body.getReader();
        const first = await reader.read();
        if (first.done || !first.value?.byteLength) {
          await reader.cancel().catch(() => {});
          return empty;
        }
        download = new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(first.value); },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) { return reader.cancel(reason); },
        }), { headers: download.headers });
      }
      const header = download.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      const ext = new URL(url).pathname.split(".").pop()?.toLowerCase() ?? "";
      const named = header && header.includes("/") && !header.includes("octet-stream") ? header : null;
      const byExt: Record<string, string> = { webm: "video/webm", mp4: "video/mp4", m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg" };
      let mime = named ?? byExt[ext] ?? "video/webm";
      // An audio-only bot's WebM is audio, whatever the storage calls it.
      if (value.video !== true) mime = mime.replace(/^video\//, "audio/");
      const video = mime.startsWith("video/");
      // Too large is final: capture falls back to the provider's transcript.
      const { stream, bytes } = await openRecording(download, video ? "video" : "audio", id, "skribby");
      return { state: "ready", stream, bytes, mime, recordingId: value.id };
    },

    async transcript(id) {
      const value = await details(id, true);
      const language = languageOf(value);
      const startedAt = recordingStart(value);
      const origin = startedAt ? Date.parse(startedAt) : null;
      // Lines Skribby has not matched to a voice take a name from who the
      // platform showed speaking; mid-meeting, the snapshot's list stands in
      // for a participant list Skribby has not filled yet.
      const named = (segments: ProviderSegment[], snapshot?: SkribbySnapshot) => attributeSpeakers(
        segments,
        Array.isArray(value.participants) && value.participants.length ? value.participants : snapshot?.participants ?? [],
        origin,
      );
      const stored = parseSkribbySegments(value.transcript, language);
      const live = snapshotOf(value);
      if (live) {
        // The meeting so far, as the live connection holds it.
        try {
          const snapshot = await live;
          const segments = parseSkribbySegments(snapshot.transcripts, language);
          return { segments: named(segments.length ? segments : stored, snapshot), startedAt, endedAt: null };
        } catch (err) {
          if (!stored.length) throw err;
        }
      }
      const model = value.transcription_model_key ?? value.transcription_model;
      return {
        ...EMPTY_TRANSCRIPT, segments: named(stored), startedAt, endedAt: date(value.finished_at),
        // Soniox realtime timestamps are audio offsets. Older providers had
        // processing-time stamps; never upgrade them from today's env setting.
        ...(model?.startsWith("soniox/stt-rt-") ? { timing: "recording" as const, final: value.status === "finished" } : {}),
      };
    },

    async participants(id) {
      const value = await details(id);
      let names = participantNames(value.participants, "name");
      if (!names.length && LIVE.has(value.status)) {
        // Unknown is not empty: mid-meeting, only the live snapshot can say
        // nobody came. Without one (no realtime features, as on Skribby's Free
        // plan) or when it fails, this throws and capture keeps waiting.
        const live = snapshotOf(value);
        if (!live) throw new BotError("internal_error", "skribby participants unknown mid-meeting", true);
        names = participantNames((await live).participants, "participantName");
      }
      return names.map((name) => ({ name, email: null, source: null, response: null }));
    },

    async presence(id) {
      const live = snapshotOf(await details(id));
      return live ? presenceOf(await live) : null;
    },

    // No hasChatMessage: whether the snapshot's chat history holds the bot's
    // own messages is not documented, and a guess either way risks posting
    // the invitation twice. The join message is Skribby's to post.

    async announce(id, message) {
      let url: string | null | undefined;
      try {
        url = (await details(id)).websocket_url;
      } catch {
        log.warn("meeting chat command failed", { provider: "skribby", bot_id: id, failure_code: "transport_error" });
        return { sent: false, reason: "failed", failureCode: "transport_error" };
      }
      // Chat is sent as an action on the full-access live connection; the REST endpoint is deprecated.
      if (typeof url !== "string" || !/^wss?:\/\//.test(url)) {
        log.warn("meeting chat command refused", { provider: "skribby", bot_id: id, failure_code: "provider_rejected" });
        return { sent: false, reason: "failed", failureCode: "provider_rejected", retryable: false };
      }
      // Zoom sends to whichever chat its window has selected unless told:
      // "Meeting Group Chat" is everyone in a meeting. Its chat box sends on
      // Enter, and a message with line breaks sat in the box unsent
      // (2026-10-02), so on Zoom it goes as one line.
      const zoom = decodeBotId(id)?.platform === "zoom";
      const content = zoom ? message.replace(/\s*\n+\s*/g, " ").trim() : message;
      // The link is what makes the message distinctive: the chat showing it is the confirmation.
      const echo = content.match(/https:\/\/\S+/)?.[0] ?? content.slice(0, 80);
      try {
        const { echoed } = await connect(url, {
          action: { action: "chat-message", data: { content, ...(zoom ? { to: "Meeting Group Chat" } : {}) } },
          echo,
        });
        log.info("skribby chat message sent", { bot_id: id, seen_in_chat: echoed });
        return { sent: true };
      } catch {
        const failureCode: BotAnnouncementResult["failureCode"] = "delivery_failed";
        log.warn("meeting chat command failed", { provider: "skribby", bot_id: id, failure_code: failureCode });
        return { sent: false, reason: "failed", failureCode };
      }
    },
  };
}

/** The meeting's language as Skribby heard it, or as it was asked for. */
function languageOf(bot: SkribbyBot): string | null {
  const lang = bot.detected_lang ?? bot.lang;
  return typeof lang === "string" && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang) ? lang.slice(0, 16) : null;
}
