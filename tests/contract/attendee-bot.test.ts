/**
 * Contract: Attendee (app.attendee.dev) as adapters/attendee.ts and
 * api/attendee-webhook.ts call it. Request shapes follow Attendee's OpenAPI
 * document (POST /api/v1/bots, /recording, /transcript, /participants,
 * /leave, /send_chat_message) and its webhook guide (X-Webhook-Signature over
 * sorted-key JSON, bot.state_change, transcript.update).
 */
import "./env/attendee-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { bot, BotError, decodeBotId } from "../../src/lib/server/adapters/bot";
import { attendeeTranscriptionSettings, canonicalJson, mapAttendeeBot, parseAttendeeLive, parseAttendeeTranscript, verifyAttendeeSignature } from "../../src/lib/server/adapters/attendee";
import { POST_attendeeWebhook } from "../../src/lib/server/api/attendee-webhook";
import { QUEUES } from "../../src/lib/server/jobs";
import { jsonBody, rejection, withFetch, type Route } from "./harness";

const API = "https://app.attendee.dev/api/v1";
const BOT = "bot_3hfP0PXEsNinIZmh";
const ID = `attendee:${BOT}:meet:abc-defg-hij`;
const SESSION = "01H00000000000000000000003";
const SECRET = "dGVzdC1hdHRlbmRlZS13ZWJob29rLXNlY3JldA==";
const INPUT = {
  joinUrl: "https://meet.google.com/abc-defg-hij",
  displayName: "Wiss Notetaker (recording)",
  sessionId: SESSION,
  language: "he",
  joinMessage: "פתיחת העוזר בזמן אמת: https://wiss.example.com/live/x/float",
  recordVideo: true,
};
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const IMAGE: Route = { method: "GET", url: "https://wiss.example.com/brand/wiss-meeting-cover-video.png", response: { body: PNG, headers: { "content-type": "image/png" } } };
const created = (extra: Record<string, unknown> = {}): Route => ({
  method: "POST", url: `${API}/bots`,
  response: { status: 201, json: { id: BOT, state: "joining", events: [], metadata: {}, meeting_url: INPUT.joinUrl, transcription_state: "not_started", recording_state: "not_started", join_at: null, deduplication_key: `wiss:${SESSION}`, ...extra } },
});
const detail = (bot: Record<string, unknown>): Route => ({ method: "GET", url: `${API}/bots/${BOT}`, response: { json: { id: BOT, events: [], ...bot } } });

test("dispatch creates a bot with the join message, Hebrew captions, gallery video and generous leave rules", async () => {
  await withFetch([IMAGE, created()], async (mock) => {
    assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: false, liveTranscriptEnabled: true });
    const call = mock.calls.find((c) => c.method === "POST")!;
    assert.equal(call.url, `${API}/bots`);
    assert.equal(call.headers.authorization, "Token test-attendee-key");
    const body = jsonBody(call);
    assert.equal(body.meeting_url, INPUT.joinUrl);
    assert.equal(body.bot_name, INPUT.displayName);
    assert.deepEqual(body.bot_image, { type: "image/png", data: PNG.toString("base64") });
    assert.deepEqual(body.bot_chat_message, { to: "everyone", message: INPUT.joinMessage });
    assert.deepEqual(body.metadata, { wiss_session_id: SESSION, wiss_join_message: "1" });
    assert.equal(body.deduplication_key, `wiss:${SESSION}`);
    assert.deepEqual(body.webhooks, [{
      url: `https://wiss.example.com/api/v1/webhooks/attendee?session_id=${SESSION}`,
      triggers: ["bot.state_change", "transcript.update", "participant_events.join_leave"],
    }]);
    // Google Meet's own Hebrew captions: near-instant, like the ones on screen.
    assert.deepEqual(body.transcription_settings, { meeting_closed_captions: { google_meet_language: "iw-IL" } });
    assert.deepEqual(body.recording_settings, { format: "mp4", view: "gallery_view", resolution: "720p" });
    const leave = body.automatic_leave_settings as Record<string, unknown>;
    assert.equal(leave.only_participant_in_meeting_timeout_seconds, 120);
    assert.equal(leave.waiting_room_timeout_seconds, 900);
    assert.equal(leave.wait_for_host_to_start_meeting_timeout_seconds, 900);
    assert.equal(leave.silence_timeout_seconds, 7260, "silence alone never ends a meeting");
    assert.equal(leave.max_uptime_seconds, 7260);
    assert.ok((leave.bot_keywords as string[]).includes("notetaker"));
    assert.ok((leave.bot_keywords as string[]).includes("fathom"));
  });
});

