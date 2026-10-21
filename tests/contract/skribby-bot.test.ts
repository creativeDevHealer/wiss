/**
 * Contract: Skribby (platform.skribby.io) as adapters/skribby.ts and
 * api/skribby-webhook.ts call it. Request shapes follow Skribby's REST
 * reference (POST /bot, GET /bot/{id}, POST /bot/{id}/stop), its TypeScript
 * SDK's types (service "gmeet" | "teams" | "zoom"), its realtime guide (the
 * "connected" snapshot, the chat-message action) and its webhook guide
 * (X-Skribby-Signature over "{timestamp}.{body}", status_update).
 */
import "./env/skribby-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { bot, BotError } from "../../src/lib/server/adapters/bot";
import { attributeSpeakers, mapSkribbyBot, parseSkribbySegments, skribbyLanguage, skribbySockets, teamsGuestName, verifySkribbySignature } from "../../src/lib/server/adapters/skribby";
import { POST_skribbyWebhook } from "../../src/lib/server/api/skribby-webhook";
import { encryptSecret } from "../../src/lib/server/crypto";
import { env } from "../../src/lib/server/env";
import { QUEUES } from "../../src/lib/server/jobs";
import { captureHandlers, finalizeBotCapture } from "../../src/lib/server/workers/capture";
import type { SessionRow } from "../../src/lib/server/sessions";
import { ownerZoomToken } from "../../src/lib/server/zoom-tokens";
import { jsonBody, rejection, withFetch, type Route } from "./harness";

const API = "https://platform.skribby.io/api/v1";
const BOT = "550e8400-e29b-41d4-a716-446655440000";
const ID = `skribby:${BOT}:meet:abc-defg-hij`;
const SESSION = "01H00000000000000000000003";
const OWNER = "01H00000000000000000000005";
const WORKSPACE = "01H00000000000000000000004";
const SECRET = "test-skribby-webhook-secret";
const READ_ONLY = "wss://ws.skribby.io/bots/abc/read-only?token=ro";
const FULL = "wss://ws.skribby.io/bots/abc?token=full";
const INPUT = {
  joinUrl: "https://meet.google.com/abc-defg-hij",
  displayName: "Wiss Notetaker (recording)",
  sessionId: SESSION,
  language: "he",
  joinMessage: "פתיחת העוזר בזמן אמת: https://wiss.example.com/live/x/float",
  recordVideo: true,
};
const exact = (path: string) => new RegExp(`^${(API + path).replace(/[.?]/g, "\\$&")}$`);
const created = (extra: Record<string, unknown> = {}): Route => ({
  method: "POST", url: exact("/bot"),
  response: { status: 201, json: { id: BOT, status: "booting", service: "gmeet", custom_metadata: {}, transcript: [], participants: [], events: [], ...extra } },
});
const detail = (value: Record<string, unknown>): Route => ({
  // Asked with or without each participant's speaking timeline.
  method: "GET", url: new RegExp(`${exact(`/bot/${BOT}`).source.slice(0, -1)}(\\?with-speaker-events=true)?$`),
  response: { json: { id: BOT, custom_metadata: {}, transcript: [], participants: [], events: [], ...value } },
});
const createBody = (mock: { calls: { method: string; url: string }[] }) =>
  jsonBody(mock.calls.find((c) => c.method === "POST" && c.url === `${API}/bot`) as never);

// ---------------------------------------------------------------------------
// The live connection, faked
// ---------------------------------------------------------------------------

class FakeSocket {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { data?: unknown }) => void) { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, data?: unknown) { for (const listener of this.listeners[type] ?? []) listener({ data }); }
  /** Called for each message the adapter sends: a script can answer it, as the meeting chat would. */
  onSend?: (data: string) => void;
  send(data: string) { this.sent.push(data); this.onSend?.(data); }
  close() { this.closed = true; }
}

/** Every connection opened while `run` runs gets `script`; the snapshot cache starts empty. */
async function withSockets(script: (socket: FakeSocket) => void, run: (opened: FakeSocket[]) => Promise<void>) {
  const opened: FakeSocket[] = [];
  const before = skribbySockets.open;
  const wait = skribbySockets.actionWaitMs;
  (globalThis as { __wissSkribbySnapshots?: Map<string, unknown> }).__wissSkribbySnapshots?.clear();
  // A chat message nobody echoes waits this long, not the deployed 30 s.
  skribbySockets.actionWaitMs = 200;
  skribbySockets.open = (url: string) => {
    const socket = new FakeSocket(url);
    opened.push(socket);
    queueMicrotask(() => script(socket));
    return socket;
  };
  try { await run(opened); } finally {
    skribbySockets.open = before;
    skribbySockets.actionWaitMs = wait;
    (globalThis as { __wissSkribbySnapshots?: Map<string, unknown> }).__wissSkribbySnapshots?.clear();
  }
}

const SNAPSHOT = {
  type: "connected",
  data: {
    transcripts: [
      { transcript: "שלום לכולם", start: 1.25, end: 3.5, speaker: 0, speaker_name: "Maya Levi" },
      { transcript: "מה המחיר?", start: 4, end: 5.75, speaker: 1, speaker_name: "Speaker 2" },
    ],
    participants: [
      { participantId: "p0", participantName: "Wiss Notetaker (recording)", timestamp: 1, state: { active: true, microphone: "muted", camera: "on", screenshare: "not-sharing" } },
      { participantId: "p1", participantName: "Maya Levi", timestamp: 1, state: { active: true, microphone: "unmuted", camera: "off", screenshare: "not-sharing" } },
      { participantId: "p2", participantName: "Dan Cohen", timestamp: 1, state: { active: false, microphone: "muted", camera: "off", screenshare: "not-sharing" } },
      { participantId: "p3", participantName: "Ron's Fathom Notetaker", timestamp: 1, state: { active: true, microphone: "muted", camera: "off", screenshare: "not-sharing" } },
    ],
    chat_messages: [],
    status: "recording",
  },
};
const replay = (socket: FakeSocket) => {
  // Anything before the snapshot is not the snapshot.
  socket.emit("message", JSON.stringify({ type: "ping" }));
  socket.emit("message", JSON.stringify(SNAPSHOT));
};
const recording = { status: "recording", websocket_url: FULL, websocket_read_only_url: READ_ONLY, lang: "he",
  events: [{ event: "status_update", data: { old_status: "joining", new_status: "recording" }, created_at: "2026-10-02T09:00:40Z" }] };

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

