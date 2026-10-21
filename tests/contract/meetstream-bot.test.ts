import "./env/meetstream-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bot, BotError, decodeBotId } from "../../src/lib/server/adapters/bot";
import { mapMeetstreamBot, meetstreamBotName, meetstreamPresence, parseMeetstreamTranscript } from "../../src/lib/server/adapters/meetstream";
import { meetstreamEvent } from "../../src/lib/server/adapters/meetstream-webhook";
import { meetstreamEventsToken, meetstreamLiveToken } from "../../src/lib/server/adapters/meetstream-live";
import { capabilities, env } from "../../src/lib/server/env";
import { hmacHex } from "../../src/lib/server/crypto";
import { ObjectTooLargeError } from "../../src/lib/server/storage";
import { jsonBody, rejection, withFetch, type RecordedResponse, type Route } from "./harness";

const BASE = "https://api.meetstream.ai/api/v1";
const UUID = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const ID = `meetstream:${UUID}:meet:abc-defg-hij`;
const INPUT = { joinUrl: "https://meet.google.com/abc-defg-hij", displayName: "Wiss Notetaker (recording)", sessionId: "session-one", language: "he" };
const CREATED: Route = { method: "POST", url: `${BASE}/bots/create_bot`, response: { status: 201, json: { bot_id: UUID, transcript_id: "transcript-1", status: "Active", meeting_url: INPUT.joinUrl } } };
const details = (data: Record<string, unknown> = {}): Route => ({
  method: "GET", url: `${BASE}/bots/${UUID}/detail`, response: { json: { bot_details: { BotID: UUID, Status: "Done", StartTime: "2026-09-23T00:00:00Z", EndTime: "2026-09-23T01:00:00Z", ...data } } },
});
/**
 * MeetStream's confirmed timers (support, 2026-10): silence is continuous
 * silence, at most 1800 s; the in-call recording limit outlasts the longest
 * plan cap (2 h + 60 s) and is accepted up to 18 000 s.
 */
// INPUT is a Google Meet link: MeetStream caps its lobby wait at 600 s there.
const LEAVE = { waiting_room_timeout: 600, no_one_joined_timeout: 900, everyone_left_timeout: 120, voice_inactivity_timeout: 1800, in_call_recording_timeout: 7260 };

/** The realtime participant events, switched on for the tests that exercise them. */
async function withRealtime<T>(fn: () => Promise<T>): Promise<T> {
  const settings = env as { meetstreamRealtimeEvents: boolean };
  settings.meetstreamRealtimeEvents = true;
  try { return await fn(); } finally { settings.meetstreamRealtimeEvents = false; }
}

test("MeetStream is configured with announcements and post-call transcription", () => {
  assert.equal(bot().name, "meetstream");
  assert.equal(bot().supportsLiveTranscript, false);
  assert.equal(capabilities().bots, true);
  assert.equal(capabilities().botWebhooks, true);
  assert.equal(capabilities().botAnnouncements, true);
});

test("create_bot carries MeetStream's Idempotency-Key header: a UUID, stable per request shape", async () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  // A live request refused, then the post-call fallback accepted.
  await withFetch([{ method: "POST", url: `${BASE}/bots/create_bot`, response: [
    { status: 400, json: { message: "Unsupported or unconfigured provider deepgram_streaming for language he" } },
    { status: 201, json: { bot_id: UUID, meeting_url: INPUT.joinUrl } },
  ] }], async (mock) => {
    await bot().dispatch({ ...INPUT, language: "en" });
    const keys = mock.calls.map((call) => call.headers["idempotency-key"]);
    assert.equal(keys.length, 2);
    for (const key of keys) assert.match(String(key), UUID_RE);
    assert.notEqual(keys[0], keys[1], "a refused shape's key is never reused for the fallback");
  });
  // The same dispatch repeated sends the same key, so MeetStream replays the bot.
  const again: string[] = [];
  for (let i = 0; i < 2; i++) {
    await withFetch([CREATED], async (mock) => {
      await bot().dispatch(INPUT);
      again.push(String(mock.calls[0].headers["idempotency-key"]));
    });
  }
  assert.equal(again[0], again[1]);
  // A user's retry (a new attempt) is a new key.
  await withFetch([CREATED], async (mock) => {
    await bot().dispatch({ ...INPUT, attempt: 2 });
    assert.notEqual(String(mock.calls[0].headers["idempotency-key"]), again[0]);
  });
});

test("dispatch sends Token authentication, bot image, language and session-bound callback", async () => {
  await withFetch([CREATED], async (mock) => {
    assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: false });
    const call = mock.calls[0];
    assert.equal(call.headers.authorization, "Token test-meetstream-key");
    assert.equal(call.headers["content-type"], "application/json");
    assert.ok(call.signal);
    const body = jsonBody(call);
    assert.equal(body.meeting_link, INPUT.joinUrl);
    assert.equal(body.bot_name, INPUT.displayName);
    assert.equal(body.bot_message, undefined);
    assert.equal(body.bot_image_url, "https://wiss.example.com/brand/wiss-meeting-cover-video.png");
    assert.equal(body.google_meet, undefined, "Google Meet must continue to join as a guest");
    assert.equal(body.video_required, false);
    assert.equal(body.deduplication_key, "wiss:session-one");
    assert.deepEqual(body.recording_config, { transcript: { provider: { meetstream: { language: "he", translate: false } } } });
    assert.deepEqual(body.automatic_leave, LEAVE);
    const callback = new URL(String(body.callback_url));
    assert.equal(callback.origin, "https://wiss.example.com");
    assert.equal(callback.searchParams.get("session_id"), INPUT.sessionId);
    assert.equal(callback.searchParams.get("token"), hmacHex("test-callback-secret", INPUT.sessionId));
    assert.deepEqual(body.custom_attributes, { session_id: INPUT.sessionId });
  });
});

test("the assistant invitation is configured as MeetStream's native join message", async () => {
  const joinMessage = "Open the live assistant: https://wiss.example.com/live/session-one/float";
  await withFetch([CREATED], async (mock) => {
    await bot().dispatch({ ...INPUT, joinMessage });
    assert.equal(jsonBody(mock.calls[0]).bot_message, joinMessage);
    assert.equal(mock.calls.length, 1, "no early chat command before admission");
  });
});

test("video capture is explicitly enabled for entitled sessions only", async () => {
  for (const recordVideo of [true, false, undefined]) {
    await withFetch([CREATED], async (mock) => {
      await bot().dispatch({ ...INPUT, recordVideo });
      assert.equal(jsonBody(mock.calls[0]).video_required, recordVideo === true);
    });
  }
});

const videoDetails = (Status = "Done") => details({ Status, RequestPayload: JSON.stringify({
  video_required: true, recording_config: { transcript: { provider: { deepgram_streaming: {} } } },
}) });