test("an audio-only plan records mp3; English captions; a retry is a new deduplication key", async () => {
  await withFetch([IMAGE, created()], async (mock) => {
    await bot().dispatch({ ...INPUT, language: "en", recordVideo: false, joinMessage: null, attempt: 2 });
    const body = jsonBody(mock.calls.find((c) => c.method === "POST")!);
    assert.equal((body.recording_settings as Record<string, unknown>).format, "mp3");
    assert.deepEqual(body.transcription_settings, { meeting_closed_captions: { google_meet_language: "en-US" } });
    assert.equal(body.deduplication_key, `wiss:${SESSION}:2`);
    assert.equal(body.bot_chat_message, undefined);
    assert.deepEqual(body.metadata, { wiss_session_id: SESSION, wiss_join_message: "0" });
  });
});

test("live transcription: each platform's captions in the meeting's language, or Deepgram, or none", () => {
  assert.deepEqual(attendeeTranscriptionSettings("captions", "he", "teams", "nova-3"), { meeting_closed_captions: { teams_language: "he-il" } });
  assert.deepEqual(attendeeTranscriptionSettings("captions", "en", "zoom", "nova-3"), { meeting_closed_captions: { zoom_language: "English" } });
  assert.deepEqual(attendeeTranscriptionSettings("captions", "he", "zoom", "nova-3"), { meeting_closed_captions: { zoom_language: "Hebrew" } });
  // Captions cannot detect a language: an unset one is Hebrew, Wiss's default.
  assert.deepEqual(attendeeTranscriptionSettings("captions", null, "meet", "nova-3"), { meeting_closed_captions: { google_meet_language: "iw-IL" } });
  assert.deepEqual(attendeeTranscriptionSettings("deepgram", "he", "meet", "nova-3"), { deepgram: { language: "he", model: "nova-3" } });
  assert.deepEqual(attendeeTranscriptionSettings("deepgram", null, "meet", "nova-3"), { deepgram: { language: "multi", model: "nova-3" } });
  assert.equal(attendeeTranscriptionSettings("none", "he", "meet", "nova-3"), null);
});

test("a repeated dispatch adopts the running bot its deduplication key names", async () => {
  await withFetch([
    IMAGE,
    { method: "POST", url: `${API}/bots`, response: { status: 400, json: { deduplication_key: ["A bot with this deduplication key already exists."] } } },
    { method: "GET", url: `${API}/bots?deduplication_key=`, response: { json: { results: [{ id: "bot_old", state: "ended" }, { id: BOT, state: "joined_recording" }] } } },
  ], async (mock) => {
    assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: true, liveTranscriptEnabled: true });
    assert.match(mock.calls.at(-1)!.url, /deduplication_key=wiss%3A01H00000000000000000000003$/);
  });
});

test("a refused create names only request fields, never the provider's words", async () => {
  await withFetch([IMAGE, { method: "POST", url: `${API}/bots`, response: { status: 400, json: { transcription_settings: ["Invalid language test-attendee-key private meeting content"] } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT));
    assert.ok(err instanceof BotError);
    assert.match(err.message, /attendee dispatch 400 \(validation_failed; fields=transcription_settings\)/);
    assert.equal(err.message.includes("test-attendee-key"), false);
    assert.equal(err.message.includes("private meeting content"), false);
    assert.equal(err.retryable, false);
  });
  await withFetch([IMAGE, { method: "POST", url: `${API}/bots`, response: { status: 401, json: { detail: "Invalid token." } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT)) as BotError;
    assert.equal(err.retryable, false);
    assert.match(err.message, /refused the credentials/);
  });
});

test("a create refused for the camera image is sent again without it, so the bot still joins", async () => {
  await withFetch([
    IMAGE,
    { method: "POST", url: `${API}/bots`, response: [
      { status: 400, json: { bot_image: ["Image is too large."] } },
      created().response as { status: number; json: unknown },
    ] },
  ], async (mock) => {
    assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: false, liveTranscriptEnabled: true });
    const posts = mock.calls.filter((c) => c.method === "POST").map((c) => jsonBody(c));
    assert.equal(posts.length, 2);
    assert.ok(posts[0].bot_image);
    assert.equal(posts[1].bot_image, undefined);
    assert.equal(posts[1].deduplication_key, posts[0].deduplication_key);
    assert.deepEqual(posts[1].bot_chat_message, posts[0].bot_chat_message);
  });
});