test("dispatch creates a guest bot with the join message, live Hebrew, video and Wiss's leave rules", async () => {
  await withFetch([created()], async (mock) => {
    assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: false });
    const call = mock.calls.find((c) => c.method === "POST")!;
    assert.equal(call.url, `${API}/bot`);
    assert.equal(call.headers.authorization, "Bearer test-skribby-key");
    const body = jsonBody(call);
    assert.equal(body.transcription_model, "soniox/stt-rt-v5", "a realtime model: the live transcript comes from it");
    assert.equal(body.service, "gmeet");
    assert.equal(body.meeting_url, INPUT.joinUrl);
    assert.equal(body.bot_name, INPUT.displayName);
    assert.equal(body.bot_avatar_url, "https://wiss.example.com/brand/wiss-meeting-cover-avatar.jpg", "the cover as a JPEG: Skribby takes 1.5 MB at most");
    assert.equal(body.lang, "he");
    assert.equal(body.video, true);
    assert.equal(body.webhook_url, `https://wiss.example.com/api/v1/webhooks/skribby?session_id=${SESSION}`);
    assert.deepEqual(body.custom_metadata, { wiss_session_id: SESSION, wiss_join_message: "1" });
    assert.equal(body.initial_chat_message, INPUT.joinMessage);
    assert.deepEqual(body.stop_options, {
      time_limit: 121,
      waiting_room_timeout: 15,
      empty_meeting_timeout: 15,
      last_person_detection: 2,
      silence_detection: 0,
    });
    assert.equal(body.authentication, undefined, "no stored Meet account: a guest");
  });
});

test("Zoom carries the owner's ZAK for meetings that refuse guests; Teams its stored account", async () => {
  const zoom = { ...INPUT, joinUrl: "https://us02web.zoom.us/j/81234567890?pwd=abc", ownerZoomToken: async () => "zak-123" };
  await withFetch([created({ service: "zoom" })], async (mock) => {
    const result = await bot().dispatch(zoom);
    assert.equal(result.externalBotId, `skribby:${BOT}:zoom:81234567890`);
    const body = createBody(mock);
    assert.equal(body.service, "zoom");
    assert.equal(body.meeting_url, "https://us02web.zoom.us/j/81234567890?pwd=abc", "the passcode travels with the link");
    assert.deepEqual(body.authentication, { zoom_zak_token: "zak-123" });
    // Skribby's own join message never reached Zoom's chat (2026-10-02): Wiss posts it after admission.
    assert.equal(body.initial_chat_message, undefined);
    assert.deepEqual(body.custom_metadata, { wiss_session_id: SESSION, wiss_join_message: "0" });
  });
  // No Zoom connection, or Zoom refusing: a guest, as before.
  await withFetch([created({ service: "zoom" })], async (mock) => {
    await bot().dispatch({ ...zoom, ownerZoomToken: async () => null });
    assert.equal(createBody(mock).authentication, undefined);
  });
  await withFetch([created({ service: "zoom" })], async (mock) => {
    await bot().dispatch({ ...zoom, ownerZoomToken: async () => { throw new Error("zoom down"); } });
    assert.equal(createBody(mock).authentication, undefined);
  });
  await withFetch([created({ service: "teams" })], async (mock) => {
    await bot().dispatch({
      ...INPUT,
      joinUrl: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123%40thread.v2/0?context=%7B%22Tid%22%3A%22123%22%7D",
      ownerZoomToken: async () => assert.fail("a Teams bot never asks for a Zoom token"),
    });
    const body = createBody(mock);
    assert.equal(body.service, "teams");
    assert.deepEqual(body.authentication, { account_id: "teams-account-1" });
    // Brackets kept a Teams guest out of the lobby (2026-10-02): the same words, after a dash.
    assert.equal(body.bot_name, "Wiss Notetaker - recording");
  });
  // Zoom and Meet keep the name as configured.
  await withFetch([created({ service: "zoom" })], async (mock) => {
    await bot().dispatch({ ...zoom, ownerZoomToken: async () => null });
    assert.equal(createBody(mock).bot_name, "Wiss Notetaker (recording)");
  });
  assert.equal(teamsGuestName("Wiss Notetaker (recording)"), "Wiss Notetaker - recording");
  assert.equal(teamsGuestName("Wiss (recording)"), "Wiss - recording");
  assert.equal(teamsGuestName("Wiss Notetaker - recording"), "Wiss Notetaker - recording");
  assert.equal(teamsGuestName("Wiss [notes] (rec)"), "Wiss - notes - rec");
  assert.equal(teamsGuestName("()"), "Wiss");
  assert.equal(teamsGuestName("העוזר של Adir Cohen"), "העוזר של Adir Cohen");
  assert.equal(teamsGuestName("העוזר של אדיר כהן"), "העוזר של אדיר כהן");
});