test("video recordings are downloaded as MP4 without forwarding provider credentials", async () => {
  for (const Status of ["Done", "MediaProcessing", "Stopped"]) {
    await withFetch([
      videoDetails(Status),
      { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response: { json: { video_url: "https://media.example.test/recording.mp4?signature=private" } } },
      { method: "GET", url: "https://media.example.test/recording.mp4", response: { body: Buffer.from("video-fixture"), headers: { "content-type": "application/octet-stream" } } },
    ], async mock => {
      const recording = await bot().fetchRecording(ID);
      assert.equal(recording.state, "ready");
      if (recording.state === "ready") assert.equal(recording.mime, "video/mp4");
      assert.equal(mock.calls.length, 3);
      assert.equal(mock.calls[2].headers.authorization, undefined);
    });
  }
});

test("pending video is not replaced by audio until the recording grace window expires", async () => {
  for (const response of [{ status: 202 }, { status: 404 }, { json: { video_url: null } }]) {
    await withFetch([
      videoDetails("MediaProcessing"),
      { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response },
    ], async mock => {
      assert.equal((await bot().fetchRecording(ID)).state, "pending");
      assert.equal(mock.calls.length, 2);
    });
    await withFetch([
      videoDetails("MediaProcessing"),
      { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response },
      { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: "https://media.example.test/recording.wav" } } },
      { method: "GET", url: "https://media.example.test/recording.wav", response: { body: Buffer.from("RIFF-audio"), headers: { "content-type": "audio/wav" } } },
    ], async () => {
      const recording = await bot().fetchRecording(ID, { allowAudioFallback: true });
      assert.equal(recording.state, "ready");
      if (recording.state === "ready") assert.equal(recording.mime, "audio/wav");
    });
  }
});

test("video authorization failures and expired download links are not hidden by audio fallback", async () => {
  for (const status of [401, 403, 500]) {
    await withFetch([videoDetails(), { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response: { status } }], async mock => {
      const err = await rejection(bot().fetchRecording(ID, { allowAudioFallback: true }));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, status === 500);
      assert.equal(mock.calls.length, 2);
    });
  }
  await withFetch([
    videoDetails(),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response: { json: { video_url: "https://media.example.test/expired.mp4" } } },
    { method: "GET", url: "https://media.example.test/expired.mp4", response: { status: 403 } },
  ], async () => {
    const err = await rejection(bot().fetchRecording(ID));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, true);
  });
});

test("bots enable Nova-3 sentence streaming with a purpose-bound webhook token", async () => {
  await withFetch([CREATED], async (mock) => {
    const result = await bot().dispatch({ ...INPUT, language: "en" });
    assert.equal(result.liveTranscriptEnabled, true);
    const body = jsonBody(mock.calls[0]);
    const live = body.live_transcription_required as { webhook_url: string };
    const callback = new URL(live.webhook_url);
    assert.equal(callback.pathname, "/api/v1/webhooks/meetstream/transcript");
    assert.equal(callback.searchParams.get("session_id"), INPUT.sessionId);
    assert.equal(callback.searchParams.get("token"), meetstreamLiveToken("test-callback-secret", INPUT.sessionId));
    assert.notEqual(callback.searchParams.get("token"), hmacHex("test-callback-secret", INPUT.sessionId));
    assert.deepEqual(body.recording_config, { transcript: { provider: { deepgram_streaming: {
      transcription_mode: "sentence", model: "nova-3", language: "en", punctuate: true, smart_format: true,
      endpointing: 300, vad_events: true, utterance_end_ms: 1000, encoding: "linear16", channels: 1,
    } } } });
  });
});

test("a rejected live configuration falls back once without changing meeting settings or leaking secrets", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(line));
  const joinMessage = "Open the live assistant: https://wiss.example.com/live/session-one/float";
  await withFetch([{ ...CREATED, response: [
    { status: 400, json: { message: "Unsupported or unconfigured provider deepgram_streaming. api key test-meetstream-key; callback_url https://wiss.example.com/hook?token=private-token; private meeting content" } },
    { status: 201, json: { bot_id: UUID, meeting_url: INPUT.joinUrl } },
  ] }], async (mock) => {
    assert.deepEqual(await bot().dispatch({ ...INPUT, language: "en", joinMessage }), { externalBotId: ID, adopted: false });
    assert.equal(mock.calls.length, 2);
    const first = jsonBody(mock.calls[0]);
    const fallback = jsonBody(mock.calls[1]);
    assert.ok(first.live_transcription_required);
    const { live_transcription_required: _live, recording_config: _recording, ...unchanged } = first;
    assert.equal(fallback.bot_message, joinMessage);
    assert.equal(fallback.deduplication_key, "wiss:session-one");
    assert.deepEqual(fallback, { ...unchanged, recording_config: { transcript: { provider: { meetstream: { language: "en", translate: false } } } } });
    assert.equal(mock.calls[1].headers.authorization, "Token test-meetstream-key");
    assert.ok(mock.calls[1].signal);
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /unsupported_or_unconfigured/);
  assert.match(logs[0], /deepgram_streaming/);
  for (const secret of ["test-meetstream-key", "private-token", "private meeting content", "https://"]) {
    assert.equal(logs[0].includes(secret), false);
  }
});

test("a rejected post-call fallback is terminal and keeps only safe validation hints", async () => {
  const refused = { status: 400, json: { message: "everyone_left_timeout must be at least 60 seconds; private meeting content", code: "test-meetstream-key" } };
  await withFetch([{ ...CREATED, response: [
    { status: 400, json: { message: "unconfigured provider deepgram_streaming" } },
    refused,
  ] }], async (mock) => {
    const err = await rejection(bot().dispatch({ ...INPUT, language: "en" }));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, false);
    assert.equal(err.message, "meetstream dispatch 400 (validation_failed; fields=everyone_left_timeout)");
    assert.equal(mock.calls.length, 2, "no third attempt with another configuration");
    assert.deepEqual(jsonBody(mock.calls[1]).automatic_leave, LEAVE);
  });
});

test("the leave timers are MeetStream's confirmed values from the first request: 1800 s silence, 7260 s recording", async () => {
  await withFetch([CREATED], async (mock) => {
    await bot().dispatch(INPUT);
    assert.equal(mock.calls.length, 1, "no refused first attempt");
    assert.deepEqual(jsonBody(mock.calls[0]).automatic_leave, LEAVE);
  });
  assert.ok((env as { meetstreamVoiceInactivitySeconds: number }).meetstreamVoiceInactivitySeconds <= 1800, "never above MeetStream's ceiling");
});

