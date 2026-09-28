import "server-only";
import { NextResponse } from "next/server";
import { withServiceTx } from "../db";
import { env } from "../env";
import { drainSoon, enqueue, idempotencyKey, QUEUES } from "../jobs";
import { log } from "../log";
import { storeLivePhrase } from "../live-transcripts";
import { parseAttendeeLive, verifyAttendeeSignature } from "../adapters/attendee";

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
    log.info("attendee participant event", {
      bot_id: botId, session_id: sessionId,
      event_type: typeof data.event_type === "string" ? data.event_type.slice(0, 32) : null,
      is_host: data.participant_is_host === true,
    });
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