test("bot states map onto capture: in the meeting, gone, and why it never got in", () => {
  const joined = [{ type: "join_requested", created_at: "2026-09-28T10:00:00Z" }, { type: "joined_meeting", created_at: "2026-09-28T10:00:40Z" }];
  assert.deepEqual(mapAttendeeBot({ id: BOT, state: "joining" }), { state: "joining" });
  assert.deepEqual(mapAttendeeBot({ id: BOT, state: "waiting_room" }), { state: "waiting_room" });
  assert.deepEqual(mapAttendeeBot({ id: BOT, state: "joined_recording", events: joined, metadata: { wiss_join_message: "1" } }),
    { state: "capturing", startedAt: "2026-09-28T10:00:40.000Z", ending: false, joinMessageConfigured: true });
  assert.equal((mapAttendeeBot({ id: BOT, state: "leaving", events: joined }) as { ending?: boolean }).ending, true);
  assert.equal(mapAttendeeBot({ id: BOT, state: "post_processing", events: joined }).state, "done");
  assert.equal(mapAttendeeBot({ id: BOT, state: "ended", events: [...joined, { type: "bot_left_meeting", created_at: "2026-09-28T11:00:00Z" }] }).state, "done");
  const lobby = mapAttendeeBot({ id: BOT, state: "ended", events: [{ type: "could_not_join_meeting", sub_type: "waiting_room_timeout_exceeded" }] });
  assert.deepEqual([lobby.state, (lobby as { code?: string }).code], ["failed", "not_admitted"]);
  const hostless = mapAttendeeBot({ id: BOT, state: "ended", events: [{ type: "could_not_join_meeting", sub_type: "meeting_not_started" }] });
  assert.equal((hostless as { code?: string }).code, "host_absent");
  assert.equal(mapAttendeeBot({ id: BOT, state: "fatal_error", events: joined }).state, "failed");
  assert.deepEqual(mapAttendeeBot({ id: BOT, state: "joined_recording_permission_denied" }).state, "failed");
});

test("the recording is fetched once post-processing has ended, as video", async () => {
  await withFetch([detail({ state: "post_processing" })], async () => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "pending", detail: "provider post_processing" });
  });
  const mp4 = Buffer.from("fake-mp4-bytes");
  await withFetch([
    { method: "GET", url: `${API}/bots/${BOT}/recording`, response: { json: { url: "https://attendee-media.s3.amazonaws.com/rec.mp4?sig=1", start_timestamp_ms: 1790000000000 } } },
    detail({ state: "ended", recording_state: "complete" }),
    // S3 labels it binary/octet-stream; the .mp4 name says what it is.
    { method: "GET", url: "https://attendee-media.s3.amazonaws.com/rec.mp4", response: { body: mp4, headers: { "content-type": "binary/octet-stream", "content-length": String(mp4.length) } } },
  ], async (mock) => {
    const result = await bot().fetchRecording(ID);
    assert.equal(result.state, "ready");
    // Left streaming for capture to carry into storage: a meeting's video is hundreds of MB.
    if (result.state === "ready" && "stream" in result) {
      assert.equal(result.mime, "video/mp4");
      assert.equal(result.bytes, mp4.length);
      assert.deepEqual(Buffer.from(await new Response(result.stream).arrayBuffer()), mp4);
      assert.equal(result.recordingId, BOT);
    } else {
      assert.fail("expected a streamed recording");
    }
    const s3 = mock.calls.find((c) => c.url.startsWith("https://attendee-media"))!;
    assert.equal(s3.headers.authorization, undefined, "the API key never goes to storage");
  });
  await withFetch([
    { method: "GET", url: `${API}/bots/${BOT}/recording`, response: { status: 404, json: { detail: "Not found." } } },
    detail({ state: "ended", recording_state: "complete" }),
  ], async () => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "none" });
  });
});