test("a refused post-call dispatch is final: nothing else is retried, and no provider prose is kept", async () => {
  for (const response of [
    { status: 400, json: { message: "meeting_link is required; private meeting URL" } },
    { status: 400, text: "<html>private provider detail</html>" },
    { status: 400, json: { message: { automatic_leave: { voice_inactivity_timeout: "private-token must be at most 1800" } } } },
  ]) {
    await withFetch([{ ...CREATED, response }], async (mock) => {
      const err = await rejection(bot().dispatch(INPUT));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, false);
      assert.equal(err.message.includes("private"), false);
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("realtime participant and chat events go to a session-bound webhook with its own token", async () => {
  await withRealtime(() => withFetch([CREATED], async (mock) => {
    await bot().dispatch(INPUT);
    const config = jsonBody(mock.calls[0]).recording_config as { realtime_endpoints: { type: string; url: string; events: string[] }[] };
    assert.equal(config.realtime_endpoints.length, 1);
    const [endpoint] = config.realtime_endpoints;
    assert.equal(endpoint.type, "webhook");
    assert.deepEqual(endpoint.events, ["participant_events.join", "participant_events.leave", "participant_events.chat_message"]);
    const url = new URL(endpoint.url);
    assert.equal(url.origin, "https://wiss.example.com");
    assert.equal(url.pathname, "/api/v1/webhooks/meetstream/events");
    assert.equal(url.searchParams.get("session_id"), INPUT.sessionId);
    assert.equal(url.searchParams.get("token"), meetstreamEventsToken("test-callback-secret", INPUT.sessionId));
    assert.notEqual(url.searchParams.get("token"), meetstreamLiveToken("test-callback-secret", INPUT.sessionId));
  }));
});

test("a refusal naming the realtime events drops them first, keeping live transcription", async () => {
  await withRealtime(() => withFetch([{ ...CREATED, response: [
    { status: 400, json: { message: "recording_config.realtime_endpoints: unknown event participant_events.chat_message" } },
    { status: 201, json: { bot_id: UUID, meeting_url: INPUT.joinUrl } },
  ] }], async (mock) => {
    const result = await bot().dispatch({ ...INPUT, language: "en" });
    assert.equal(result.liveTranscriptEnabled, true);
    const [first, second] = mock.calls.map((call) => jsonBody(call));
    assert.ok((first.recording_config as Record<string, unknown>).realtime_endpoints);
    assert.equal((second.recording_config as Record<string, unknown>).realtime_endpoints, undefined);
    assert.ok(second.live_transcription_required, "live transcription is not given up for the events");
    assert.equal(first.deduplication_key, second.deduplication_key);
  }));
});

test("with only the events left to drop, a refusal drops them once and the next is final", async () => {
  await withRealtime(() => withFetch([{ ...CREATED, response: [
    { status: 400, json: { message: "validation failed" } },
    { status: 400, json: { message: "validation failed" } },
  ] }], async (mock) => {
    const err = await rejection(bot().dispatch(INPUT));
    assert.ok(err instanceof BotError);
    assert.equal(mock.calls.length, 2);
    assert.equal((jsonBody(mock.calls[1]).recording_config as Record<string, unknown>).realtime_endpoints, undefined);
  }));
});

test("a calendar meeting books its bot with join_at a minute before the start; a hand-sent link joins at once", async () => {
  const startsAt = new Date(Date.now() + 10 * 60_000).toISOString();
  await withFetch([{ ...CREATED, response: { status: 201, json: { bot_id: UUID, meeting_url: INPUT.joinUrl, status: "Scheduled" } } }], async (mock) => {
    assert.deepEqual(await bot().dispatch({ ...INPUT, startsAt }), { externalBotId: ID, adopted: false });
    const joinAt = String(jsonBody(mock.calls[0]).join_at);
    assert.equal(Date.parse(startsAt) - Date.parse(joinAt), 60_000);
    assert.match(joinAt, /Z$/, "UTC, as MeetStream reads a zone-less time");
  });
  // No start, or a start too close to book: an ordinary immediate bot.
  for (const startsAtNow of [undefined, null, new Date(Date.now() + 60_000).toISOString()]) {
    await withFetch([CREATED], async (mock) => {
      await bot().dispatch({ ...INPUT, startsAt: startsAtNow });
      assert.equal(jsonBody(mock.calls[0]).join_at, undefined);
    });
  }
});

test("a scheduled bot is on its way; one cancelled before joining has failed", () => {
  assert.deepEqual(mapMeetstreamBot({ BotID: UUID, Status: "Scheduled" }), { state: "joining" });
  assert.equal(mapMeetstreamBot({ BotID: UUID, Status: "Cancelled" }).state, "failed");
});

test("a bot still waiting for its join_at is cancelled through the scheduler, not remove_bot", async () => {
  const cancel = (response: Route["response"]): Route => ({ method: "DELETE", url: `${BASE}/calendar/scheduled_bots/${UUID}`, response });
  await withFetch([details({ Status: "Scheduled" }), cancel({ json: { message: "Scheduled bot deleted successfully", bot_id: UUID } })], async (mock) => {
    await bot().leave(ID);
    assert.deepEqual(mock.calls.map((call) => call.method), ["GET", "DELETE"]);
    assert.equal(mock.calls[0].headers.authorization, "Token test-meetstream-key");
  });
  // Dispatched between the lookup and the cancel: stopped as a running bot.
  await withFetch([
    details({ Status: "Scheduled" }),
    cancel({ status: 400, json: { message: "only Scheduled bots can be changed" } }),
    { method: "GET", url: `${BASE}/bots/${UUID}/remove_bot`, response: { json: { status: "stop_requested" } } },
  ], async (mock) => {
    await bot().leave(ID);
    assert.equal(mock.calls.at(-1)!.url, `${BASE}/bots/${UUID}/remove_bot`);
  });
});

test("a fallback adopting an existing bot uses its persisted transcription mode", async () => {
  for (const status of [200, 507]) {
    for (const streaming of [false, true]) {
      await withFetch([
        { ...CREATED, response: [
          { status: 400, json: { message: "unsupported provider" } },
          { status, json: { bot_id: UUID, meeting_url: INPUT.joinUrl } },
        ] },
        details({ RequestPayload: JSON.stringify({ recording_config: { transcript: { provider: streaming ? { deepgram_streaming: {} } : { meetstream: {} } } } }) }),
      ], async (mock) => {
        const result = await bot().dispatch({ ...INPUT, language: "en" });
        assert.equal(result.adopted, true);
        assert.equal(result.liveTranscriptEnabled, streaming ? true : undefined);
        assert.equal(mock.calls.length, 3);
        assert.equal(mock.calls[2].method, "GET");
        assert.equal(jsonBody(mock.calls[0]).deduplication_key, jsonBody(mock.calls[1]).deduplication_key);
      });
    }
  }
});

test("ambiguous live dispatch outcomes never trigger a post-call fallback", async () => {
  for (const response of [
    { timeout: true as const }, { networkError: true as const },
    { status: 201, json: {} }, { status: 201, text: "not JSON" },
  ]) {
    await withFetch([{ ...CREATED, response }], async (mock) => {
      const err = await rejection(bot().dispatch({ ...INPUT, language: "en" }));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, true);
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("languages outside the configured live set retain post-call transcription", async () => {
  await withFetch([CREATED], async (mock) => {
    assert.equal((await bot().dispatch(INPUT)).liveTranscriptEnabled, undefined);
    assert.equal(jsonBody(mock.calls[0]).live_transcription_required, undefined);
  });
});

test("empty meetings leave after two minutes, with MeetStream's confirmed silence and recording limits", async () => {
  for (const language of ["en", "he"]) {
    await withFetch([CREATED], async (mock) => {
      await bot().dispatch({ ...INPUT, language });
      assert.deepEqual(jsonBody(mock.calls[0]).automatic_leave, LEAVE);
    });
  }
});

test("adopting an older batch bot does not falsely enable the live feed", async () => {
  await withFetch([{ ...CREATED, response: { status: 200, json: { bot_id: UUID } } }, details()], async () => {
    assert.equal((await bot().dispatch({ ...INPUT, language: "en" })).liveTranscriptEnabled, undefined);
  });
});

test("a streaming recording is downloadable without a Done status", async () => {
  await withFetch([
    details({ Status: "MediaProcessing", RequestPayload: { recording_config: { transcript: { provider: { deepgram_streaming: {} } } } } }),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: "https://storage.example.com/audio.wav" } } },
    { method: "GET", url: "https://storage.example.com/audio.wav", response: { body: Buffer.from("RIFF-audio"), headers: { "content-type": "audio/wav" } } },
  ], async () => assert.equal((await bot().fetchRecording(ID)).state, "ready"));
});

test("streaming audio still processing remains pending, never an empty recording", async () => {
  for (const status of [202, 404, 410]) {
    await withFetch([
      details({ Status: "Stopped", RequestPayload: JSON.stringify({ recording_config: { transcript: { provider: { deepgram_streaming: {} } } } }) }),
      { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { status } },
    ], async () => assert.equal((await bot().fetchRecording(ID)).state, "pending"));
  }
});

test("native join-message configuration survives status polling after a restart", async () => {
  await withFetch([details({ Status: "InMeeting", BotMessage: "Open the live assistant: https://wiss.example.com/live/session-one/float" })], async () => {
    const state = await bot().status(ID);
    assert.equal(state.state, "capturing");
    if (state.state === "capturing") assert.equal(state.joinMessageConfigured, true);
  });
  for (const BotMessage of [undefined, null, "", "   "]) {
    const state = mapMeetstreamBot({ BotID: UUID, Status: "InMeeting", BotMessage });
    if (state.state === "capturing") assert.equal(state.joinMessageConfigured, undefined);
  }
  // The stored create_bot request also records it, as an object or a JSON string.
  for (const [RequestPayload, expected] of [
    [{ bot_message: "Open the live assistant" }, true],
    [JSON.stringify({ bot_message: "Open the live assistant" }), true],
    [{ bot_message: "  " }, undefined],
    [{ recording_config: {} }, undefined],
    ["not json", undefined],
  ] as const) {
    const state = mapMeetstreamBot({ BotID: UUID, Status: "Recording", RequestPayload });
    assert.equal(state.state, "capturing");
    if (state.state === "capturing") assert.equal(state.joinMessageConfigured, expected);
  }
});

test("Zoom passcodes and Teams links reach MeetStream intact", async () => {
  for (const url of ["https://us05web.zoom.us/j/81234567890?pwd=AbCdEf12", "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123%40thread.v2/0?context=%7B%22Tid%22%3A%22123%22%7D"]) {
    await withFetch([{ ...CREATED, response: { status: 201, json: { bot_id: UUID, meeting_url: url } } }], async (mock) => {
      const result = await bot().dispatch({ ...INPUT, joinUrl: url, language: null });
      assert.equal(jsonBody(mock.calls[0]).meeting_link, new URL(url).toString());
      assert.equal(decodeBotId(result.externalBotId)?.provider, "meetstream");
    });
  }
});

test("invalid, insecure and unsupported links make no provider request", async () => {
  await withFetch([], async () => {
    for (const url of ["invalid", "https://example.com/meet", "http://meet.google.com/abc-defg-hij"]) {
      const err = await rejection(bot().dispatch({ ...INPUT, joinUrl: url }));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, false);
    }
  });
});

test("replays retain the session deduplication key and adopt the returned bot", async () => {
  for (const status of [200, 507]) {
    await withFetch([{ ...CREATED, response: { status, json: { bot_id: UUID, meeting_url: INPUT.joinUrl } } }], async (mock) => {
      assert.deepEqual(await bot().dispatch(INPUT), { externalBotId: ID, adopted: true });
      assert.equal(jsonBody(mock.calls[0]).deduplication_key, "wiss:session-one");
    });
  }
});

test("a user's retry gets its own deduplication key, kept across its fallbacks", async () => {
  const attempt = 1790000000000;
  await withFetch([{ ...CREATED, response: [
    { status: 400, json: { message: "Unsupported or unconfigured provider deepgram_streaming" } },
    CREATED.response as { status: number; json: unknown },
  ] }], async (mock) => {
    await bot().dispatch({ ...INPUT, language: "en", attempt });
    // Not the session's own key: on it MeetStream returned the earlier, finished bot.
    assert.deepEqual(mock.calls.map(call => jsonBody(call).deduplication_key), [`wiss:session-one:${attempt}`, `wiss:session-one:${attempt}`]);
    // The callback stays bound to the session, whichever bot reports.
    assert.equal(new URL(String(jsonBody(mock.calls[1]).callback_url)).searchParams.get("session_id"), INPUT.sessionId);
  });
  for (const none of [null, undefined, 0]) {
    await withFetch([CREATED], async (mock) => {
      await bot().dispatch({ ...INPUT, attempt: none });
      assert.equal(jsonBody(mock.calls[0]).deduplication_key, "wiss:session-one");
    });
  }
});

test("a replay for a different meeting is refused", async () => {
  await withFetch([{ ...CREATED, response: { status: 200, json: { bot_id: UUID, meeting_url: "https://meet.google.com/xyz-abcd-efg" } } }], async () => {
    const err = await rejection(bot().dispatch(INPUT));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, false);
  });
});

test("credential, credit and conflict errors are terminal; temporary errors retry", async () => {
  for (const status of [401, 402, 403, 409, 408, 429, 500]) {
    for (const language of ["en", "he"]) {
      await withFetch([{ ...CREATED, response: { status, json: { message: "private provider detail" } } }], async (mock) => {
        const err = await rejection(bot().dispatch({ ...INPUT, language }));
        assert.ok(err instanceof BotError);
        assert.equal(err.retryable, [408, 429, 500].includes(status));
        assert.equal(err.message.includes("private provider detail"), false);
        assert.equal(mock.calls.length, 1);
      });
    }
  }
});

test("transport errors and malformed responses retry instead of losing the meeting", async () => {
  for (const response of [{ timeout: true as const }, { json: { bot_details: null } }]) {
    await withFetch([{ ...details(), response }], async () => {
      const err = await rejection(bot().status(ID));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, true);
    });
  }
});

test("lifecycle mapping separates waiting, capture, processing and denied admission", () => {
  for (const [Status, expected] of Object.entries({
    Joining: "joining", InWaitingRoom: "waiting_room", InMeeting: "capturing", Recording: "capturing",
    Leaving: "capturing", Stopped: "done", MediaProcessing: "done", Done: "done", MediaExpired: "done",
  })) assert.equal(mapMeetstreamBot({ BotID: UUID, Status }).state, expected, Status);
  for (const Status of ["Denied", "NotAllowed", "RecordingPermissionDenied"]) {
    const state = mapMeetstreamBot({ BotID: UUID, Status });
    assert.equal(state.state === "failed" && state.code, "not_admitted");
  }
  assert.equal(mapMeetstreamBot({ BotID: UUID, Status: "Error" }).state, "failed");
});

test("an errored bot's recording is looked for once the caller stops waiting, and a refusal ends the search", async () => {
  const errored = (data: Record<string, unknown> = {}) => details({ Status: "Error", RequestPayload: { recording_config: { transcript: { provider: { meetstream: {} } } } }, ...data });
  const audio = "https://storage.example.com/partial.wav";
  const download: Route = { method: "GET", url: audio, response: { body: Buffer.from("RIFF-partial"), headers: { "content-type": "audio/wav" } } };
  await withFetch([errored()], async (mock) => {
    assert.equal((await bot().fetchRecording(ID)).state, "pending");
    assert.equal(mock.calls.length, 1, "no media request while the grace window runs");
  });
  await withFetch([errored(), { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: audio } } }, download], async () => {
    assert.equal((await bot().fetchRecording(ID, { allowAudioFallback: true })).state, "ready");
  });
  // Video that was never produced does not stop the audio being collected.
  await withFetch([
    errored({ RequestPayload: { video_required: true } }),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response: { status: 400, json: { message: "no video" } } },
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: audio } } },
    download,
  ], async () => {
    const recording = await bot().fetchRecording(ID, { allowAudioFallback: true });
    assert.equal(recording.state === "ready" && recording.mime, "audio/wav");
  });
  for (const [status, expected] of [[202, "pending"], [404, "pending"], [400, "none"], [403, "none"]] as const) {
    await withFetch([errored(), { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { status } }], async () => {
      assert.equal((await bot().fetchRecording(ID, { allowAudioFallback: true })).state, expected, String(status));
    });
  }
  await withFetch([errored(), { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { status: 503 } }], async () => {
    const err = await rejection(bot().fetchRecording(ID, { allowAudioFallback: true }));
    assert.ok(err instanceof BotError && err.retryable, "a provider outage is asked again on the next scan");
  });
});