test("an audio-only plan records audio; no language lets Soniox detect it; a retry is marked", async () => {
  await withFetch([created()], async (mock) => {
    await bot().dispatch({ ...INPUT, language: null, recordVideo: false, joinMessage: null, attempt: 2 });
    const body = createBody(mock);
    assert.equal(body.video, false);
    assert.equal(body.lang, undefined);
    assert.equal(body.initial_chat_message, undefined);
    assert.deepEqual(body.custom_metadata, { wiss_session_id: SESSION, wiss_join_message: "0", wiss_attempt: "2" });
  });
  await withFetch([created()], async (mock) => {
    await bot().dispatch({ ...INPUT, language: "en" });
    assert.equal(createBody(mock).lang, "en");
  });
  // SKRIBBY_VIDEO=false: audio only even for a plan with video (Skribby's Free plan refuses the add-on).
  const settings = env as { skribbyVideo: boolean };
  settings.skribbyVideo = false;
  try {
    await withFetch([created()], async (mock) => {
      await bot().dispatch({ ...INPUT, recordVideo: true });
      assert.equal(createBody(mock).video, false);
    });
  } finally {
    settings.skribbyVideo = true;
  }
  // Every other realtime model needs a language: Wiss's default.
  assert.equal(skribbyLanguage(null, "deepgram/nova-3-multilingual-realtime"), "he");
  assert.equal(skribbyLanguage("en", "deepgram/nova-3-multilingual-realtime"), "en");
  assert.equal(skribbyLanguage(null, "soniox/stt-rt-v5"), null);
});

test("a refused create names only request fields, never the provider's words", async () => {
  await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 422, json: {
    message: "The given data was invalid. test-skribby-key private meeting content",
    errors: { transcription_model: ["The selected model test-skribby-key is invalid."], "stop_options.time_limit": ["Too long"] },
  } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT));
    assert.ok(err instanceof BotError);
    assert.match(err.message, /skribby dispatch 422 \(validation_failed; fields=transcription_model,stop_options\)/);
    assert.equal(err.message.includes("test-skribby-key"), false);
    assert.equal(err.message.includes("private meeting content"), false);
    assert.equal(err.retryable, false);
  });
  await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 401, json: { message: "Unauthenticated." } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT)) as BotError;
    assert.equal(err.retryable, false);
    assert.match(err.message, /refused the credentials/);
  });
  // At the plan's concurrent-bot limit nothing was created: the job tries again.
  await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 403, json: { message: "You have reached the limit of concurrent meeting bots for your plan." } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT)) as BotError;
    assert.equal(err.retryable, true);
    assert.match(err.message, /concurrency_limit/);
  });
  // The Free plan refuses a realtime model, and refuses everything past its monthly hours.
  for (const [message, reason] of [
    ["The selected transcription model is not available on your plan.", "plan_refused_model"],
    ["Video recording is not available on your plan.", "plan_refused_video"],
    ["Upgrade your plan to use this feature.", "plan_refused"],
    ["You have exceeded your monthly bot hours limit.", "monthly_hours_exceeded"],
    ["Forbidden.", "forbidden"],
  ]) {
    await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 403, json: { message } } }], async () => {
      const err = await rejection(bot().dispatch(INPUT)) as BotError;
      assert.equal(err.retryable, false);
      assert.equal(err.message, `skribby dispatch 403 (${reason})`);
    });
  }
  // The operator log keeps Skribby's own wording of a 403, never the key.
  const lines: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 403, json: { message: "Key test-skribby-key: video is not available on the Free plan." } } }], async () => {
      await rejection(bot().dispatch(INPUT));
    });
  } finally {
    console.error = error;
  }
  const logged = lines.find((l) => l.includes("skribby refused the request"));
  assert.ok(logged, "the refusal is logged");
  assert.match(logged!, /video is not available on the Free plan/);
  assert.equal(logged!.includes("test-skribby-key"), false);
  await withFetch([{ method: "POST", url: exact("/bot"), response: { status: 503, text: "upstream down" } }], async () => {
    assert.equal((await rejection(bot().dispatch(INPUT)) as BotError).retryable, true);
  });
});

test("a create refused for the bot's picture is sent again without it, so the bot still joins", async () => {
  for (const refusal of [
    { status: 422, json: { message: "Invalid.", errors: { bot_avatar_url: ["The image could not be fetched."] } } },
    // As production answered an oversized cover (2026-10-01).
    { status: 403, json: { message: "The avatar file exceeds the maximum allowed size of 1.5 MB." } },
  ]) {
    await withFetch([{ method: "POST", url: exact("/bot"), response: [
      refusal,
      created().response as { status: number; json: unknown },
    ] }], async (mock) => {
      assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: false });
      const posts = mock.calls.filter((c) => c.method === "POST").map((c) => jsonBody(c));
      assert.equal(posts.length, 2, `retried after ${refusal.status}`);
      assert.ok(posts[0].bot_avatar_url);
      assert.equal(posts[1].bot_avatar_url, undefined);
      assert.equal(posts[1].initial_chat_message, posts[0].initial_chat_message);
    });
  }
});

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

