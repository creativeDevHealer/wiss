import "server-only";
import { createHmac } from "node:crypto";
import { NextResponse } from "next/server";
import { encryptSecret, hmacHex, safeEqual, sha256 } from "../crypto";
import { withServiceTx, type Db } from "../db";
import { env } from "../env";
import { drainSoon, enqueue, idempotencyKey, QUEUES, type QueueName } from "../jobs";
import { phoneLookupHash } from "../phone";
import { isStopReply } from "../optout";
import { meetstreamEvent } from "../adapters/meetstream-webhook";
import { log } from "../log";
import { freshWhatsappCommand } from "../whatsapp-join";

/**
 * Inbound webhooks from the meeting, delivery and conferencing platforms. §13.4, §15.4
 *
 * Every one follows §15.4:
 *   1  read the raw body — do not parse first
 *   2  verify the signature over the raw bytes; 401 on mismatch
 *   3  reject a timestamp outside a 5-minute window, where the provider sends one
 *   4  upsert app.webhook_events on (provider, external_event_id); a duplicate
 *      is answered 200 and not processed again
 *   5  enqueue a handler job; return 200 at once
 * The handler applies the effect idempotently, off the request path — a slow
 * handler inline turns a provider's retries into a storm. Unconfigured is 503,
 * never an open endpoint.
 */

const REPLAY_WINDOW_SECONDS = 300;

/**
 * Records one event and enqueues its handler, in one transaction. Returns
 * false for a duplicate. The payload stored is what the handler needs — never
 * a phone number or a token.
 */
async function recordAndEnqueue(
  db: Db,
  input: {
    provider: string;
    externalEventId: string;
    eventType: string;
    occurredAt: Date;
    payload: unknown;
    queue: QueueName;
  },
): Promise<boolean> {
  const row = await db.maybe<{ id: string }>(
    `insert into app.webhook_events (provider, external_event_id, event_type, occurred_at, payload)
     values ($1, $2, $3, $4, $5)
     on conflict (provider, external_event_id) do nothing
     returning id`,
    [input.provider, input.externalEventId.slice(0, 300), input.eventType.slice(0, 120), input.occurredAt, JSON.stringify(input.payload ?? {})],
  );
  if (!row) return false;
  await enqueue(
    db,
    input.queue,
    { webhook_event_id: row.id, provider: input.provider },
    { key: idempotencyKey(input.queue, [input.provider, row.id]) },
  );
  return true;
}

function timestampFrom(value: string | null): Date | null {
  if (!value || !/^\d+(\.\d+)?$/.test(value)) return null;
  const n = Number(value);
  // Seconds or milliseconds, whichever the provider chose.
  return new Date(n > 1e12 ? n : n * 1000);
}

function withinWindow(at: Date): boolean {
  return Math.abs(Date.now() - at.getTime()) <= REPLAY_WINDOW_SECONDS * 1000;
}

// ---------------------------------------------------------------------------
// Meeting bots (MeetStream and legacy Vexa) — §8.2
// ---------------------------------------------------------------------------

/**
 * POST /webhooks/bots
 *
 * Vexa signs `"{timestamp}.{raw body}"` with HMAC-SHA256 under the webhook
 * secret: `X-Webhook-Signature: sha256=<hex>`, `X-Webhook-Timestamp: <unix s>`.
 * Older deployments send only `Authorization: Bearer <secret>`; that is
 * accepted only when no signature header is present, and still inside the
 * replay window when a timestamp is. The event itself is not trusted for
 * state: the handler asks the provider for the meeting's current status, so an
 * out-of-order or replayed delivery cannot move a session backwards.
 */
