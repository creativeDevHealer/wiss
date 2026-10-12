import "server-only";
import { hmacHex, safeEqual, sha256 } from "../crypto";

export function meetstreamLiveToken(secret: string, sessionId: string): string {
  return hmacHex(secret, `live-transcript:${sessionId}`);
}

export function meetstreamAudioBridgeToken(secret: string, sessionId: string, purpose: "connect" | "ingest"): string {
  return hmacHex(secret, `meetstream-audio:${purpose}:${sessionId}`);
}

export function verifyMeetstreamAudioIngest(request: Request, secret: string): string | null {
  const id = new URL(request.url).searchParams.get("session_id");
  const authorization = request.headers.get("authorization") ?? "";
  const expected = id && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)
    ? `Bearer ${meetstreamAudioBridgeToken(secret, id, "ingest")}`
    : "";
  return id && expected && safeEqual(authorization, expected) ? id : null;
}

export function verifyMeetstreamLive(url: URL, secret: string): string | null {
  const id = url.searchParams.get("session_id");
  return id && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) &&
    safeEqual(url.searchParams.get("token") ?? "", meetstreamLiveToken(secret, id)) ? id : null;
}

/** Bound to its own purpose: a live-transcript token cannot post participant events. */
export function meetstreamEventsToken(secret: string, sessionId: string): string {
  return hmacHex(secret, `meetstream-events:${sessionId}`);
}

export function verifyMeetstreamEvents(url: URL, secret: string): string | null {
  const id = url.searchParams.get("session_id");
  return id && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) &&
    safeEqual(url.searchParams.get("token") ?? "", meetstreamEventsToken(secret, id)) ? id : null;
}

export interface MeetstreamRealtimeEvent {
  botId: string;
  kind: "join" | "leave" | "chat";
  /** A keyed hash of who it was (id, else name): join and leave pair up without a name stored. */
  participant: string | null;
  /** The bot itself, or another notetaker, by name. */
  isBot: boolean;
  /** When the provider says it happened (ms), else null. */
  atMs: number | null;
  /** Field names seen, for the log; never values. */
  keys: string[];
}

const pick = (obj: Record<string, unknown>, names: string[]): string | null => {
  for (const name of names) {
    const value = obj[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
};

/**
 * One realtime event from recording_config.realtime_endpoints. MeetStream
 * documents the event names (participant_events.join / leave / chat_message)
 * but not their fields, so the usual spellings are all read: the participant
 * at the top level or under `participant` / `data`, named by fullName,
 * displayName, name or participant_name. `isBot` compares the name with this
 * bot's display name and other notetakers' (`looksLikeBot`).
 */
export function parseMeetstreamRealtimeEvent(
  value: unknown,
  looksLikeBot: (name: string) => boolean,
): MeetstreamRealtimeEvent | "ignored" | "invalid" {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid";
  const b = value as Record<string, unknown>;
  const event = pick(b, ["event", "bot_event", "event_type", "type"]) ?? "";
  // Participant events only: bot.joining and the like are the bot's own lifecycle.
  if (!/^participant/i.test(event)) return "ignored";
  const kind = /chat/i.test(event) ? "chat" : /leave|left/i.test(event) ? "leave" : /join/i.test(event) ? "join" : null;
  if (!kind) return "ignored";
  const botId = pick(b, ["bot_id", "botId"]);
  if (!botId || !/^[\w-]{1,128}$/.test(botId)) return "invalid";
  const nested = [b.participant, b.data, b.sender, (b.data as Record<string, unknown> | undefined)?.participant]
    .find((v): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v));
  const sources = nested ? [nested, b] : [b];
  const name = sources.map((s) => pick(s, ["fullName", "displayName", "name", "participant_name", "participantName", "sender_name", "senderName", "from"])).find(Boolean) ?? null;
  const id = sources.map((s) => pick(s, ["participant_id", "participantId", "id", "deviceId", "device_id", "user_id", "userId"])).find(Boolean) ?? null;
  const flagged = sources.some((s) => s.is_bot === true || s.isBot === true);
  const stamp = sources.map((s) => s.timestamp ?? s.time ?? s.created_at).find((v) => v !== undefined);
  const atMs = typeof stamp === "number" && Number.isFinite(stamp)
    ? (stamp < 1e12 ? stamp * 1000 : stamp)
    : typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) ? Date.parse(stamp) : null;
  const who = id ?? name;
  return {
    botId,
    kind,
    participant: who ? sha256(`${botId}|${who.toLowerCase()}`).slice(0, 24) : null,
    isBot: flagged || (!!name && looksLikeBot(name)),
    atMs,
    keys: [...new Set(sources.flatMap((s) => Object.keys(s)))].sort().slice(0, 40),
  };
}

export interface MeetstreamLivePhrase {
  botId: string;
  key: string;
  startMs: number | null;
  endMs: number | null;
  atMs: number | null;
  /** How long the phrase lasts, when the provider says (Attendee); stored end = start + this. */
  durationMs?: number | null;
  speaker: string | null;
  text: string;
}

/** Keep committed phrases only: interim buffers must not create duplicate suggestions. */
export function parseMeetstreamLive(value: unknown): MeetstreamLivePhrase | "ignored" | "invalid" {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid";
  const b = value as Record<string, unknown>;
  if (typeof b.bot_id !== "string" || !/^[\w-]{1,128}$/.test(b.bot_id)) return "invalid";
  const words = Array.isArray(b.words) ? b.words : [];
  if (words.length > 2000) return "invalid";
  const utterance = typeof b.utterance === "string" ? b.utterance.trim() : "";
  const committed = !!utterance || b.end_of_turn === true || b.is_final === true ||
    (words.length > 0 && words.every(w => w && typeof w === "object" && w.word_is_final === true));
  if (!committed) return "ignored";
  const increment = typeof b.new_text === "string" ? b.new_text.trim() : "";
  const buffer = typeof b.transcript === "string" ? b.transcript.trim() : "";
  const text = utterance || (b.end_of_turn === true ? buffer || increment : increment || buffer);
  if (!text) return "ignored";
  if (text.length > 16000) return "invalid";
  const speakerValue = b.speakerName ?? b.speaker;
  const speaker = typeof speakerValue === "string" ? speakerValue.trim().slice(0, 200) || null : null;
  const timed = words.filter(w => w && typeof w === "object" &&
    typeof w.start === "number" && typeof w.end === "number" &&
    Number.isFinite(w.start) && Number.isFinite(w.end) && w.start >= 0 && w.end >= w.start && w.end < 86400);
  const startMs = timed.length ? Math.round(Math.min(...timed.map(w => w.start)) * 1000) : null;
  const endMs = timed.length ? Math.max(startMs! + 1, Math.round(Math.max(...timed.map(w => w.end)) * 1000)) : null;
  // MeetStream's documented timestamps omit the zone; they are UTC, not server-local time.
  const timestamp = typeof b.timestamp === "string" ? b.timestamp : "";
  const at = Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(timestamp) ? timestamp : `${timestamp}Z`);
  const atMs = Number.isFinite(at) ? at : null;
  if (startMs === null && atMs === null) return "invalid";
  return {
    botId: b.bot_id,
    key: sha256(JSON.stringify([b.bot_id, speaker, startMs, endMs, startMs === null ? atMs : null])),
    startMs, endMs, atMs, speaker, text,
  };
}