test("stopped and processing bots do not download recordings prematurely", async () => {
  for (const Status of ["Stopped", "MediaProcessing"]) {
    await withFetch([details({ Status })], async (mock) => {
      assert.equal((await bot().fetchRecording(ID)).state, "pending");
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("recording downloads use signed audio URLs without forwarding credentials", async () => {
  const url = "https://storage.example.com/audio.wav?signature=private";
  await withFetch([
    details(),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: url } } },
    { method: "GET", url, response: { body: Buffer.from("RIFF-recording"), headers: { "content-type": "application/octet-stream" } } },
  ], async (mock) => {
    const recording = await bot().fetchRecording(ID);
    assert.equal(recording.state, "ready");
    if (recording.state === "ready") {
      assert.equal(recording.mime, "audio/wav");
      assert.equal(recording.recordingId, UUID);
    }
    assert.equal(mock.calls[2].headers.authorization, undefined);
  });
});

test("expired media is absent; an expired signed URL is retried with a fresh lookup", async () => {
  await withFetch([details({ Status: "MediaExpired" })], async () => assert.equal((await bot().fetchRecording(ID)).state, "none"));
  await withFetch([
    details(),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: "https://storage.example.com/audio.wav" } } },
    { method: "GET", url: "https://storage.example.com/audio.wav", response: { status: 403 } },
  ], async () => {
    const err = await rejection(bot().fetchRecording(ID));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, true);
  });
});