test("the transcript lines up with the recording's clock, with speaker names", async () => {
  const start = 1790000000000;
  const parsed = parseAttendeeTranscript([
    { speaker_name: "Maya", speaker_uuid: "u1", timestamp_ms: start + 2500, duration_ms: 1500, transcription: { transcript: " שלום לכולם ", words: [] } },
    { speaker_name: "Dan", speaker_uuid: "u2", timestamp_ms: start + 500, duration_ms: 1000, transcription: "Hi" },
    { speaker_name: "Dan", speaker_uuid: "u2", timestamp_ms: start + 9000, duration_ms: 0, transcription: { transcript: "" } },
  ], start);
  assert.deepEqual(parsed.segments.map((s) => [s.start_ms, s.end_ms, s.speaker, s.text]), [
    [500, 1500, "Dan", "Hi"],
    [2500, 4000, "Maya", "שלום לכולם"],
  ]);
  await withFetch([
    { method: "GET", url: `${API}/bots/${BOT}/transcript`, response: { json: [{ speaker_name: "Maya", speaker_uuid: "u1", timestamp_ms: start + 1000, duration_ms: 500, transcription: { transcript: "hello" } }] } },
    { method: "GET", url: `${API}/bots/${BOT}/recording`, response: { json: { url: "https://x.s3/r.mp4", start_timestamp_ms: start } } },
  ], async () => {
    const t = await bot().transcript(ID);
    assert.deepEqual(t.segments.map((s) => [s.start_ms, s.text]), [[1000, "hello"]]);
  });
});