test("bot statuses map onto capture: in the meeting, wrapping up, gone, and why it never got in", () => {
  const events = recording.events;
  for (const status of ["scheduled", "booting", "joining", "waiting_to_record"]) {
    assert.deepEqual(mapSkribbyBot({ id: BOT, status }), { state: "joining" }, status);
  }
  assert.deepEqual(mapSkribbyBot({ id: BOT, status: "recording", events, custom_metadata: { wiss_join_message: "1" } }),
    { state: "capturing", startedAt: "2026-10-02T09:00:40.000Z", ending: false, joinMessageConfigured: true });
  assert.equal((mapSkribbyBot({ id: BOT, status: "breakout_waiting_room", events }) as { ending?: boolean }).ending, false);
  // Out of the meeting but not done: the final transcript and the file come at "finished".
  for (const status of ["leaving", "processing", "transcribing"]) {
    assert.deepEqual(mapSkribbyBot({ id: BOT, status, events }), { state: "capturing", startedAt: "2026-10-02T09:00:40.000Z", ending: true }, status);
  }
  assert.deepEqual(mapSkribbyBot({ id: BOT, status: "finished", stop_reason: "meeting_ended", finished_at: "2026-10-02T10:00:00Z" }),
    { state: "done", endedAt: "2026-10-02T10:00:00.000Z", provenance: { status: "finished", stop_reason: "meeting_ended" } });
  const code = (value: Parameters<typeof mapSkribbyBot>[0]) => (mapSkribbyBot(value) as { code?: string }).code;
  assert.equal(code({ id: BOT, status: "not_admitted", stop_reason: "waiting_room_timeout" }), "not_admitted");
  assert.equal(code({ id: BOT, status: "not_admitted", stop_reason: "request_denied" }), "not_admitted");
  assert.equal(code({ id: BOT, status: "not_admitted", stop_reason: "host_in_another_meeting" }), "host_absent");
  assert.equal(code({ id: BOT, status: "not_admitted", stop_reason: "invalid_meeting_url" }), "invalid_join_url");
  assert.equal(code({ id: BOT, status: "auth_required" }), "meeting_locked");
  assert.equal(code({ id: BOT, status: "invalid_credentials" }), "meeting_locked");
  assert.equal(code({ id: BOT, status: "failed" }), "internal_error");
  // Blocked: retried by Skribby until it finishes, then a failure.
  assert.deepEqual(mapSkribbyBot({ id: BOT, status: "bot_detected" }), { state: "joining" });
  assert.equal(code({ id: BOT, status: "bot_detected", finished_at: "2026-10-02T09:05:00Z" }), "join_timeout");
});

// ---------------------------------------------------------------------------
// Transcript, participants and presence
// ---------------------------------------------------------------------------

test("the finished transcript is in milliseconds, with names, and unmatched voices as anonymous labels", async () => {
  await withFetch([detail({
    status: "finished", detected_lang: "he", finished_at: "2026-10-02T10:00:00Z", events: recording.events,
    transcript: [
      { start: 4, end: 5.75, speaker: 1, speaker_name: "Speaker 2", confidence: 0.81, transcript: " מה המחיר? " },
      { start: 1.25, end: 3.5, speaker: 0, speaker_name: "Maya Levi", confidence: 0.93, transcript: "שלום לכולם" },
      { start: 6, end: 6, speaker: 0, speaker_name: "Maya Levi", transcript: "   " },
    ],
  })], async () => {
    assert.deepEqual(await bot().transcript(ID), {
      startedAt: "2026-10-02T09:00:40.000Z",
      endedAt: "2026-10-02T10:00:00.000Z",
      segments: [
        { start_ms: 1250, end_ms: 3500, text: "שלום לכולם", speaker: "Maya Levi", confidence: 0.93, language: "he" },
        { start_ms: 4000, end_ms: 5750, text: "מה המחיר?", speaker: "S2", confidence: 0.81, language: "he" },
      ],
    });
  });
  assert.deepEqual(parseSkribbySegments("not a list", null), []);
  // Soniox sends a question mark as a line of its own: it joins the line before; one with nothing before is dropped.
  assert.deepEqual(parseSkribbySegments([
    { start: 0.5, end: 0.6, speaker: 1, speaker_name: "Speaker 1", transcript: "?" },
    { start: 104.604, end: 104.844, speaker: 1, speaker_name: "Speaker 1", transcript: "Can you hear me" },
    { start: 106.824, end: 106.884, speaker: 1, speaker_name: "Speaker 1", transcript: "?" },
    { start: 108.024, end: 108.504, speaker: 1, speaker_name: "Speaker 1", transcript: "Hello" },
  ], "en").map((s) => [s.start_ms, s.end_ms, s.text]), [[104604, 106884, "Can you hear me?"], [108024, 108504, "Hello"]]);
});

test("mid-meeting, transcript, participants and presence read one live snapshot, then disconnect", async () => {
  await withSockets(replay, async (opened) => {
    await withFetch([detail(recording)], async () => {
      const transcript = await bot().transcript(ID);
      assert.deepEqual(transcript.segments.map((s) => [s.start_ms, s.end_ms, s.speaker, s.text]), [
        [1250, 3500, "Maya Levi", "שלום לכולם"],
        [4000, 5750, "S2", "מה המחיר?"],
      ]);
      assert.equal(transcript.endedAt, null);
      assert.deepEqual((await bot().participants(ID)).map((p) => p.name),
        ["Wiss Notetaker (recording)", "Maya Levi", "Dan Cohen", "Ron's Fathom Notetaker"]);
      // Notetakers (this one and Fathom) are not people; Dan has left.
      const presence = await bot().presence!(ID);
      assert.deepEqual([presence?.humans, presence?.present], [2, 1]);
      assert.equal(JSON.stringify(presence).includes("Maya"), false, "presence carries counts, never names");
    });
    assert.equal(opened.length, 1, "one connection serves a scan's readers");
    assert.equal(opened[0].url, READ_ONLY, "reading uses the read-only URL");
    assert.equal(opened[0].closed, true);
    assert.deepEqual(opened[0].sent, []);
  });
});

