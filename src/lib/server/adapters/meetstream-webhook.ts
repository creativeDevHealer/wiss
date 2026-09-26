import "server-only";
import { hmacHex, safeEqual, sha256 } from "../crypto";

type VerifiedEvent =
  | { error: "not_configured" | "bad_signature" | "bad_payload"; status: 400 | 401 | 503 }
  | { ignored: true; event: string; fields: string[] }
  | { eventId: string; eventType: string; occurredAt: Date; fields: string[]; payload: { event: string; session_id: string | null; data: { bot_id: string } } };

/** Workspace webhooks are signed; per-bot callbacks authenticate with a session-bound URL token. */
export function meetstreamEvent(raw: string, headers: Headers, url: URL, config: { callbackSecret?: string; webhookSecret?: string }): VerifiedEvent {
  const signed = headers.has("x-meetstream-signature") || headers.has("x-meetstream-timestamp");
  const secret = signed ? config.webhookSecret : config.callbackSecret;
  if (!secret) return { error: "not_configured", status: 503 };
  const sessionId = signed ? null : url.searchParams.get("session_id");
  const timestamp = headers.get("x-meetstream-timestamp");
  const signedAt = timestamp ? Date.parse(timestamp) : NaN;
  const valid = signed
    ? Number.isFinite(signedAt) && Math.abs(Date.now() - signedAt) <= 300_000 &&
      safeEqual((headers.get("x-meetstream-signature") ?? "").replace(/^sha256=/i, ""), hmacHex(secret, raw))
    : !!sessionId && /^[\w-]{1,128}$/.test(sessionId) && safeEqual(url.searchParams.get("token") ?? "", hmacHex(secret, sessionId));
  if (!valid) return { error: "bad_signature", status: 401 };

  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { error: "bad_payload", status: 400 }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "bad_payload", status: 400 };
  const body = value as Record<string, unknown>;
  const event = body.bot_event ?? body.event;
  if (typeof event !== "string" || typeof body.bot_id !== "string" || !/^[\w-]{1,128}$/.test(body.bot_id)) return { error: "bad_payload", status: 400 };
  // Field names only, for the log: which notifications MeetStream sends, and
  // whether any says who joined or left. Never the values.
  const fields = Object.keys(body).sort().slice(0, 30);
  if (!/^(bot\.[a-z_]+|(audio|video|transcription)\.(processed|failed)|data_deletion)$/.test(event)) {
    return { ignored: true, event: event.slice(0, 64), fields };
  }
  const at = typeof body.timestamp === "string" ? Date.parse(body.timestamp) : NaN;
  return {
    eventId: sha256(JSON.stringify([body.bot_id, event, body.timestamp ?? null, sessionId])),
    eventType: event,
    fields,
    occurredAt: Number.isFinite(at) ? new Date(at) : signed ? new Date(signedAt) : new Date(),
    // The worker checks the callback's session binding and fetches current state.
    // No meeting content, API keys, download URLs or callback tokens are retained.
    payload: { event, session_id: sessionId, data: { bot_id: body.bot_id } },
  };
}
