import "server-only";
import { NextResponse } from "next/server";
import { withService, withServiceTx } from "../db";
import { env } from "../env";
import { drainSoon, enqueue, idempotencyKey, QUEUES } from "../jobs";
import { log } from "../log";
import { storeLivePhrase } from "../live-transcripts";
import { parseMeetingUrl } from "../meetingLinks";
import { looksLikeBot, parseAttendeeLive, verifyAttendeeSignature } from "../adapters/attendee";
import { decodeBotId } from "../adapters/bot";
import { getAccessToken } from "./integrations";

/**
 * POST /webhooks/attendee — Attendee's bot-level webhooks. §8.2, §15.4
 *
 * Every delivery is signed (X-Webhook-Signature, HMAC-SHA256 under the
 * project's webhook secret) and carries its own idempotency_key. A state
 * change is recorded and handed to capture.bot_event, which asks Attendee for
 * the bot's current state, so a late or repeated delivery cannot move a
 * session backwards. A transcribed utterance goes straight into the shared
 * live-transcript store the assistant reads. Participant events are counted
 * in the log only (never names), which is how an emptied room shows up there.
 */

const MAX_BYTES = 512 * 1024;
const SESSION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const BOT_ID = /^[\w-]{1,128}$/;

export async function POST_attendeeWebhook(request: Request): Promise<Response> {
  const secret = env.attendeeWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });
  if (!verifyAttendeeSignature(raw, request.headers.get("x-webhook-signature"), secret)) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    payload = value as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }
  const trigger = typeof payload.trigger === "string" ? payload.trigger : "";
  const botId = typeof payload.bot_id === "string" && BOT_ID.test(payload.bot_id) ? payload.bot_id : null;
  const deliveryId = typeof payload.idempotency_key === "string" ? payload.idempotency_key.slice(0, 200) : null;
  const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
  const metadata = (payload.bot_metadata && typeof payload.bot_metadata === "object" ? payload.bot_metadata : {}) as Record<string, unknown>;
  // The session is named twice: in the URL Wiss registered for this bot, and
  // in the metadata it gave the bot. Both are Wiss's own and signed over here.
  const urlSession = new URL(request.url).searchParams.get("session_id");
  const sessionId = [urlSession, metadata.wiss_session_id].find((v): v is string => typeof v === "string" && SESSION_ID.test(v)) ?? null;
  if (!botId) return NextResponse.json({ received: true, ignored: "no_bot" });

  if (trigger === "bot.state_change") {
    const change = {
      new_state: typeof data.new_state === "string" ? data.new_state.slice(0, 64) : null,
      old_state: typeof data.old_state === "string" ? data.old_state.slice(0, 64) : null,
      event_type: typeof data.event_type === "string" ? data.event_type.slice(0, 64) : null,
      event_sub_type: typeof data.event_sub_type === "string" ? data.event_sub_type.slice(0, 64) : null,
    };
    // Why a bot left or failed, as Attendee states it (fixed codes, never prose).
    const exit = ["leaving", "post_processing", "ended", "fatal_error"].includes(change.new_state ?? "");
    log[change.new_state === "fatal_error" ? "warn" : "info"](exit ? "attendee bot exit" : "attendee bot state", {
      bot_id: botId, session_id: sessionId, ...change,
    });
    // Tenant predicate: a signed provider event; the worker resolves and validates its session binding.
    await withServiceTx(async (db) => {
      const row = await db.maybe<{ id: string }>(
        `insert into app.webhook_events (provider, external_event_id, event_type, occurred_at, payload)
         values ('attendee', $1, $2, $3, $4)
         on conflict (provider, external_event_id) do nothing
         returning id`,
        [
          deliveryId ?? `${botId}:${change.new_state}:${typeof data.created_at === "string" ? data.created_at : Date.now()}`,
          `bot.state_change:${change.new_state ?? "unknown"}`.slice(0, 120),
          typeof data.created_at === "string" && Number.isFinite(Date.parse(data.created_at)) ? new Date(data.created_at) : new Date(),
          JSON.stringify({ event: trigger, session_id: sessionId, data: { bot_id: botId, ...change } }),
        ],
      );
      if (row) {
        await enqueue(db, QUEUES.captureBotEvent, { webhook_event_id: row.id, provider: "attendee" },
          { key: idempotencyKey(QUEUES.captureBotEvent, ["attendee", row.id]) });
      }
    });
    drainSoon([QUEUES.captureBotEvent]);
    return NextResponse.json({ received: true });
  }

  if (trigger === "transcript.update") {
    if (!sessionId) return NextResponse.json({ received: true, ignored: "no_session" });
    const phrase = parseAttendeeLive(data, botId);
    if (phrase === "invalid") return NextResponse.json({ error: "bad_payload" }, { status: 400 });
    if (phrase === "ignored") return NextResponse.json({ received: true });
    try {
      // Tenant predicate: the signed session id, then its stored bot and workspace binding (storeLivePhrases checks both).
      const stored = await withServiceTx((db) => storeLivePhrase(db, sessionId, phrase));
      return NextResponse.json({ received: true, stored });
    } catch {
      log.error("live transcript storage failed", { session_id: sessionId, provider: "attendee" });
      // Attendee retries a non-2xx delivery.
      return NextResponse.json({ error: "temporarily_unavailable" }, { status: 503 });
    }
  }

  if (trigger === "participant_events.join_leave") {
    const eventType = typeof data.event_type === "string" ? data.event_type.slice(0, 32) : null;
    // A person (not another notetaker) came in: the meeting is not an empty
    // room, and the no-one-came check (workers/capture.ts) stands down.
    const person = eventType === "join" && !looksLikeBot(typeof data.participant_name === "string" ? data.participant_name : "");
    log.info("attendee participant event", {
      bot_id: botId, session_id: sessionId, event_type: eventType,
      is_host: data.participant_is_host === true, person,
    });
    if (person && sessionId) {
      // Tenant predicate: the signed session id, bound to this bot's handle.
      await withService((db) =>
        db.query(
          `update app.sessions set humans_seen_at = now()
            where id = $1 and external_bot_id like $2
              and (humans_seen_at is null or humans_seen_at < coalesce(started_at, created_at))`,
          [sessionId, `attendee:${botId.replace(/[_%\\]/g, "\\$&")}:%`],
        ),
      ).catch(() => log.warn("participant sighting not recorded", { session_id: sessionId }));
    }
    return NextResponse.json({ received: true });
  }

  if (trigger === "bot_logs.update" && (data.level === "error" || data.level === "warning")) {
    log.warn("attendee bot log", {
      bot_id: botId, session_id: sessionId,
      level: data.level, entry_type: typeof data.entry_type === "string" ? data.entry_type.slice(0, 64) : null,
    });
  }
  return NextResponse.json({ received: true });
}