test("an unreadable snapshot is not an empty room; a finished bot is read from its own record", async () => {
  await withSockets((socket) => socket.emit("error"), async () => {
    await withFetch([detail(recording)], async () => {
      assert.ok(await rejection(bot().participants(ID)) instanceof BotError);
    });
  });
  // No realtime features (Skribby's Free plan): mid-meeting there is no snapshot
  // at all, and an empty list must not end the meeting as "nobody came".
  await withFetch([detail({ ...recording, websocket_url: null, websocket_read_only_url: null })], async () => {
    assert.ok(await rejection(bot().participants(ID)) instanceof BotError);
    assert.equal(await bot().presence!(ID), null);
  });
  await withSockets(() => assert.fail("a finished bot has no live connection to read"), async (opened) => {
    await withFetch([detail({ status: "finished", participants: [{ name: "Maya Levi" }, { name: "Maya Levi" }, { name: " " }] })], async () => {
      assert.deepEqual(await bot().participants(ID), [{ name: "Maya Levi", email: null, source: null, response: null }]);
      assert.equal(await bot().presence!(ID), null);
    });
    assert.equal(opened.length, 0);
  });
});

test("lines Skribby left anonymous take the name of whoever the platform showed speaking", () => {
  const origin = Date.parse("2026-10-02T09:00:40Z");
  const line = (start: number, end: number, speaker: string | null, text = "x") =>
    ({ start_ms: start, end_ms: end, text, speaker, confidence: null, language: "he" });
  const speaking = (name: string, spans: [number, number][]) => ({
    name,
    events: spans.flatMap(([from, to]) => [
      { type: "started-speaking", timestamp: origin + from },
      { type: "stopped-speaking", timestamp: origin + to },
    ]),
  });
  const people = [
    speaking("Maya Levi", [[0, 4000]]),
    speaking("Dan Cohen", [[4200, 9000]]),
    { name: "Ron's Fathom Notetaker", events: [{ type: "started-speaking", timestamp: origin }] },
  ];
  const named = attributeSpeakers([
    line(500, 3500, "S1"),
    line(4500, 8000, "S2"),
    // No speaking indicator here: a reused S2 label cannot identify this turn.
    line(20_000, 22_000, "S2"),
    line(30_000, 31_000, null),
    // Skribby's own match stands.
    line(500, 3500, "Maya Levi"),
  ], people, origin);
  assert.deepEqual(named.map((s) => s.speaker), ["Maya Levi", "Dan Cohen", "S2", null, "Maya Levi"]);

  // One person in the meeting (another notetaker aside): every line is theirs, as in a solo test call.
  assert.deepEqual(
    attributeSpeakers([line(0, 1000, "S1"), line(2000, 3000, null)], [{ participantName: "Richard Stimson" }, { participantName: "Wiss Notetaker (recording)" }], null)
      .map((s) => s.speaker),
    ["Richard Stimson", "Richard Stimson"],
  );
  // No evidence at all: the anonymous label stays, never a guessed name.
  assert.deepEqual(attributeSpeakers([line(0, 1000, "S1")], [{ name: "Maya Levi" }, { name: "Dan Cohen" }], origin).map((s) => s.speaker), ["S1"]);
});

test("the transcript asks for the speaking timeline and names its lines from it", async () => {
  await withFetch([detail({
    status: "finished", finished_at: "2026-10-02T10:00:00Z", events: recording.events,
    transcript: [{ start: 1, end: 3, speaker: 0, speaker_name: "Speaker 1", transcript: "שלום" }],
    participants: [{ name: "Maya Levi", events: [
      { type: "started-speaking", timestamp: Date.parse("2026-10-02T09:00:41Z") },
      { type: "stopped-speaking", timestamp: Date.parse("2026-10-02T09:00:43Z") },
    ] }, { name: "Dan Cohen", events: [] }],
  })], async (mock) => {
    const transcript = await bot().transcript(ID);
    assert.equal(transcript.segments[0].speaker, "Maya Levi");
    assert.ok(mock.calls[0].url.endsWith("?with-speaker-events=true"));
  });
});

// ---------------------------------------------------------------------------
// Recording, leaving, chat
// ---------------------------------------------------------------------------