/** RECORDING_MAX_BYTES in the test environment is below the floor, so the 50 MB floor applies. */
const MAX_BYTES = 50 * 1024 * 1024;

test("a recording over RECORDING_MAX_BYTES is refused before it is held in memory", async (t) => {
  assert.equal(env.recordingMaxBytes, MAX_BYTES, "values under the floor are raised to 50 MB");
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(line));
  const audio = (download: RecordedResponse): Route[] => [
    details(),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: "https://storage.example.com/audio.wav?signature=private" } } },
    { method: "GET", url: "https://storage.example.com/audio.wav", response: download },
  ];
  // Declared too large: the body is never read.
  await withFetch(audio({ body: Buffer.from("RIFF"), headers: { "content-type": "audio/wav", "content-length": String(MAX_BYTES + 1) } }), async () => {
    const err = await rejection(bot().fetchRecording(ID));
    assert.ok(err instanceof ObjectTooLargeError);
    assert.equal(err.bytes, MAX_BYTES + 1);
  });
  // No declared length: counted as it arrives, and refused once over.
  await withFetch(audio({ body: new Uint8Array(MAX_BYTES + 1) }), async () => {
    const err = await rejection(bot().fetchRecording(ID, { allowAudioFallback: true }));
    assert.ok(err instanceof ObjectTooLargeError);
    assert.ok((err.bytes ?? 0) > MAX_BYTES);
  });
  const warnings = logs.map(line => JSON.parse(line)).filter(line => line.msg === "recording too large to download");
  assert.deepEqual(warnings.map(line => [line.level, line.kind, line.max_bytes]), [["warn", "audio", MAX_BYTES], ["warn", "audio", MAX_BYTES]]);
  assert.equal(warnings[0].bytes, MAX_BYTES + 1);
  assert.equal(logs.join(" ").includes("signature=private"), false);
});

test("a video too large to download gives way to its audio at once, without waiting for the grace window", async () => {
  await withFetch([
    videoDetails(),
    { method: "GET", url: `${BASE}/bots/${UUID}/get_video`, response: { json: { video_url: "https://media.example.test/recording.mp4" } } },
    { method: "GET", url: "https://media.example.test/recording.mp4", response: { body: Buffer.from("video"), headers: { "content-type": "video/mp4", "content-length": String(3 * MAX_BYTES) } } },
    { method: "GET", url: `${BASE}/bots/${UUID}/get_audio`, response: { json: { audio_url: "https://media.example.test/recording.wav" } } },
    // A declared length within the limit is read as before.
    { method: "GET", url: "https://media.example.test/recording.wav", response: { body: Buffer.from("RIFF-audio"), headers: { "content-type": "audio/wav", "content-length": "10" } } },
  ], async () => {
    const recording = await bot().fetchRecording(ID);
    assert.equal(recording.state, "ready");
    if (recording.state === "ready" && "body" in recording) {
      assert.equal(recording.mime, "audio/wav");
      assert.equal(recording.body.toString(), "RIFF-audio");
    }
  });
});

