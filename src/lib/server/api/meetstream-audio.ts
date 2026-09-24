import "server-only";
import { env } from "../env";
import { withService, withServiceTx } from "../db";
import { log } from "../log";
import { sha256 } from "../crypto";
import { assignSpeakersByOverlap, AsrError, liveAsr } from "../adapters/asr";
import { decodeBotId } from "../adapters/bot";
import { verifyMeetstreamAudioIngest, type MeetstreamLivePhrase } from "../adapters/meetstream-live";
import { storeLivePhrases } from "../live-transcripts";
import type { SessionRow } from "../sessions";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PCM_BYTES = 48_000 * 2 * 15;
const BOT_ID = /^[\w-]{1,128}$/;

interface SpeakerSpan {
  start_ms: number;
  end_ms: number;
  name: string;
}

interface AudioSlice {
  botId: string;
  offsetMs: number;
  pcm: Buffer;
  speakers: SpeakerSpan[];
}

export function pcm16Wave(pcm: Buffer, sampleRate = 48_000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function parseAudioSlice(value: unknown): AudioSlice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.bot_id !== "string" || !BOT_ID.test(body.bot_id)) return null;
  if (!Number.isInteger(body.offset_ms) || (body.offset_ms as number) < 0 || (body.offset_ms as number) > 24 * 3600 * 1000) return null;
  if (typeof body.pcm_base64 !== "string" || body.pcm_base64.length === 0 ||
      body.pcm_base64.length > Math.ceil(MAX_PCM_BYTES / 3) * 4 ||
      body.pcm_base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.pcm_base64)) return null;
  const pcm = Buffer.from(body.pcm_base64, "base64");
  if (!pcm.length || pcm.length > MAX_PCM_BYTES || pcm.length % 2 !== 0 || pcm.toString("base64") !== body.pcm_base64) return null;
  const durationMs = pcm.length / 2 / 48_000 * 1000;
  if (!Array.isArray(body.speakers) || body.speakers.length > 500) return null;
  const speakers: SpeakerSpan[] = [];
  for (const raw of body.speakers) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const span = raw as Record<string, unknown>;
    if (typeof span.name !== "string" || !span.name.trim() || span.name.length > 200 ||
        typeof span.start_ms !== "number" || typeof span.end_ms !== "number" ||
        !Number.isFinite(span.start_ms) || !Number.isFinite(span.end_ms) ||
        span.start_ms < 0 || span.end_ms <= span.start_ms || span.end_ms > durationMs + 10) return null;
    speakers.push({ start_ms: Math.round(span.start_ms), end_ms: Math.round(span.end_ms), name: span.name.trim() });
  }
  return { botId: body.bot_id, offsetMs: body.offset_ms as number, pcm, speakers };
}

async function boundedJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > MAX_BYTES) throw new Error("too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("bad_payload");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        throw new Error("too_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("bad_payload"); }
}

export async function POST_meetstreamAudio(request: Request): Promise<Response> {
  if (!env.meetstreamAudioBridgeSecret) return Response.json({ error: "not_configured" }, { status: 503 });
  const sessionId = verifyMeetstreamAudioIngest(request, env.meetstreamAudioBridgeSecret);
  if (!sessionId) return Response.json({ error: "bad_signature" }, { status: 401 });

  let value: unknown;
  try { value = await boundedJson(request); }
  catch (err) {
    const code = (err as Error).message;
    return Response.json({ error: code }, { status: code === "too_large" ? 413 : 400 });
  }
  const slice = parseAudioSlice(value);
  if (!slice) return Response.json({ error: "bad_payload" }, { status: 400 });

  // Tenant predicate: the signed session id, then its stored workspace and bot binding.
  const session = await withService(db => db.maybe<SessionRow>(
    "select * from app.sessions where id = $1 and deleted_at is null", [sessionId],
  ));
  const handle = session?.external_bot_id ? decodeBotId(session.external_bot_id) : null;
  if (!session || !session.live_transcript_enabled || handle?.provider !== "meetstream" ||
      handle.meetingId !== slice.botId || !["joining", "waiting_room", "capturing"].includes(session.status)) {
    return Response.json({ received: true, stored: 0 });
  }

  try {
    const result = await liveAsr().transcribe(pcm16Wave(slice.pcm), {
      language: session.language,
      filename: "live.wav",
      mime: "audio/wav",
      slice: true,
      diarize: false,
    });
    const attributed = assignSpeakersByOverlap(
      result.segments,
      slice.speakers.map(span => ({ start_ms: span.start_ms, end_ms: span.end_ms, speaker: span.name })),
    ).segments;
    const phrases: MeetstreamLivePhrase[] = attributed.map(segment => {
      const startMs = slice.offsetMs + segment.start_ms;
      const endMs = slice.offsetMs + Math.max(segment.start_ms + 1, segment.end_ms);
      return {
        botId: slice.botId,
        key: sha256(JSON.stringify(["audio", slice.botId, startMs, endMs, segment.speaker_label])),
        startMs,
        endMs,
        atMs: null,
        speaker: segment.speaker_label,
        text: segment.text,
      };
    });
    // Tenant predicate: storeLivePhrases re-resolves this signed session id and its workspace.
    const stored = await withServiceTx(db => storeLivePhrases(db, sessionId, phrases));
    return Response.json({ received: true, stored });
  } catch (err) {
    if (err instanceof AsrError && (err.code === "media_empty" || err.code === "media_unreadable")) {
      return Response.json({ received: true, stored: 0 });
    }
    log.error("live audio transcription failed", { session_id: sessionId });
    return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  }
}
