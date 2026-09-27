import "server-only";
import { hmacHex, safeEqual, sha256 } from "../crypto";
import { redactString } from "../log";

/** Why MeetStream says a bot left or failed, as far as it is safe to keep. */
interface ExitReason {
  bot_status?: string;
  status_code?: number;
  message?: string;
}

type VerifiedEvent =
  | { error: "not_configured" | "bad_signature" | "bad_payload"; status: 400 | 401 | 503 }
  | { ignored: true; event: string; fields: string[] }
  | {
      eventId: string; eventType: string; occurredAt: Date; fields: string[];
      payload: { event: string; session_id: string | null; data: { bot_id: string } & ExitReason };
      /** Set for a leave or a failure: the fields the webhook logs. */
      exit: { failed: boolean; session_id: string | null } | null;
    };

/**
 * Events after which the bot is gone or going. The worker asks MeetStream for
 * the bot's state, which names no reason, so the event's own is the only one.
 */
const LEAVE_EVENTS = new Set(["bot.leaving", "bot.stopped", "bot.done"]);
const FAILED_EVENT = /fail|error|denied|not_?allowed|reject/;
/** mapMeetstreamBot's failed statuses, for a status event that reports one. */
const FAILED_STATUS = new Set(["error", "failed", "denied", "notallowed", "recordingpermissiondenied"]);

/**
 * The provider's own words, cut to 200 characters. Links go entirely: a
 * meeting link can carry its passcode. Credentials, emails and phone numbers
 * are masked as they are in logs.
 */
function reasonText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = redactString(value.slice(0, 2000)
    .replace(/\b[a-z][a-z\d+.-]*:\/\/\S*/gi, "[link]")
    .replace(/\b(?:[\w-]+\.)+[a-z]{2,}\/\S*/gi, "[link]")
    .replace(/\s+/g, " ")
    .trim());
  return text ? text.slice(0, 200) : undefined;
}

function exitReason(body: Record<string, unknown>): ExitReason {
  const status = typeof body.bot_status === "string" ? body.bot_status.trim() : "";
  const code = typeof body.status_code === "string" && /^\d{1,6}$/.test(body.status_code) ? Number(body.status_code) : body.status_code;
  const message = reasonText(body.message);
  return {
    ...(/^[\w .:-]{1,64}$/.test(status) ? { bot_status: status } : {}),
    ...(typeof code === "number" && Number.isInteger(code) && code >= 0 && code < 1e6 ? { status_code: code } : {}),
    ...(message ? { message } : {}),
  };
}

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
  const reason = event.startsWith("bot.") ? exitReason(body) : {};
  const failed = event.startsWith("bot.") &&
    (FAILED_EVENT.test(event) || FAILED_STATUS.has((reason.bot_status ?? "").toLowerCase().replace(/[\s_-]/g, "")));
  const exit = failed || LEAVE_EVENTS.has(event);
  // A signed workspace webhook has no session in its URL; the session id Wiss
  // set as a custom attribute names it for the log. Never for the binding.
  const attributes = body.custom_attributes as Record<string, unknown> | null | undefined;
  const named = typeof attributes?.session_id === "string" && /^[\w-]{1,128}$/.test(attributes.session_id) ? attributes.session_id : null;
  return {
    eventId: sha256(JSON.stringify([body.bot_id, event, body.timestamp ?? null, sessionId])),
    eventType: event,
    fields,
    occurredAt: Number.isFinite(at) ? new Date(at) : signed ? new Date(signedAt) : new Date(),
    // The worker checks the callback's session binding and fetches current state.
    // No meeting content, API keys, download URLs or callback tokens are
    // retained; a leave or failure keeps its short, scrubbed reason.
    payload: { event, session_id: sessionId, data: { bot_id: body.bot_id, ...(exit ? reason : {}) } },
    exit: exit ? { failed, session_id: sessionId ?? named } : null,
  };
}