test("formatted transcripts keep speaker names and convert seconds to milliseconds", () => {
  const result = parseMeetstreamTranscript([
    { start_time: 4, end_time: 5, transcript: " Later ", speaker: 1 },
    { start_time: 0.5, end_time: 2.1, transcript: " Hello ", speaker: " Alice " },
    { start_time: 0, end_time: 1, transcript: " " },
  ]);
  assert.deepEqual(result.segments[0], { start_ms: 500, end_ms: 2100, text: "Hello", speaker: "Alice", language: null, confidence: null });
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[1].speaker, null);
  assert.throws(() => parseMeetstreamTranscript({}), BotError);
});

test("transcript retrieval resolves persisted transcription runs after a process restart", async () => {
  await withFetch([
    details(),
    { method: "GET", url: `${BASE}/bots/${UUID}/transcriptions`, response: { json: { transcriptions: [{ transcript_id: "tx-1", status: "Success", created_at: "2026-09-23T01:00:00Z" }] } } },
    { method: "GET", url: `${BASE}/transcript/tx-1/get_transcript`, response: { json: [{ start_time: 0, end_time: 2, transcript: "Hello", speaker: "Alice" }] } },
  ], async () => {
    const transcript = await bot().transcript(ID);
    assert.equal(transcript.startedAt, "2026-09-23T00:00:00.000Z");
    assert.equal(transcript.segments[0].speaker, "Alice");
  });
});

test("participant names deduplicate without invented contact details", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/bots/${UUID}/get_participants`, response: { json: [{ fullName: "Alice", displayName: "A" }, { displayName: "Bob" }, { fullName: "Alice" }] } }], async () => {
    assert.deepEqual(await bot().participants(ID), ["Alice", "Bob"].map((name) => ({ name, email: null, source: null, response: null })));
  });
});

test("presence counts people still in the meeting, never the bot itself", () => {
  const BOT = "Wiss Notetaker (recording)";
  const counts = (entries: unknown[]) => {
    const { humans, present } = meetstreamPresence(entries, BOT);
    return { humans, present };
  };
  // The one person was removed by Google Meet for inactivity: the bot is alone.
  assert.deepEqual(counts([{ fullName: BOT, status: "active" }, { fullName: "Alice", status: "left" }]), { humans: 1, present: 0 });
  assert.deepEqual(counts([{ displayName: BOT, status: "active" }, { fullName: "Alice", status: "active" }]), { humans: 1, present: 1 });
  // Nobody has joined yet: not an emptied room, so not this check's business.
  assert.deepEqual(counts([{ fullName: BOT, status: "active" }]), { humans: 0, present: 0 });
  assert.deepEqual(counts([]), { humans: 0, present: 0 });
  // Rejoining leaves an old "left" entry beside a live one.
  assert.deepEqual(counts([{ fullName: "Alice", status: "left" }, { fullName: "Alice", status: "joined" }]), { humans: 2, present: 1 });
  for (const status of ["LEFT", "user_left", "disconnected", "removed", "LeftMeeting", "UserLeft", "ParticipantLeft", "HasLeft", "NotInMeeting", "not_in_call"]) {
    assert.equal(counts([{ fullName: "Alice", status }]).present, 0, status);
  }
  // Idle is not gone: only a clear departure removes the bot.
  for (const status of ["active", "joined", "in_meeting", "InMeeting", "InWaitingRoom", "Present", "inactive", "idle", "Muted", ""]) {
    assert.equal(counts([{ fullName: "Alice", status }]).present, 1, status);
  }
  assert.equal(counts([{ fullName: "Alice", active: false }]).present, 1, "camera or mic off is not leaving");
  assert.equal(counts([{ fullName: "Alice", leave_call_time: "2026-09-26T05:10:00Z" }]).present, 0);
  assert.equal(counts([{ fullName: "Alice", leave_call_time: null, join_call_time: "2026-09-26T05:00:00Z" }]).present, 1);
  assert.equal(counts([{ fullName: "Alice", in_meeting: false }]).present, 0);
  assert.equal(counts([{ fullName: "Alice", in_meeting: true, leave_call_time: "2026-09-26T05:10:00Z" }]).present, 1);
  // A rejoin that updates one entry keeps the old leave time: the status wins,
  // and without one the later of join and leave does.
  assert.equal(counts([{ fullName: "Alice", status: "active", join_call_time: "2026-09-26T05:11:00Z", leave_call_time: "2026-09-26T05:10:00Z" }]).present, 1);
  assert.equal(counts([{ fullName: "Alice", join_call_time: "2026-09-26T05:11:00Z", leave_call_time: "2026-09-26T05:10:00Z" }]).present, 1);
  assert.equal(counts([{ fullName: "Alice", join_call_time: "2026-09-26T05:00:00Z", leave_call_time: "2026-09-26T05:10:00Z" }]).present, 0);
  assert.equal(counts([{ fullName: "Alice", join_call_time: 1790000000, leave_call_time: 1790000600 }]).present, 0);
  for (const placeholder of ["None", "null", "0", " "]) {
    assert.equal(counts([{ fullName: "Alice", leave_call_time: placeholder }]).present, 1, placeholder);
  }
  assert.equal(counts([{ fullName: "Other bot", is_bot: true }]).humans, 0);
  // This bot under a suffix or a new name, and other notetakers, are not people.
  for (const name of ["העוזר של Adir Cohen", "העוזר של אדיר כהן", `${BOT} (You)`, "Wiss Notetaker", "Otter.ai", "Fireflies.ai Notetaker", "Read.ai meeting notes", "tl;dv"]) {
    assert.equal(counts([{ fullName: name, status: "active" }]).humans, 0, name);
  }
  assert.deepEqual(counts([BOT, "Otter.ai", "Alice"].map((fullName, i) => ({ fullName, status: i === 2 ? "left" : "active" }))), { humans: 1, present: 0 });
  assert.equal(counts([null, "x", [1]]).humans, 0);
});

test("presence reports field names and statuses for the log, never names", () => {
  const { shape } = meetstreamPresence([{ fullName: "Alice Secret", displayName: "Alice", status: "Left", streamId: "s1" }], "Bot");
  assert.deepEqual(shape, { keys: ["displayName", "fullName", "status", "streamId"], statuses: ["left"] });
  assert.ok(!JSON.stringify(shape).includes("Alice"));
});

test("presence reads get_participants, and a missing list is unknown", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/bots/${UUID}/get_participants`, response: { json: [{ fullName: "Wiss Notetaker (recording)", status: "active" }, { fullName: "Alice", status: "left" }] } }], async () => {
    const presence = await bot().presence!(ID);
    assert.equal(presence?.humans, 1);
    assert.equal(presence?.present, 0);
  });
  await withFetch([{ method: "GET", url: `${BASE}/bots/${UUID}/get_participants`, response: { status: 404, json: { detail: "not found" } } }], async () => {
    assert.equal(await bot().presence!(ID), null);
  });
});