test("participants are read across pages; leaving and the chat message use Attendee's endpoints", async () => {
  await withFetch([
    { method: "GET", url: `${API}/bots/${BOT}/participants?cursor=2`, response: { json: { next: null, results: [{ id: "p3", name: "Dan", uuid: "u3", user_uuid: null, is_host: false }] } } },
    { method: "GET", url: `${API}/bots/${BOT}/participants`, response: { json: { next: `${API}/bots/${BOT}/participants?cursor=2`, results: [{ id: "p1", name: "Maya", uuid: "u1", user_uuid: null, is_host: true }, { id: "p2", name: "Maya", uuid: "u1b", user_uuid: null, is_host: false }] } } },
  ], async () => {
    assert.deepEqual((await bot().participants(ID)).map((p) => p.name), ["Maya", "Dan"]);
  });
  await withFetch([{ method: "POST", url: `${API}/bots/${BOT}/leave`, response: { json: { id: BOT, state: "leaving" } } }], async () => {
    await bot().leave(ID);
  });
  // Asking a bot that has already left to leave is not an error.
  await withFetch([
    { method: "POST", url: `${API}/bots/${BOT}/leave`, response: { status: 400, json: { error: "Bot is not in a valid state" } } },
    detail({ state: "ended" }),
  ], async () => {
    await bot().leave(ID);
  });
  await withFetch([{ method: "POST", url: `${API}/bots/${BOT}/send_chat_message`, response: { json: {} } }], async (mock) => {
    assert.deepEqual(await bot().announce(ID, "hello"), { sent: true, httpStatus: 200 });
    assert.deepEqual(jsonBody(mock.calls[0]), { to: "everyone", message: "hello" });
  });
  assert.equal(bot(ID).hasChatMessage, undefined, "Attendee posts the join message itself; Wiss never posts a second");
  assert.equal(decodeBotId(ID)?.provider, "attendee");
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/** Attendee's own signing, as in its documentation's Python and Node examples. */
function sign(payload: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return createHmac("sha256", Buffer.from(SECRET, "base64")).update(JSON.stringify(sort(payload)), "utf8").digest("base64");
}

test("signatures are checked over Attendee's canonical JSON, including floats written as 1.0 and Hebrew", () => {
  // Python's json.dumps writes 1.0 where JavaScript would write 1: the number's own text must be kept.
  const raw = '{"trigger": "transcript.update", "bot_id": "bot_x", "data": {"words": [{"start": 1.0, "end": 1.25}], "transcription": {"transcript": "שלום \\"עולם\\""}}}';
  assert.equal(canonicalJson(raw), '{"bot_id":"bot_x","data":{"transcription":{"transcript":"שלום \\"עולם\\""},"words":[{"end":1.25,"start":1.0}]},"trigger":"transcript.update"}');
  const python = createHmac("sha256", Buffer.from(SECRET, "base64")).update(canonicalJson(raw), "utf8").digest("base64");
  assert.equal(verifyAttendeeSignature(raw, python, SECRET), true);
  assert.equal(verifyAttendeeSignature(raw, "bm9wZQ==", SECRET), false);
  assert.equal(verifyAttendeeSignature(raw, null, SECRET), false);
  const payload = { trigger: "bot.state_change", bot_id: "bot_x", data: { new_state: "ended" } };
  assert.equal(verifyAttendeeSignature(JSON.stringify(payload), sign(payload), SECRET), true);
});

async function withDatabase(answer: (sql: string, params: readonly unknown[]) => unknown[], run: () => Promise<void>) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          const rows = answer(sql, params);
          return { rows, rowCount: rows.length };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try { await run(); } finally { Object.assign(pools, before); }
}

const post = (payload: unknown, signature = sign(payload)) => POST_attendeeWebhook(new Request(
  `https://wiss.example.com/api/v1/webhooks/attendee?session_id=${SESSION}`,
  { method: "POST", headers: { "content-type": "application/json", "x-webhook-signature": signature }, body: JSON.stringify(payload) },
));

test("an unsigned or mis-signed delivery is refused before anything is stored", async () => {
  await withDatabase(() => { throw new Error("nothing may be written"); }, async () => {
    const payload = { idempotency_key: "k1", bot_id: BOT, trigger: "bot.state_change", data: { new_state: "ended" } };
    assert.equal((await post(payload, "bm9wZQ==")).status, 401);
    assert.equal((await post(payload, "")).status, 401);
  });
});

test("a state change is recorded once and handed to the capture worker", async () => {
  const writes: { sql: string; params: readonly unknown[] }[] = [];
  await withDatabase((sql, params) => {
    writes.push({ sql, params });
    if (sql.includes("insert into app.webhook_events")) return [{ id: "evt-1" }];
    return [];
  }, async () => {
    const res = await post({
      idempotency_key: "8c2f", bot_id: BOT, bot_metadata: { wiss_session_id: SESSION }, trigger: "bot.state_change",
      data: { new_state: "post_processing", old_state: "joined_recording", created_at: "2026-09-28T11:00:00Z", event_type: "meeting_ended", event_sub_type: null },
    });
    assert.equal(res.status, 200);
  });
  const event = writes.find((w) => w.sql.includes("insert into app.webhook_events"))!;
  assert.equal(event.params[0], "8c2f");
  assert.equal(event.params[1], "bot.state_change:post_processing");
  assert.deepEqual(JSON.parse(String(event.params[3])), {
    event: "bot.state_change", session_id: SESSION,
    data: { bot_id: BOT, new_state: "post_processing", old_state: "joined_recording", event_type: "meeting_ended", event_sub_type: null },
  });
  const job = writes.find((w) => w.sql.includes("insert into jobs.queue"))!;
  assert.equal(job.params[0], QUEUES.captureBotEvent);
});

test("a transcribed utterance goes straight into the live transcript the assistant reads", async () => {
  const stored: unknown[][] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("select * from app.sessions")) {
      return [{ id: SESSION, workspace_id: "01H00000000000000000000004", status: "capturing", live_transcript_enabled: true,
        external_bot_id: ID, started_at: new Date(1790000000000), created_at: new Date(1790000000000) }];
    }
    if (sql.includes("insert into app.live_transcript_segments")) { stored.push([...params]); return []; }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    const res = await post({
      idempotency_key: "t1", bot_id: BOT, trigger: "transcript.update",
      data: { speaker_name: "Maya", speaker_uuid: "u1", timestamp_ms: 1790000005000, duration_ms: 2000, transcription: { transcript: "מה המחיר?", words: [] } },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, stored: true });
  });
  assert.equal(stored.length, 1);
  const [session, , botId, , start, end, speaker, text] = stored[0];
  assert.deepEqual([session, botId, start, end, speaker, text], [SESSION, BOT, 5000, 7000, "Maya", "מה המחיר?"]);
});

test("live phrases: wall-clock or relative timestamps, and nothing for an empty utterance", () => {
  const phrase = (value: ReturnType<typeof parseAttendeeLive>) => {
    if (typeof value === "string") throw new Error(`expected a phrase, got ${value}`);
    return value;
  };
  const wall = phrase(parseAttendeeLive({ speaker_name: "A", timestamp_ms: 1790000005000, duration_ms: 1200, transcription: { transcript: "hi" } }, BOT));
  assert.deepEqual([wall.startMs, wall.atMs, wall.durationMs], [null, 1790000005000, 1200]);
  const relative = phrase(parseAttendeeLive({ speaker_name: "A", timestamp_ms: 4000, duration_ms: 500, transcription: "hi" }, BOT));
  assert.deepEqual([relative.startMs, relative.endMs], [4000, 4500]);
  assert.equal(parseAttendeeLive({ timestamp_ms: 1, transcription: { transcript: "  " } }, BOT), "ignored");
  assert.equal(parseAttendeeLive({ transcription: "x" }, BOT), "invalid");
});