test("the recording is fetched once the bot has finished; an audio-only bot's WebM is audio", async () => {
  await withFetch([detail({ status: "processing" })], async () => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "pending", detail: "provider processing" });
  });
  const webm = Buffer.from("fake-webm-bytes");
  const file = "https://cdn.skribby.io/recordings/abc.webm";
  for (const [video, mime] of [[true, "video/webm"], [false, "audio/webm"]] as const) {
    await withFetch([
      detail({ status: "finished", video, recording_url: `${file}?sig=1` }),
      { method: "GET", url: file, response: { body: webm, headers: { "content-type": "video/webm", "content-length": String(webm.length) } } },
    ], async (mock) => {
      const result = await bot().fetchRecording(ID);
      if (result.state !== "ready" || !("stream" in result)) return assert.fail("expected a streamed recording");
      assert.equal(result.mime, mime);
      assert.equal(result.bytes, webm.length);
      assert.deepEqual(Buffer.from(await new Response(result.stream).arrayBuffer()), webm);
      assert.equal(result.recordingId, BOT);
      const download = mock.calls.find((c) => c.url.startsWith(file))!;
      assert.equal(download.headers.authorization, undefined, "the API key never goes to storage");
    });
  }
  // Just finished: Skribby's file is not whole yet (production, 2026-10-01: empty, then cut short).
  await withFetch([detail({ status: "finished", finished_at: new Date(Date.now() - 5_000).toISOString(), recording_url: `${file}?sig=1` })], async (mock) => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "pending", detail: "provider finalising the recording" });
    assert.equal(mock.calls.some((c) => c.url.startsWith(file)), false, "nothing is downloaded yet");
  });
  // Once the grace window is over, it is taken as it is.
  await withFetch([
    detail({ status: "finished", finished_at: new Date(Date.now() - 5_000).toISOString(), video: false, recording_url: `${file}?sig=1` }),
    { method: "GET", url: file, response: { body: webm, headers: { "content-type": "audio/webm", "content-length": String(webm.length) } } },
  ], async () => {
    assert.equal((await bot().fetchRecording(ID, { allowAudioFallback: true })).state, "ready");
  });
  // An empty file, declared or not, is "not ready yet", never stored.
  for (const headers of [{ "content-type": "video/webm", "content-length": "0" }, { "content-type": "video/webm" }] as Record<string, string>[]) {
    await withFetch([
      detail({ status: "finished", finished_at: "2026-10-01T20:59:09Z", recording_url: `${file}?sig=1` }),
      { method: "GET", url: file, response: { body: new Uint8Array(0), headers } },
    ], async () => {
      assert.deepEqual(await bot().fetchRecording(ID), { state: "pending", detail: "provider recording still empty" });
    });
  }
  // A file with no declared length still arrives whole.
  await withFetch([
    detail({ status: "finished", finished_at: "2026-10-01T20:59:09Z", video: true, recording_url: `${file}?sig=1` }),
    { method: "GET", url: file, response: { chunks: [webm.subarray(0, 4), webm.subarray(4)], headers: { "content-type": "video/webm" } } },
  ], async () => {
    const result = await bot().fetchRecording(ID);
    if (result.state !== "ready" || !("stream" in result)) return assert.fail("expected a streamed recording");
    assert.deepEqual(Buffer.from(await new Response(result.stream).arrayBuffer()), webm);
  });
  await withFetch([detail({ status: "not_admitted", recording_url: null })], async () => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "none" });
  });
  // An errored bot's file is waited for, then taken once the grace window is over.
  await withFetch([detail({ status: "failed", recording_url: `${file}?sig=1` })], async () => {
    assert.deepEqual(await bot().fetchRecording(ID), { state: "pending", detail: "provider failed" });
  });
});

test("leaving stops the bot; one already gone is not an error", async () => {
  await withFetch([{ method: "POST", url: exact(`/bot/${BOT}/stop`), response: { json: { message: "Bot stopped" } } }], async (mock) => {
    await bot().leave(ID);
    assert.equal(mock.calls[0].headers.authorization, "Bearer test-skribby-key");
  });
  await withFetch([
    { method: "POST", url: exact(`/bot/${BOT}/stop`), response: { status: 403, json: { message: "Bot cannot be stopped" } } },
    detail({ status: "transcribing" }),
  ], async () => {
    await bot().leave(ID);
  });
  await withFetch([
    { method: "POST", url: exact(`/bot/${BOT}/stop`), response: { status: 403, json: { message: "Bot cannot be stopped" } } },
    detail({ status: "recording" }),
  ], async () => {
    assert.ok(await rejection(bot().leave(ID)) instanceof BotError);
  });
});