test("stop uses remove_bot for a bot past scheduling, and announcements use send_message", async () => {
  await withFetch([
    details({ Status: "InMeeting" }),
    { method: "GET", url: `${BASE}/bots/${UUID}/remove_bot`, response: { json: { message: "removed" } } },
    { method: "POST", url: `${BASE}/bots/${UUID}/send_message`, response: { json: { status: "accepted" } } },
  ], async (mock) => {
    await bot().leave(ID);
    assert.deepEqual(mock.calls.map((call) => call.url.split("/").at(-1)), ["detail", "remove_bot"]);
    assert.deepEqual(await bot().announce(ID, "Recording this meeting"), { sent: true, httpStatus: 200 });
    assert.deepEqual(jsonBody(mock.calls[2]), { message: "Recording this meeting" });
  });
});

test("chat command failures are reported without logging message content or credentials", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(line));
  for (const [response, detail] of [
    [{ status: 503, json: { error: "Delivery failed.", detail: "timed out; test-meetstream-key; private invitation content" } }, { httpStatus: 503, failureCode: "delivery_timeout" }],
    [{ timeout: true as const }, { failureCode: "transport_error" }],
  ] as const) {
    await withFetch([{ method: "POST", url: `${BASE}/bots/${UUID}/send_message`, response }], async () => {
      assert.deepEqual(await bot().announce(ID, "private invitation content"), { sent: false, reason: "failed", ...detail });
    });
  }
  assert.equal(JSON.parse(logs[0]).status, 503);
  assert.equal(logs.length, 2);
  assert.equal(logs.join(" ").includes("private invitation content"), false);
  assert.equal(logs.join(" ").includes("test-meetstream-key"), false);
});

test("a successful HTTP response without an accepted chat command is a failure", async () => {
  for (const json of [{}, { status: "failed" }, { status: "accepted", bot_id: "another-bot" }, { status: "accepted", command: "sendimg" }]) {
    await withFetch([{ method: "POST", url: `${BASE}/bots/${UUID}/send_message`, response: { json } }], async () => {
      assert.deepEqual(await bot().announce(ID, "invitation"), { sent: false, reason: "failed", httpStatus: 200, failureCode: "invalid_response" });
    });
  }
});

test("chat history distinguishes an observed message, an empty log and unavailable data", async () => {
  for (const [response, expected] of [
    [{ json: { chatMessages: [{ text: "Welcome!\nOpen the assistant" }] } }, true],
    [{ json: { chatMessages: [{ text: "Another message" }] } }, false],
    [{ json: { chatMessages: [] } }, false],
    [{ json: { bot_message: "Open the assistant" } }, null],
    [{ status: 202, json: "Manifest is still being processed. Current status: None" }, null],
    [{ status: 404 }, null],
    [{ timeout: true as const }, null],
  ] as const) {
    await withFetch([{ method: "GET", url: `${BASE}/bots/${UUID}/get_chats`, response }], async mock => {
      assert.equal(await bot().hasChatMessage!(ID, "Open the assistant"), expected);
      assert.equal(mock.calls[0].headers.authorization, "Token test-meetstream-key");
    });
  }
});

test("chat diagnostics keep safe HTTP failure categories without storing provider prose", async () => {
  for (const [response, expected] of [
    [{ status: 503, json: { error: "Delivery failed." } }, { httpStatus: 503, failureCode: "delivery_failed" }],
    [{ status: 429, json: { detail: "private invitation content; test-meetstream-key" } }, { httpStatus: 429, failureCode: "provider_rejected" }],
    [{ status: 200, text: "<html>private invitation content</html>" }, { httpStatus: 200, failureCode: "invalid_response" }],
  ] as const) {
    await withFetch([{ method: "POST", url: `${BASE}/bots/${UUID}/send_message`, response }], async () => {
      assert.deepEqual(await bot().announce(ID, "invitation"), { sent: false, reason: "failed", ...expected });
    });
  }
});

test("the video-optimized meeting cover is the bot's camera from create_bot, with no second send_image", async () => {
  // MeetStream refused the post-admission send_image in every meeting while
  // the create_bot cover already showed; only the create_bot path remains.
  assert.equal(bot().showImage, undefined);
  await withFetch([CREATED], async (mock) => {
    await bot().dispatch(INPUT);
    assert.equal(jsonBody(mock.calls[0]).bot_image_url, "https://wiss.example.com/brand/wiss-meeting-cover-video.png");
    assert.equal(mock.calls.length, 1);
  });
});

