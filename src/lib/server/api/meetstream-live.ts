import "server-only";
import { env } from "../env";
import { withServiceTx } from "../db";
import { log } from "../log";
import { sha256 } from "../crypto";
import { decodeBotId } from "../adapters/bot";
import { looksLikeBot } from "../adapters/attendee";
import {
  parseMeetstreamLive,
  parseMeetstreamRealtimeEvent,
  verifyMeetstreamEvents,
  verifyMeetstreamLive,
} from "../adapters/meetstream-live";
import { storeLivePhrase } from "../live-transcripts";
import { recordMeetstreamEvent } from "../meetstream-events";

const MAX_BYTES = 128 * 1024;

/** The body as text, read no further than `max` bytes; a Response when it is refused. */
async function readBody(request: Request, max: number): Promise<string | Response> {
  if (Number(request.headers.get("content-length")) > max) return Response.json({ error: "too_large" }, { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ error: "bad_payload" }, { status: 400 });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) {
        await reader.cancel();
        return Response.json({ error: "too_large" }, { status: 413 });
      }
      chunks.push(value);
    }
  } catch {
    return Response.json({ error: "bad_payload" }, { status: 400 });
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST_meetstreamTranscript(request: Request): Promise<Response> {
  if (!env.meetstreamCallbackSecret) return Response.json({ error: "not_configured" }, { status: 503 });
  const sessionId = verifyMeetstreamLive(new URL(request.url), env.meetstreamCallbackSecret);
  if (!sessionId) return Response.json({ error: "bad_signature" }, { status: 401 });
  const raw = await readBody(request, MAX_BYTES);
  if (raw instanceof Response) return raw;
  let body: unknown;
  try { body = JSON.parse(raw); }
  catch { return Response.json({ error: "bad_payload" }, { status: 400 }); }
  const phrase = parseMeetstreamLive(body);
  if (phrase === "invalid") return Response.json({ error: "bad_payload" }, { status: 400 });
  if (phrase === "ignored") return Response.json({ received: true });
  try {
    // Tenant predicate: the authenticated session id, then its stored bot and workspace binding.
    const stored = await withServiceTx(db => storeLivePhrase(db, sessionId, phrase));
    return Response.json({ received: true, stored });
  } catch {
    log.error("live transcript storage failed", { session_id: sessionId });
    return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  }
}

/**
 * POST /webhooks/meetstream/events — realtime participant joins, leaves and
 * chat messages (recording_config.realtime_endpoints). MeetStream does not
 * sign these, so the URL carries a session-bound token, and an event counts
 * only for the bot that session sent. Each is recorded without names or text;
 * a person coming in is noted on the session, as the Attendee webhook does.
 */
export async function POST_meetstreamEvents(request: Request): Promise<Response> {
  if (!env.meetstreamCallbackSecret) return Response.json({ error: "not_configured" }, { status: 503 });
  const sessionId = verifyMeetstreamEvents(new URL(request.url), env.meetstreamCallbackSecret);
  if (!sessionId) return Response.json({ error: "bad_signature" }, { status: 401 });
  const raw = await readBody(request, 64 * 1024);
  if (raw instanceof Response) return raw;
  let body: unknown;
  try { body = JSON.parse(raw); }
  catch { return Response.json({ error: "bad_payload" }, { status: 400 }); }
  const event = parseMeetstreamRealtimeEvent(body, looksLikeBot);
  if (event === "invalid") return Response.json({ error: "bad_payload" }, { status: 400 });
  if (event === "ignored") return Response.json({ received: true });
  try {
    // Tenant predicate: the authenticated session id; the event must name the bot that session holds.
    const outcome = await withServiceTx(async (db) => {
      const session = await db.maybe<{ external_bot_id: string | null }>(
        "select external_bot_id from app.sessions where id = $1",
        [sessionId],
      );
      const handle = session?.external_bot_id ? decodeBotId(session.external_bot_id) : null;
      if (handle?.provider !== "meetstream" || handle.meetingId !== event.botId) return "unbound";
      const fresh = await recordMeetstreamEvent(db, sessionId, event, sha256(raw));
      if (fresh && event.kind === "join" && !event.isBot) {
        // A person (not a notetaker) came in: the meeting is not an empty room.
        await db.query(
          `update app.sessions set humans_seen_at = now()
            where id = $1 and (humans_seen_at is null or humans_seen_at < coalesce(started_at, created_at))`,
          [sessionId],
        );
      }
      return fresh ? "recorded" : "repeat";
    });
    // Field names only: MeetStream documents these events' names, not their
    // fields, and this is how the parse is checked against real ones.
    log.info("meetstream realtime event", { session_id: sessionId, kind: event.kind, is_bot: event.isBot, outcome, keys: event.keys });
    return Response.json({ received: true });
  } catch {
    log.error("meetstream realtime event storage failed", { session_id: sessionId });
    return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  }
}