export async function POST_botEvents(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get("provider") === "meetstream" || request.headers.has("x-meetstream-signature") ||
      (env.botProvider === "meetstream" && !request.headers.has("x-webhook-signature") && !request.headers.has("authorization"))) {
    const event = meetstreamEvent(await request.text(), request.headers, url, {
      callbackSecret: env.meetstreamCallbackSecret,
      webhookSecret: env.meetstreamWebhookSecret,
    });
    if ("error" in event) return NextResponse.json({ error: event.error }, { status: event.status });
    log.info("meetstream webhook", {
      event: "ignored" in event ? event.event : event.eventType,
      ignored: "ignored" in event,
      fields: event.fields.join(","),
    });
    if ("ignored" in event) return NextResponse.json({ received: true });
    if (event.exit) {
      // Nothing else records why MeetStream ended a bot: its timers, the host,
      // or a failure. Logged as provider_message: the logger reduces a field
      // named "message" to its length, as meeting content.
      const { bot_id, bot_status, status_code, message } = event.payload.data;
      log[event.exit.failed ? "warn" : "info"]("meetstream bot exit", {
        event: event.eventType, bot_id, session_id: event.exit.session_id,
        bot_status: bot_status ?? null, status_code: status_code ?? null, provider_message: message ?? null,
      });
    }
    // Tenant predicate: verified provider event id; the worker resolves and validates its session binding.
    await withServiceTx((db) => recordAndEnqueue(db, {
      provider: "meetstream",
      externalEventId: event.eventId,
      eventType: event.eventType,
      occurredAt: event.occurredAt,
      payload: event.payload,
      queue: QUEUES.captureBotEvent,
    }));
    drainSoon([QUEUES.captureBotEvent]);
    return NextResponse.json({ received: true });
  }
  const secret = env.vexaWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  const tsHeader = request.headers.get("x-webhook-timestamp");
  const signature = request.headers.get("x-webhook-signature");
  const at = timestampFrom(tsHeader);

  if (signature) {
    if (!at || !withinWindow(at)) return NextResponse.json({ error: "stale_request" }, { status: 401 });
    const offered = signature.replace(/^sha256=/i, "").trim().toLowerCase();
    if (!safeEqual(offered, hmacHex(secret, `${tsHeader}.${raw}`))) {
      return NextResponse.json({ error: "bad_signature" }, { status: 401 });
    }
  } else {
    const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!bearer || !safeEqual(bearer, secret)) return NextResponse.json({ error: "bad_signature" }, { status: 401 });
    if (at && !withinWindow(at)) return NextResponse.json({ error: "stale_request" }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }

  const eventType = String(payload.event_type ?? payload.event ?? payload.type ?? "unknown");
  const eventId =
    (typeof payload.event_id === "string" && payload.event_id) ||
    (typeof payload.delivery_id === "string" && payload.delivery_id) ||
    sha256(raw);

  // Service pool: an inbound webhook has no user; the event is keyed by provider and event id.
  await withServiceTx((db) =>
    recordAndEnqueue(db, {
      provider: "vexa",
      externalEventId: eventId,
      eventType,
      occurredAt: at ?? new Date(),
      payload,
      queue: QUEUES.captureBotEvent,
    }),
  );
  // Admission and the meeting's end matter within seconds, not at the next tick.
  drainSoon([QUEUES.captureBotEvent]);
  return NextResponse.json({ received: true });
}

// ---------------------------------------------------------------------------
// WhatsApp — FR-DLV-022, FR-DLV-023
// ---------------------------------------------------------------------------

/** GET /webhooks/whatsapp — Meta's subscription handshake. */
export async function GET_whatsappVerify(request: Request): Promise<Response> {
  if (!env.whatsappVerifyToken) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge") ?? "";
  if (mode === "subscribe" && safeEqual(token, env.whatsappVerifyToken)) {
    return new NextResponse(challenge, { status: 200, headers: { "content-type": "text/plain" } });
  }
  return NextResponse.json({ error: "forbidden" }, { status: 403 });
}

interface MetaPayload {
  entry?: {
    changes?: {
      value?: {
        metadata?: { phone_number_id?: string };
        messages?: {
          id?: string;
          from?: string;
          type?: string;
          text?: { body?: string };
          // A quick-reply button ("STOP") and an interactive reply carry their text here.
          button?: { text?: string };
          interactive?: { button_reply?: { title?: string } };
          timestamp?: string;
        }[];
        // Delivery reports for messages this app sent, on the same "messages" field.
        statuses?: { id?: string; status?: string; errors?: { code?: number }[] }[];
      };
    }[];
  }[];
}

type MetaStatus = { id: string; status: string; code: number | null };