test("the video cover is an opaque 1080p PNG and the original 4K artwork is retained", () => {
  const optimized = readFileSync(new URL("../../public/brand/wiss-meeting-cover-video.png", import.meta.url));
  const original = readFileSync(new URL("../../public/brand/wiss-meeting-cover-2k.png", import.meta.url));
  assert.equal(optimized.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(optimized.readUInt32BE(16), 1920);
  assert.equal(optimized.readUInt32BE(20), 1080);
  assert.equal(optimized[24], 8, "eight bits per channel");
  assert.equal(optimized[25], 2, "RGB without transparency or an indexed palette");
  assert.ok(optimized.length < original.length / 2);
  assert.equal(original.readUInt32BE(16), 3840);
  assert.equal(original.readUInt32BE(20), 2160);
});

test("legacy Vexa sessions still use Vexa after the provider switch", async () => {
  const id = "vexa:42:google_meet:abc-defg-hij";
  await withFetch([{ method: "GET", url: "https://api.cloud.vexa.ai/meetings/42", response: { json: { id: 42, status: "active" } } }], async (mock) => {
    assert.equal(bot(id).name, "vexa");
    assert.equal((await bot(id).status(id)).state, "capturing");
    assert.equal(mock.calls[0].headers["x-api-key"], "legacy-key");
    assert.equal(bot().name, "meetstream");
  });
});

const EVENT = JSON.stringify({ bot_event: "bot.done", bot_id: UUID, timestamp: "2026-09-23T00:00:00Z", custom_attributes: { private: "discard" } });
const CALLBACK = new URL(`https://wiss.example.com/api/v1/webhooks/bots?provider=meetstream&session_id=session-one&token=${hmacHex("secret", "session-one")}`);
test("callbacks require a session-bound token and retain only correlation fields", () => {
  const event = meetstreamEvent(EVENT, new Headers(), CALLBACK, { callbackSecret: "secret" });
  assert.ok("eventId" in event);
  if ("eventId" in event) {
    assert.deepEqual(event.payload, { event: "bot.done", session_id: "session-one", data: { bot_id: UUID } });
    assert.equal(event.eventId, (meetstreamEvent(EVENT, new Headers(), CALLBACK, { callbackSecret: "secret" }) as typeof event).eventId);
  }
  const changed = new URL(CALLBACK);
  changed.searchParams.set("session_id", "other-session");
  assert.deepEqual(meetstreamEvent(EVENT, new Headers(), changed, { callbackSecret: "secret" }), { error: "bad_signature", status: 401 });
  assert.deepEqual(meetstreamEvent(EVENT, new Headers(), CALLBACK, {}), { error: "not_configured", status: 503 });
  assert.deepEqual(meetstreamEvent("null", new Headers(), CALLBACK, { callbackSecret: "secret" }), { error: "bad_payload", status: 400 });
});

test("workspace webhooks verify HMAC, reject tampering and stale timestamps without downgrading", () => {
  const headers = new Headers({ "x-meetstream-timestamp": new Date().toISOString(), "x-meetstream-signature": `sha256=${hmacHex("signing-secret", EVENT)}` });
  const config = { webhookSecret: "signing-secret", callbackSecret: "secret" };
  assert.ok("eventId" in meetstreamEvent(EVENT, headers, CALLBACK, config));
  assert.deepEqual(meetstreamEvent(`${EVENT} `, headers, CALLBACK, config), { error: "bad_signature", status: 401 });
  headers.set("x-meetstream-timestamp", new Date(Date.now() - 600_000).toISOString());
  assert.deepEqual(meetstreamEvent(EVENT, headers, CALLBACK, config), { error: "bad_signature", status: 401 });
});

const exitEvent = (fields: Record<string, unknown>) => JSON.stringify({
  bot_id: UUID, timestamp: "2026-09-27T00:35:18Z", custom_attributes: { session_id: "session-one", private: "discard" }, ...fields,
});
function verified(raw: string, headers = new Headers(), config: { callbackSecret?: string; webhookSecret?: string } = { callbackSecret: "secret" }) {
  const event = meetstreamEvent(raw, headers, CALLBACK, config);
  assert.ok("eventId" in event);
  return event as Extract<typeof event, { eventId: string }>;
}

test("a leave or failure keeps MeetStream's status and a short, scrubbed reason; other events keep only the bot id", () => {
  const stopped = verified(exitEvent({
    bot_event: "bot.stopped", event: "bot.stopped", bot_status: "Stopped", status_code: 200,
    message: `Bot left https://zoom.us/j/123?pwd=zoom-passcode after  voice inactivity; contact ops@example.com zoom.us/j/456?pwd=other ${"x".repeat(400)}`,
  }));
  const { message, ...rest } = stopped.payload.data;
  assert.deepEqual(rest, { bot_id: UUID, bot_status: "Stopped", status_code: 200 });
  assert.ok(message?.startsWith("Bot left [link] after voice inactivity; contact [email] [link] x"), message);
  assert.equal(message?.length, 200);
  assert.doesNotMatch(JSON.stringify(stopped.payload), /pwd|passcode|ops@|zoom\.us|private|discard/);
  assert.deepEqual(stopped.exit, { failed: false, session_id: "session-one" });

  for (const [fields, failed] of [
    [{ bot_event: "bot.leaving", bot_status: "Leaving" }, false],
    [{ bot_event: "bot.done", bot_status: "Done" }, false],
    [{ bot_event: "bot.error", bot_status: "Error", message: "Bot crashed" }, true],
    [{ bot_event: "bot.denied" }, true],
    // A status event reporting one of mapMeetstreamBot's failed statuses.
    [{ event: "bot.status_change", bot_status: "NotAllowed" }, true],
  ] as const) {
    assert.equal(verified(exitEvent(fields)).exit?.failed, failed, JSON.stringify(fields));
  }
  assert.equal(verified(exitEvent({ bot_event: "bot.done", status_code: "507" })).payload.data.status_code, 507);

  const admitted = verified(exitEvent({ bot_event: "bot.inmeeting", bot_status: "InMeeting", status_code: 200, message: "Bot joined" }));
  assert.deepEqual(admitted.payload.data, { bot_id: UUID });
  assert.equal(admitted.exit, null);
  // Values that are not a status, a code or text are dropped rather than stored.
  const odd = verified(exitEvent({ bot_event: "bot.stopped", bot_status: "<script>alert(1)</script>", status_code: 1.5, message: "   " }));
  assert.deepEqual(odd.payload.data, { bot_id: UUID });
});

test("a signed leave names its session from Wiss's custom attribute for the log, never for the binding", () => {
  for (const [attributes, named] of [[{ session_id: "session-one" }, "session-one"], [{ session_id: "../other" }, null], ["session-one", null]] as const) {
    const raw = JSON.stringify({ bot_event: "bot.stopped", bot_id: UUID, bot_status: "Stopped", custom_attributes: attributes });
    const headers = new Headers({ "x-meetstream-timestamp": new Date().toISOString(), "x-meetstream-signature": `sha256=${hmacHex("signing-secret", raw)}` });
    const event = verified(raw, headers, { webhookSecret: "signing-secret" });
    assert.equal(event.payload.session_id, null);
    assert.deepEqual(event.exit, { failed: false, session_id: named });
  }
});

test("each platform gets a lobby wait and a bot name MeetStream accepts", async () => {
  const teams = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_YWJjZGVm%40thread.v2/0?context=%7b%22Tid%22%3a%2200000000-0000-0000-0000-000000000000%22%7d";
  // Google Meet: "waiting_room_timeout for GMeet must not exceed 600 seconds" (2026-10-12).
  await withFetch([CREATED], async (mock) => {
    await bot().dispatch(INPUT);
    const body = jsonBody(mock.calls[0]);
    assert.equal((body.automatic_leave as { waiting_room_timeout: number }).waiting_room_timeout, 600);
    assert.equal(body.bot_name, "Wiss Notetaker (recording)", "Meet keeps the configured name");
  });
  // Teams: the configured 900 s wait, and no brackets in the name (refused with 400).
  await withFetch([{ ...CREATED, response: { status: 201, json: { bot_id: UUID, meeting_url: teams } } }], async (mock) => {
    await bot().dispatch({ ...INPUT, joinUrl: teams });
    const body = jsonBody(mock.calls[0]);
    assert.equal((body.automatic_leave as { waiting_room_timeout: number }).waiting_room_timeout, 900);
    assert.equal(body.bot_name, "Wiss Notetaker - recording");
  });
  assert.equal(meetstreamBotName("Wiss (recording) ✓ #1", "teams"), "Wiss - recording 1");
  assert.equal(meetstreamBotName("Wiss Notetaker (recording)", "zoom"), "Wiss Notetaker (recording)");
});
