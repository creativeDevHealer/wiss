import "server-only";
import { env } from "../env";
import { withServiceTx } from "../db";
import { log } from "../log";
import { parseMeetstreamLive, verifyMeetstreamLive } from "../adapters/meetstream-live";
import { storeLivePhrase } from "../live-transcripts";

const MAX_BYTES = 128 * 1024;

export async function POST_meetstreamTranscript(request: Request): Promise<Response> {
  if (!env.meetstreamCallbackSecret) return Response.json({ error: "not_configured" }, { status: 503 });
  const sessionId = verifyMeetstreamLive(new URL(request.url), env.meetstreamCallbackSecret);
  if (!sessionId) return Response.json({ error: "bad_signature" }, { status: 401 });
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return Response.json({ error: "too_large" }, { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ error: "bad_payload" }, { status: 400 });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        return Response.json({ error: "too_large" }, { status: 413 });
      }
      chunks.push(value);
    }
  } catch {
    return Response.json({ error: "bad_payload" }, { status: 400 });
  } finally { reader.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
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
