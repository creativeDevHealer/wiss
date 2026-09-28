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
