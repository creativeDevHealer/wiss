import "server-only";
import { NextResponse } from "next/server";
import { withServiceTx } from "../db";
import { env } from "../env";
import { drainSoon, enqueue, idempotencyKey, QUEUES } from "../jobs";
import { log } from "../log";
import { verifySkribbySignature } from "../adapters/skribby";

/**
 * POST /webhooks/skribby — Skribby's bot webhooks. §8.2, §15.4
 *
 * Every delivery is signed (X-Skribby-Signature, HMAC-SHA256 over the
 * timestamp and the raw body) and carries its own X-Skribby-Webhook-Id.
 * Skribby's only event is status_update. It is recorded and handed to
 * capture.bot_event, which asks Skribby for the bot's current status, so a
 * late or repeated delivery cannot move a session backwards. Skribby sends
 * each one once and never retries; capture_scan polls for any that is lost.
 */

const MAX_BYTES = 512 * 1024;
const SESSION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const BOT_ID = /^[\w-]{1,64}$/;

export async function POST_skribbyWebhook(request: Request): Promise<Response> {
  const secret = env.skribbyWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BYTES) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const timestamp = request.headers.get("x-skribby-timestamp");
  if (!verifySkribbySignature(raw, request.headers.get("x-skribby-signature"), timestamp, secret)) {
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
  const type = typeof payload.type === "string" ? payload.type : "";
  const botId = typeof payload.bot_id === "string" && BOT_ID.test(payload.bot_id) ? payload.bot_id : null;
  const deliveryId = request.headers.get("x-skribby-webhook-id")?.slice(0, 200) ?? null;
  const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
  const metadata = (payload.custom_metadata && typeof payload.custom_metadata === "object" ? payload.custom_metadata : {}) as Record<string, unknown>;
  // The session is named twice: in the URL Wiss registered for this bot, and
  // in the metadata it gave the bot. Both are Wiss's own and signed over here.
  const urlSession = new URL(request.url).searchParams.get("session_id");
  const sessionId = [urlSession, metadata.wiss_session_id].find((v): v is string => typeof v === "string" && SESSION_ID.test(v)) ?? null;
  if (!botId) return NextResponse.json({ received: true, ignored: "no_bot" });
  if (type !== "status_update") return NextResponse.json({ received: true, ignored: "event_type" });

  const change = {
    new_status: typeof data.new_status === "string" ? data.new_status.slice(0, 64) : null,
    old_status: typeof data.old_status === "string" ? data.old_status.slice(0, 64) : null,
    stop_reason: typeof data.stop_reason === "string" ? data.stop_reason.slice(0, 64) : null,
  };
  // Why a bot left or failed, as Skribby states it (fixed codes, never prose).
  const failed = ["not_admitted", "auth_required", "invalid_credentials", "invalid_api_key", "failed", "bot_detected"].includes(change.new_status ?? "");
  const exit = failed || ["leaving", "finished"].includes(change.new_status ?? "");
  log[failed ? "warn" : "info"](exit ? "skribby bot exit" : "skribby bot state", { bot_id: botId, session_id: sessionId, ...change });

  const occurred = Number(timestamp) * 1000;
  // Tenant predicate: a signed provider event; the worker resolves and validates its session binding.
  await withServiceTx(async (db) => {
    const row = await db.maybe<{ id: string }>(
      `insert into app.webhook_events (provider, external_event_id, event_type, occurred_at, payload)
       values ('skribby', $1, $2, $3, $4)
       on conflict (provider, external_event_id) do nothing
       returning id`,
      [
        deliveryId ?? `${botId}:${change.new_status}:${timestamp}`,
        `status_update:${change.new_status ?? "unknown"}`.slice(0, 120),
        Number.isFinite(occurred) && occurred > 0 ? new Date(occurred) : new Date(),
        JSON.stringify({ event: type, session_id: sessionId, data: { bot_id: botId, ...change } }),
      ],
    );
    if (row) {
      await enqueue(db, QUEUES.captureBotEvent, { webhook_event_id: row.id, provider: "skribby" },
        { key: idempotencyKey(QUEUES.captureBotEvent, ["skribby", row.id]) });
    }
  });
  drainSoon([QUEUES.captureBotEvent]);
  return NextResponse.json({ received: true });
}
