import "./env/browser-recorder";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bot, BotError } from "../../src/lib/server/adapters/bot";
import { capabilities } from "../../src/lib/server/env";
import { jsonBody, rejection, withFetch, type Route } from "./harness";

const ID = "01M35E3HG60SF00ZGATDHT82YQ";
const HANDLE = `browser:${ID}:meet:abc-defg-hij`;
const URL = `https://recorder.example.test/v1/bots/${ID}`;
const INPUT = { sessionId: ID, joinUrl: "https://meet.google.com/abc-defg-hij", displayName: "Wiss Notetaker (recording)", recordVideo: true, joinMessage: "Recording this meeting. Open the assistant: https://wiss.example/live/test/float" };
const JOB = { id: ID, state: "joining", captureMode: "browser_view", startedAt: null, endedAt: null, errorCode: null };
const response = (job = {}): Route => ({ method: "GET", url: URL, response: { json: { ...JOB, ...job } } });

test("browser recording is optional and stored MeetStream handles retain their provider", () => {
  assert.equal(bot().name, "browser-recorder");
  assert.equal(bot().supportsLiveTranscript, false);
  assert.equal(capabilities().bots, true);
  assert.equal(capabilities().botAnnouncements, true);
  assert.equal(capabilities().botWebhooks, false);
  assert.equal(bot("meetstream:old-bot:meet:abc-defg-hij").name, "meetstream");
});

test("stable session PUTs adopt retries, preserve the disclosure and gate video", async () => {
  for (const status of [200, 201]) for (const recordVideo of [true, false, undefined]) {
    await withFetch([{ method: "PUT", url: URL, response: { status, json: JOB } }], async mock => {
      const result = await bot().dispatch({ ...INPUT, recordVideo });
      assert.deepEqual(result, { externalBotId: HANDLE, adopted: status === 200, liveTranscriptEnabled: false });
      assert.equal(mock.calls[0].headers.authorization, "Bearer test-recorder-key");
      assert.ok(mock.calls[0].signal);
      assert.deepEqual(jsonBody(mock.calls[0]), { joinUrl: INPUT.joinUrl, displayName: INPUT.displayName, recordVideo: recordVideo === true, joinMessage: INPUT.joinMessage });
    });
  }
});

test("unsupported platforms and malformed session IDs never reach the recorder", async () => {
  await withFetch([], async () => {
    for (const input of [{ ...INPUT, joinUrl: "https://zoom.us/j/123456789" }, { ...INPUT, sessionId: "../secret" }]) assert.ok(await rejection(bot().dispatch(input)) instanceof BotError);
  });
});

test("capacity and network failures retry; refused credentials and conflicts do not", async () => {
  for (const status of [401, 403, 409, 429, 500]) {
    await withFetch([{ method: "PUT", url: URL, response: { status, text: "private echoed credentials" } }], async () => {
      const err = await rejection(bot().dispatch(INPUT));
      assert.ok(err instanceof BotError);
      assert.equal(err.retryable, status === 429 || status === 500);
      assert.doesNotMatch(err.message, /private echoed/);
    });
  }
});

test("admission, capturing, stop requests, processing, and rejection map distinctly", async () => {
  for (const [state, expected] of [["joining", "joining"], ["waiting_room", "waiting_room"], ["capturing", "capturing"], ["processing", "done"], ["done", "done"], ["failed", "failed"]]) {
    await withFetch([response({ state, stopRequested: true, joinMessageConfigured: true, errorCode: state === "failed" ? "not_admitted" : null })], async () => {
      const result = await bot().status(HANDLE);
      assert.equal(result.state, expected);
      if (result.state === "capturing") { assert.equal(result.ending, true); assert.equal(result.joinMessageConfigured, true); }
      if (result.state === "failed") assert.equal(result.code, "not_admitted");
    });
  }
});

test("wrong capture mode, session, and unknown state fail rather than claiming to record", async () => {
  for (const job of [{ captureMode: "composite" }, { id: "another-session" }, { state: "whatever" }]) {
    await withFetch([response(job)], async () => assert.ok(await rejection(bot().status(HANDLE)) instanceof BotError));
  }
});

test("pending media is not treated as absent; MP4 is downloaded unchanged", async () => {
  for (const [status, state] of [[202, "pending"], [410, "none"]] as const) {
    await withFetch([{ method: "GET", url: `${URL}/recording`, response: { status } }], async () => assert.equal((await bot().fetchRecording(HANDLE)).state, state));
  }
  await withFetch([{ method: "GET", url: `${URL}/recording`, response: { body: Buffer.from("mp4-fixture"), headers: { "content-type": "video/mp4" } } }], async () => {
    assert.deepEqual(await bot().fetchRecording(HANDLE), { state: "ready", body: Buffer.from("mp4-fixture"), mime: "video/mp4", recordingId: ID });
  });
  for (const response of [{ status: 401 }, { status: 404 }, { text: "proxy page", headers: { "content-type": "text/html" } }, { body: Buffer.alloc(0), headers: { "content-type": "video/mp4" } }]) {
    await withFetch([{ method: "GET", url: `${URL}/recording`, response }], async () => assert.ok(await rejection(bot().fetchRecording(HANDLE)) instanceof BotError));
  }
});

test("participants preserve observed names without inventing emails or speaker attribution", async () => {
  await withFetch([response({ participants: [{ id: "p1", name: "Aiden Lee" }] })], async () => {
    assert.deepEqual(await bot().participants(HANDLE), [{ name: "Aiden Lee", email: null, source: "participant", response: null }]);
    assert.deepEqual(await bot().transcript(HANDLE), { segments: [], startedAt: null, endedAt: null });
  });
});

test("stop and chat use authenticated job-scoped endpoints", async () => {
  await withFetch([
    { method: "POST", url: `${URL}/leave`, response: { json: JOB } },
    { method: "POST", url: `${URL}/announce`, response: { json: { sent: true } } },
  ], async mock => {
    await bot().leave(HANDLE);
    assert.deepEqual(await bot().announce(HANDLE, "recording"), { sent: true });
    assert.equal(jsonBody(mock.calls[1]).text, "recording");
  });
});