test("a chat message is sent as an action on the full-access live connection", async () => {
  await withSockets(replay, async (opened) => {
    await withFetch([detail(recording)], async () => {
      assert.deepEqual(await bot().announce(ID, "Wiss מקליט את הפגישה"), { sent: true });
    });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, FULL);
    assert.deepEqual(opened[0].sent.map((s) => JSON.parse(s)), [{ action: "chat-message", data: { content: "Wiss מקליט את הפגישה" } }]);
    assert.equal(opened[0].closed, true);
  });
  await withFetch([detail({ status: "recording", websocket_url: null })], async () => {
    assert.deepEqual(await bot().announce(ID, "hi"), { sent: false, reason: "failed", failureCode: "provider_rejected", retryable: false });
  });
  // On Zoom it goes to everyone, on one line (a message with line breaks sat in
  // Zoom's chat box unsent), and the connection stays until the chat shows it.
  const echoes = (socket: FakeSocket) => {
    socket.onSend = (data) => {
      const content = String(JSON.parse(data).data.content);
      setTimeout(() => socket.emit("message", JSON.stringify({ type: "chat-message", data: { username: "Wiss Notetaker (recording)", content } })), 20);
    };
    replay(socket);
  };
  await withSockets(echoes, async (opened) => {
    await withFetch([detail(recording)], async () => {
      const started = Date.now();
      const notice = "Wiss is recording.\n\nOpen the live assistant: https://wiss.example.com/live/x/float\nOnly the person who added it can access it.";
      assert.deepEqual(await bot().announce(`skribby:${BOT}:zoom:81234567890`, notice), { sent: true });
      assert.ok(Date.now() - started < 150, "the echo, not the wait, ends it");
    });
    assert.deepEqual(opened[0].sent.map((s) => JSON.parse(s)), [{ action: "chat-message", data: {
      content: "Wiss is recording. Open the live assistant: https://wiss.example.com/live/x/float Only the person who added it can access it.",
      to: "Meeting Group Chat",
    } }]);
    assert.equal(opened[0].closed, true);
  });
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

const now = () => String(Math.floor(Date.now() / 1000));
const sign = (raw: string, timestamp: string) => `sha256=${createHmac("sha256", SECRET).update(`${timestamp}.${raw}`).digest("hex")}`;

test("signatures cover the timestamp and the raw body, and a stale delivery is refused", () => {
  const raw = JSON.stringify({ bot_id: BOT, type: "status_update", data: { new_status: "finished" } });
  const stamp = now();
  assert.equal(verifySkribbySignature(raw, sign(raw, stamp), stamp, SECRET), true);
  assert.equal(verifySkribbySignature(`${raw} `, sign(raw, stamp), stamp, SECRET), false);
  assert.equal(verifySkribbySignature(raw, sign(raw, stamp), String(Number(stamp) + 1), SECRET), false);
  assert.equal(verifySkribbySignature(raw, sign(raw, stamp), stamp, "another-secret"), false);
  assert.equal(verifySkribbySignature(raw, null, stamp, SECRET), false);
  const old = String(Number(stamp) - 600);
  assert.equal(verifySkribbySignature(raw, sign(raw, old), old, SECRET), false);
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

test("a completed meeting with an empty video transfer keeps its final transcript after grace, exactly once", async () => {
  for (const [graceOver, hasTranscript] of [[true, true], [false, true], [true, false]]) {
    const session = {
      id: SESSION, workspace_id: WORKSPACE, owner_user_id: OWNER, status: "capturing",
      external_bot_id: ID, live_transcript_enabled: false,
      provider_completed_at: new Date(Date.now() - (graceOver ? env.botRecordingGraceSeconds + 60 : 30) * 1000),
    } as SessionRow;
    let queued = 0;
    let provenance = "";
    await withDatabase((sql, params) => {
      if (sql.startsWith("update app.sessions set status")) {
        provenance = JSON.stringify(params);
        return [{ ...session, status: "captured" }];
      }
      if (sql.startsWith("insert into jobs.queue")) { queued++; return [{}]; }
      return [];
    }, async () => {
      await withFetch([
        detail({ status: "finished", video: true, recording_url: "https://media.example.test/long.webm",
          transcript: hasTranscript ? [{ transcript: "Dana will send the proposal.", start: 1, end: 3, speaker_name: "Dana" }] : [],
        }),
        // A declared large file whose transfer supplies no bytes. The upload
        // must not be mistaken for a saved video or block the notes forever.
        { method: "GET", url: "https://media.example.test/long.webm", response: { chunks: [], headers: { "content-length": "359544068", "content-type": "video/webm" } } },
        { method: "POST", url: "https://storage.example.test/storage/v1/upload/resumable", response: { status: 201, headers: { location: "https://storage.example.test/upload/empty" } } },
        { method: "DELETE", url: "https://storage.example.test/storage/v1/object/media-raw", response: { json: [] } },
        { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/provider-transcript.json`, response: { json: {} } },
      ], async () => {
        if (graceOver && hasTranscript) {
          assert.equal(await finalizeBotCapture(session), "captured:provider_transcript");
          await finalizeBotCapture({ ...session, status: "captured" });
          assert.equal(queued, 1);
          assert.match(provenance, /recording_transfer_empty/);
          assert.ok(!provenance.includes("capture.webm"), "no nonexistent video is adopted");
        } else {
          await assert.rejects(finalizeBotCapture(session), /zero-length/);
          assert.equal(queued, 0, "retry before grace or without a durable transcript");
        }
      });
    });
  }
});

const deliver = (payload: unknown, options: { timestamp?: string; signature?: string; id?: string } = {}) => {
  const raw = JSON.stringify(payload);
  const timestamp = options.timestamp ?? now();
  return POST_skribbyWebhook(new Request(`https://wiss.example.com/api/v1/webhooks/skribby?session_id=${SESSION}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-skribby-signature": options.signature ?? sign(raw, timestamp),
      "x-skribby-timestamp": timestamp,
      "x-skribby-webhook-id": options.id ?? "9f1c2b9e-0000-4000-8000-000000000001",
    },
    body: raw,
  }));
};

test("an unsigned or mis-signed delivery is refused before anything is stored", async () => {
  await withDatabase(() => { throw new Error("nothing may be written"); }, async () => {
    const payload = { bot_id: BOT, type: "status_update", data: { new_status: "finished" } };
    assert.equal((await deliver(payload, { signature: "sha256=00" })).status, 401);
    assert.equal((await deliver(payload, { signature: "" })).status, 401);
    // Other event types are acknowledged without a write.
    const res = await deliver({ bot_id: BOT, type: "something_new", data: {} });
    assert.deepEqual(await res.json(), { received: true, ignored: "event_type" });
  });
});

test("a status change is recorded once and handed to the capture worker", async () => {
  const writes: { sql: string; params: readonly unknown[] }[] = [];
  await withDatabase((sql, params) => {
    writes.push({ sql, params });
    return sql.includes("insert into app.webhook_events") ? [{ id: "evt-1" }] : [];
  }, async () => {
    const res = await deliver({
      bot_id: BOT, type: "status_update", custom_metadata: { wiss_session_id: SESSION },
      data: { old_status: "transcribing", new_status: "finished", stop_reason: "meeting_ended" },
    });
    assert.equal(res.status, 200);
  });
  const event = writes.find((w) => w.sql.includes("insert into app.webhook_events"))!;
  assert.equal(event.params[0], "9f1c2b9e-0000-4000-8000-000000000001");
  assert.equal(event.params[1], "status_update:finished");
  assert.deepEqual(JSON.parse(String(event.params[3])), {
    event: "status_update", session_id: SESSION,
    data: { bot_id: BOT, new_status: "finished", old_status: "transcribing", stop_reason: "meeting_ended" },
  });
  const job = writes.find((w) => w.sql.includes("insert into jobs.queue"))!;
  assert.equal(job.params[0], QUEUES.captureBotEvent);
});

test("the capture worker finds the session by its Skribby bot and asks Skribby what is true now", async () => {
  const writes: { sql: string; params: readonly unknown[] }[] = [];
  await withDatabase((sql, params) => {
    writes.push({ sql, params });
    if (sql.includes("from app.webhook_events where id = $1")) {
      return [{ id: "evt-1", provider: "skribby", applied_at: null,
        payload: { event: "status_update", session_id: SESSION, data: { bot_id: BOT, new_status: "joining" } } }];
    }
    if (sql.includes("s.external_bot_id like $1")) {
      return [{ id: SESSION, workspace_id: WORKSPACE, owner_user_id: OWNER, status: "joining", source: "bot", external_bot_id: ID,
        status_changed_at: new Date(), created_at: new Date(), plan_cap: 7200, features: {} }];
    }
    return [];
  }, async () => {
    await withFetch([detail({ status: "joining" })], async (mock) => {
      const result = await captureHandlers[QUEUES.captureBotEvent].run({ webhook_event_id: "evt-1" } as never, {} as never);
      assert.deepEqual(result, { session_id: SESSION, outcome: "joining" });
      assert.equal(mock.calls.length, 1);
    });
  });
  const lookup = writes.find((w) => w.sql.includes("s.external_bot_id like $1"))!;
  assert.equal(lookup.params[0], `skribby:${BOT}:%`);
  assert.ok(writes.some((w) => w.sql.includes("set applied_at = now()")));
});

// ---------------------------------------------------------------------------
// The owner's Zoom token
// ---------------------------------------------------------------------------

test("the owner's ZAK comes from their own Zoom connection, and nothing comes without one", async () => {
  const sealed = encryptSecret("zoom-access-token");
  const owner = (connected: boolean) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("from app.integrations where user_id = $1")) {
      assert.equal(params[0], OWNER);
      return connected ? [{ id: "01H00000000000000000000006" }] : [];
    }
    if (sql.includes("from app.integrations where id = $1 for update")) {
      return [{ user_id: OWNER, workspace_id: WORKSPACE, kind: "zoom", access_token_enc: sealed, refresh_token_enc: null, token_expires_at: new Date(Date.now() + 3_600_000), status: "active" }];
    }
    return [];
  };
  await withDatabase(owner(true), async () => {
    await withFetch([{ method: "GET", url: "https://api.zoom.us/v2/users/me/token", response: { json: { token: "zak-for-owner" } } }], async (mock) => {
      assert.equal(await ownerZoomToken(OWNER, "zak", SESSION), "zak-for-owner");
      assert.equal(mock.calls[0].headers.authorization, "Bearer zoom-access-token");
      assert.equal(new URL(mock.calls[0].url).searchParams.get("type"), "zak");
    });
  });
  await withDatabase(owner(false), async () => {
    await withFetch([], async () => assert.equal(await ownerZoomToken(OWNER, "zak", SESSION), null));
  });
  await withDatabase(owner(true), async () => {
    await withFetch([{ method: "GET", url: "https://api.zoom.us/v2/users/me/token", response: { status: 403, json: { code: 124, message: "Invalid access token" } } }], async () => {
      assert.equal(await ownerZoomToken(OWNER, "zak", SESSION), null);
    });
  });
});

test('reserved quota sets a provider-side hard stop, across Zoom, Meet and Teams',async()=>{
  for(const joinUrl of ['https://meet.google.com/abc-defg-hij','https://zoom.us/j/12345678901?pwd=example','https://teams.live.com/meet/1234567890123?p=example']) {
    await withFetch([created()],async mock=>{
      await bot().dispatch({...INPUT,joinUrl,maxDurationSeconds:7200});
      assert.equal((createBody(mock).stop_options as {time_limit:number}).time_limit,120);
    });
  }
  await withFetch([created()],async mock=>{
    await bot().dispatch({...INPUT,maxDurationSeconds:659});
    assert.equal((createBody(mock).stop_options as {time_limit:number}).time_limit,10);
  });
});

test("current REST type events establish the original recording clock and final Soniox turns", async () => {
  await withFetch([detail({
    status: "finished", transcription_model: "soniox/stt-rt-v5",
    events: [
      { type: "status_update", data: { new_status: "recording" }, created_at: "2026-10-21T08:05:00Z" },
      { type: "status_update", data: { new_status: "recording" }, created_at: "2026-10-21T08:01:34Z" },
    ],
    transcript: [{ start: 145, end: 146, transcript: "שלום", speaker_name: "Speaker 2" }],
    participants: [{ name: "Maya Levi", events: [
      { type: "started-speaking", timestamp: Date.parse("2026-10-21T08:03:59Z") },
      { type: "stopped-speaking", timestamp: Date.parse("2026-10-21T08:04:00Z") },
    ] }, { name: "Dan Cohen", events: [] }],
  })], async () => {
    const t = await bot().transcript(ID);
    assert.equal(t.startedAt, "2026-10-21T08:01:34.000Z");
    assert.equal(t.timing, "recording");
    assert.equal(t.final, true);
    assert.equal(t.segments[0].speaker, "Maya Levi");
  });
  await withFetch([detail({ status: "finished", transcription_model: "legacy/model" })], async () => {
    assert.equal((await bot().transcript(ID)).timing, undefined);
  });
});

test("overlapping speaking indicators cannot invent an identity or propagate a reused voice label", () => {
  const line = (start: number, end: number) => ({start_ms:start,end_ms:end,text:"שלום",speaker:"S2",confidence:null,language:"he"});
  const p = (name:string, spans:number[][]) => ({name,events:spans.flatMap(([a,b])=>[
    {type:"started-speaking",timestamp:a},{type:"stopped-speaking",timestamp:b},
  ])});
  const result = attributeSpeakers([line(0,1000),line(2000,3000),line(4000,5000),line(6000,7000)], [
    p("Maya",[[0,1000],[2000,3000]]),p("Dan",[[2000,3000],[4000,5000]]),
  ],0);
  assert.deepEqual(result.map(s=>s.speaker),["Maya","S2","Dan","S2"]);
});