/**
 * Meta's delivery report for a summary this app sent. FR-DLV-022
 *
 * Only ever moves a row forward from queued/sent, so a repeated or late report
 * changes nothing. "read" implies delivered. A template error (132xxx) is told
 * apart from the rest, as at send time.
 */
async function applyWhatsappStatus(db: Db, st: MetaStatus): Promise<void> {
  if (st.status === "delivered" || st.status === "read") {
    await db.query(
      `update app.deliveries set status = 'delivered', settled_at = now()
        where provider_message_id = $1 and channel = 'whatsapp' and status in ('queued','sent')`,
      [st.id],
    );
  } else if (st.status === "failed") {
    const code = st.code !== null && st.code >= 132000 && st.code < 133000 ? "template_rejected" : "provider_rejected";
    await db.query(
      `update app.deliveries set status = 'failed', error_code = $2, settled_at = now()
        where provider_message_id = $1 and channel = 'whatsapp' and status in ('queued','sent')`,
      [st.id, code],
    );
  }
}

/**
 * Twilio's scheme: HMAC-SHA1, keyed by the auth token, over the full URL it
 * called followed by every POST parameter as key+value in key order.
 */
function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", authToken).update(data).digest("base64");
}

/**
 * POST /webhooks/whatsapp — inbound messages and delivery reports. Messages support STOP and verified meeting commands; reports settle delivery rows.
 *
 * Meta sends no timestamp header, so replay protection is the message id: each
 * is recorded once in app.webhook_events. The stored payload holds the keyed
 * hash of the number, never the number (§13.4).
 */
export async function POST_whatsappInbound(request: Request): Promise<Response> {
  const raw = await request.text();
  const inbound: { id: string; from: string; body: string; at: Date; verifiedDestination?: boolean }[] = [];
  const statuses: MetaStatus[] = [];

  if (env.whatsappProvider === "twilio") {
    if (!env.twilioAuthToken) return NextResponse.json({ error: "not_configured" }, { status: 503 });
    const params = Object.fromEntries(new URLSearchParams(raw));
    const url = `${env.appUrl}${new URL(request.url).pathname}`;
    const offered = request.headers.get("x-twilio-signature") ?? "";
    if (!safeEqual(offered, twilioSignature(env.twilioAuthToken, url, params))) {
      return NextResponse.json({ error: "bad_signature" }, { status: 401 });
    }
    const from = (params.From ?? "").replace(/^whatsapp:/, "");
    if (from && params.Body) {
      inbound.push({ id: params.MessageSid || params.SmsSid || sha256(raw), from, body: params.Body, at: new Date() });
    }
  } else {
    if (!env.whatsappAppSecret) return NextResponse.json({ error: "not_configured" }, { status: 503 });
    const offered = (request.headers.get("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
    if (!safeEqual(offered, hmacHex(env.whatsappAppSecret, raw))) {
      return NextResponse.json({ error: "bad_signature" }, { status: 401 });
    }
    let payload: MetaPayload;
    try {
      payload = JSON.parse(raw) as MetaPayload;
    } catch {
      return NextResponse.json({ error: "bad_payload" }, { status: 400 });
    }
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.value?.metadata?.phone_number_id && change.value.metadata.phone_number_id !== env.whatsappPhoneId) continue;
        for (const m of change.value?.messages ?? []) {
          const body = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title;
          if (m.from && body) {
            inbound.push({
              id: m.id || sha256(`${m.from}|${m.timestamp ?? ""}|${body}`),
              from: `+${m.from.replace(/^\+/, "")}`,
              body,
              verifiedDestination: change.value?.metadata?.phone_number_id === env.whatsappPhoneId && !!m.id && !!timestampFrom(m.timestamp ?? null),
              at: timestampFrom(m.timestamp ?? null) ?? new Date(),
            });
          }
        }
        for (const st of change.value?.statuses ?? []) {
          if (st.id && st.status) statuses.push({ id: st.id, status: st.status, code: st.errors?.[0]?.code ?? null });
        }
      }
    }
  }

  const stops = inbound.filter((m) => isStopReply(m.body));
  if (stops.length) {
    // Service pool: an inbound message has no user; each is keyed by its provider message id.
    await withServiceTx(async (db) => {
      for (const message of stops) {
        await recordAndEnqueue(db, {
          provider: "whatsapp",
          externalEventId: message.id,
          eventType: "stop",
          occurredAt: message.at,
          payload: { kind: "stop", phone_hash: phoneLookupHash(message.from) },
          queue: QUEUES.integrationWebhook,
        });
      }
    });
  }

  // Only Meta's signed, fresh text messages on this business number may
  // create commands. No transcript/number is stored as plaintext in the queue.
  const commands = env.whatsappProvider === "meta"
    ? inbound.filter(m => m.verifiedDestination && !isStopReply(m.body) && /^\+[1-9]\d{7,14}$/.test(m.from) && m.body.length <= 8000 && freshWhatsappCommand(m.at)) : [];
  if (commands.length) {
    // Service pool: signed inbound event IDs on our business number; binding resolves the tenant later.
    await withServiceTx(async db => {
      for (const m of commands) await recordAndEnqueue(db, {
        provider:"whatsapp",externalEventId:m.id,eventType:"join_command",occurredAt:m.at,
        payload:{kind:"join_command",phone_hash:phoneLookupHash(m.from),
          command_enc:encryptSecret(JSON.stringify({phone:m.from,body:m.body}))!.toString("base64")},
        queue:QUEUES.integrationWebhook,
      });
    });
    drainSoon([QUEUES.integrationWebhook]);
  }

  if (statuses.length) {
    // Service pool: a delivery report has no user; each names the message id this app stored.
    await withServiceTx(async (db) => {
      for (const st of statuses) await applyWhatsappStatus(db, st);
    });
  }

  // 200 whatever the content: anything else makes the provider retry, and an
  // ordinary reply is not this endpoint's to process.
  return env.whatsappProvider === "twilio"
    ? new NextResponse("<Response/>", { status: 200, headers: { "content-type": "text/xml" } })
    : NextResponse.json({ received: true });
}