/**
 * POST /webhooks/attendee/zoom-tokens — Attendee's zoom_tokens callback, made
 * as a Zoom bot joins. §8.2
 *
 * Zoom admits a bot to a meeting another account hosts only on behalf of a
 * user of the bot's app (an on-behalf token, required since March 2026). The
 * user is the meeting's owner in Wiss, through their own Zoom connection
 * (user:read:token). Signed like Attendee's webhooks; the session is the one
 * Wiss put in the bot's metadata. With no Zoom connection, or Zoom refusing,
 * the answer is empty and the bot joins as it would have: fine for a meeting
 * the app's own account hosts. Tokens are never logged.
 */
export async function POST_attendeeZoomTokens(request: Request): Promise<Response> {
  const secret = env.attendeeWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  const raw = await request.text();
  if (raw.length > 64 * 1024) return NextResponse.json({ error: "too_large" }, { status: 413 });
  if (!verifyAttendeeSignature(raw, request.headers.get("x-webhook-signature"), secret)) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }
  let payload: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    payload = value as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }
  const none = () => NextResponse.json({}, { headers: { "cache-control": "no-store" } });
  const botId = typeof payload.bot_id === "string" && BOT_ID.test(payload.bot_id) ? payload.bot_id : null;
  const metadata = (payload.bot_metadata && typeof payload.bot_metadata === "object" ? payload.bot_metadata : {}) as Record<string, unknown>;
  const urlSession = new URL(request.url).searchParams.get("session_id");
  const sessionId = [urlSession, metadata.wiss_session_id].find((v): v is string => typeof v === "string" && SESSION_ID.test(v)) ?? null;
  if (payload.callback_type !== "zoom_tokens" || !botId || !sessionId) return none();

  const parsed = parseMeetingUrl(typeof payload.meeting_url === "string" ? payload.meeting_url : "");
  if (!parsed.ok || parsed.target.platform !== "zoom") return none();

  const owner = await withService((db) =>
    // Tenant predicate: the signed session id; the owner found is the only user whose connection is read.
    db.maybe<{ owner_user_id: string; external_bot_id: string | null; integration_id: string | null }>(
      `select s.owner_user_id, s.external_bot_id,
              (select i.id from app.integrations i
                where i.user_id = s.owner_user_id and i.kind = 'zoom' and i.status = 'active') as integration_id
         from app.sessions s
        where s.id = $1 and s.deleted_at is null`,
      [sessionId],
    ),
  );
  // Called as the bot joins, which can be before Wiss has stored its id: then
  // the signed metadata is the binding. A stored id that differs is not ours.
  const stored = owner?.external_bot_id ? decodeBotId(owner.external_bot_id) : null;
  if (!owner || (stored && (stored.provider !== "attendee" || stored.meetingId !== botId))) return none();
  if (!owner.integration_id) {
    log.info("zoom tokens: owner has no Zoom connection", { session_id: sessionId, bot_id: botId });
    return none();
  }

  const access = await getAccessToken(owner.integration_id).catch(() => null);
  if (!access || access.kind !== "zoom") {
    log.warn("zoom tokens: no usable Zoom token", { session_id: sessionId, bot_id: botId });
    return none();
  }
  try {
    const url = new URL("https://api.zoom.us/v2/users/me/token");
    url.searchParams.set("type", "onbehalf");
    url.searchParams.set("meeting_id", parsed.target.nativeId);
    const res = await fetch(url, { headers: { authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      log.warn("zoom tokens: on-behalf token refused", { session_id: sessionId, bot_id: botId, status: res.status });
      return none();
    }
    const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
    if (typeof body?.token !== "string" || !body.token) return none();
    log.info("zoom tokens: on-behalf token issued", { session_id: sessionId, bot_id: botId });
    return NextResponse.json({ onbehalf_token: body.token }, { headers: { "cache-control": "no-store" } });
  } catch {
    log.warn("zoom tokens: Zoom unreachable", { session_id: sessionId, bot_id: botId });
    return none();
  }
}
