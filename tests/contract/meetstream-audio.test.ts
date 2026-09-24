import "./env/meetstream-audio";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { bot } from "../../src/lib/server/adapters/bot";
import { meetstreamAudioBridgeToken } from "../../src/lib/server/adapters/meetstream-live";
import { POST_meetstreamAudio, pcm16Wave } from "../../src/lib/server/api/meetstream-audio";
import type { SessionRow } from "../../src/lib/server/sessions";
import { jsonBody, withFetch } from "./harness";

const SESSION = "01M35E3HG60SF00ZGATDHT82YQ";
const BOT = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const SECRET = "test-audio-bridge-secret-1234567890";
const HANDLE = `meetstream:${BOT}:meet:abc-defg-hij`;
const row = {
  id: SESSION, workspace_id: "workspace", owner_user_id: "owner", language: "he",
  status: "capturing", source: "bot", live_transcript_enabled: true,
  external_bot_id: HANDLE, created_at: new Date("2026-09-24T00:00:00Z"), started_at: new Date("2026-09-24T00:00:00Z"),
  deleted_at: null,
} as unknown as SessionRow;

function payload(overrides: Record<string, unknown> = {}) {
  return {
    bot_id: BOT,
    offset_ms: 8_000,
    pcm_base64: Buffer.alloc(96_000, 1).toString("base64"),
    speakers: [{ start_ms: 0, end_ms: 1_000, name: "Alice" }],
    ...overrides,
  };
}

function request(body: unknown, token = meetstreamAudioBridgeToken(SECRET, SESSION, "ingest")) {
  return new Request(`https://wiss.example.com/api/v1/webhooks/meetstream/audio?session_id=${SESSION}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("bridge dispatch keeps post-call transcription and signs a session-bound WSS URL", async () => {
  await withFetch([{ method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 201, json: { bot_id: BOT, meeting_url: "https://meet.google.com/abc-defg-hij" } } }], async mock => {
    const result = await bot().dispatch({
      sessionId: SESSION, joinUrl: "https://meet.google.com/abc-defg-hij", displayName: "Wiss", language: "he",
    });
    assert.deepEqual(result, { externalBotId: HANDLE, adopted: false, liveTranscriptEnabled: true });
    const body = jsonBody(mock.calls[0]);
    assert.equal(body.live_transcription_required, undefined);
    assert.deepEqual(body.recording_config, { transcript: { provider: { meetstream: { language: "he", translate: false } } } });
    const url = new URL((body.live_audio_required as { websocket_url: string }).websocket_url);
    assert.equal(url.protocol, "wss:");
    assert.equal(url.pathname, "/v1/meetstream/audio");
    assert.equal(url.searchParams.get("session_id"), SESSION);
    assert.equal(url.searchParams.get("token"), meetstreamAudioBridgeToken(SECRET, SESSION, "connect"));
  });
});

test("PCM is wrapped as a valid mono 48 kHz wave", () => {
  const pcm = Buffer.from([1, 2, 3, 4]);
  const wav = pcm16Wave(pcm);
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.subarray(8, 12).toString(), "WAVE");
  assert.equal(wav.readUInt32LE(24), 48_000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.deepEqual(wav.subarray(44), pcm);
});

test("signed audio is transcribed, speaker-attributed and stored on the session clock", async () => {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = pools.service;
  const inserts: unknown[][] = [];
  const client = {
    release() {},
    async query(sql: string, params: unknown[] = []) {
      if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
      if (sql.startsWith("select * from app.sessions")) return { rows: [row], rowCount: 1 };
      if (sql.includes("insert into app.live_transcript_segments")) { inserts.push(params); return { rows: [], rowCount: 1 }; }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  pools.service = { connect: async () => client } as unknown as Pool;
  try {
    await withFetch([{ method: "POST", url: "https://api.openai.com/v1/audio/transcriptions", response: { json: {
      task: "transcribe", language: "hebrew", duration: 1, text: "Hello", segments: [{
        id: 0, seek: 0, start: 0, end: 1, text: "Hello", tokens: [], temperature: 0,
        avg_logprob: -0.1, compression_ratio: 1, no_speech_prob: 0.01,
      }],
    } } }], async mock => {
      const response = await POST_meetstreamAudio(request(payload()));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, stored: 1 });
      assert.equal(mock.calls[0].form?.get("language"), "he");
      const file = mock.calls[0].form?.get("file");
      assert.ok(file && typeof file !== "string");
      assert.equal(file.type, "audio/wav");
    });
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0][2], BOT);
    assert.equal(inserts[0][4], 8_000);
    assert.equal(inserts[0][5], 9_000);
    assert.equal(inserts[0][6], "Alice");
    assert.equal(inserts[0][7], "Hello");
  } finally { pools.service = before; }
});

test("bad credentials and malformed audio are rejected before ASR", async () => {
  await withFetch([], async mock => {
    assert.equal((await POST_meetstreamAudio(request(payload(), "wrong"))).status, 401);
    assert.equal((await POST_meetstreamAudio(request(payload({ pcm_base64: "not base64" })))).status, 400);
    assert.equal(mock.calls.length, 0);
  });
});