// ---------------------------------------------------------------------------
// Zoom — FR-INT-013, FR-INT-014
// ---------------------------------------------------------------------------

/**
 * POST /webhooks/zoom — URL validation and app deauthorization.
 *
 * Zoom signs `v0:{timestamp}:{body}` with the app's secret token, and the
 * timestamp is held to the replay window. URL validation is answered inline
 * (Zoom waits for it); a deauthorisation is recorded, de-duplicated and applied
 * by the integrations worker, which deletes the connection and everything
 * synced through it.
 */
export async function POST_zoomEvents(request: Request): Promise<Response> {
  const secret = env.zoomWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  const ts = request.headers.get("x-zm-request-timestamp") ?? "";
  const at = timestampFrom(ts);
  if (!at || !withinWindow(at)) {
    return NextResponse.json({ error: "stale_request" }, { status: 401 });
  }
  const offered = request.headers.get("x-zm-signature") ?? "";
  if (!safeEqual(offered, `v0=${hmacHex(secret, `v0:${ts}:${raw}`)}`)) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }

  let event: { event?: string; event_ts?: number; payload?: { plainToken?: string; user_id?: string; account_id?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }

  if (event.event === "endpoint.url_validation" && event.payload?.plainToken) {
    return NextResponse.json({
      plainToken: event.payload.plainToken,
      encryptedToken: hmacHex(secret, event.payload.plainToken),
    });
  }

  if (event.event === "app_deauthorized" && event.payload?.user_id) {
    // Service pool: the event names a Zoom account, not one of our users.
    await withServiceTx((db) =>
      recordAndEnqueue(db, {
        provider: "zoom",
        externalEventId: `${event.event}:${event.payload!.user_id}:${event.event_ts ?? sha256(raw)}`,
        eventType: event.event!,
        occurredAt: typeof event.event_ts === "number" ? new Date(event.event_ts) : at,
        payload: { event: event.event, user_id: event.payload!.user_id, account_id: event.payload!.account_id ?? null },
        queue: QUEUES.integrationWebhook,
      }),
    );
  }

  return NextResponse.json({ received: true });
}
