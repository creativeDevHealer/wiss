import "./env/transcribe-attribution";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { transcribeHandlers } from "../../src/lib/server/workers/transcribe";
import { QUEUES, type JobRow } from "../../src/lib/server/jobs";
import { withFetch } from "./harness";

const SESSION = "01H00000000000000000000001";
const WORKSPACE = "01H00000000000000000000002";
const OWNER = "01H00000000000000000000003";
const PARTICIPANT = "01H00000000000000000000004";

/** One second of silence followed by two seconds of audible signal, without a binary fixture. */
function audio(silent = false) {
  const rate = 16000;
  const samples = rate * 3;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  if (!silent) for (let i = rate; i < samples; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return wav;
}

test("silent recording cannot fall back to provider gibberish or consume transcription quota", async () => {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const original = { ...pools };
  let refused = false;
  const unexpected: string[] = [];
  const session = { id: SESSION, workspace_id: WORKSPACE, owner_user_id: OWNER, status: "transcribing", source: "bot", language: "he", media_key: "raw.wav", canonical_key: "audio.flac", provider_transcript_key: "provider.json", duration_seconds: 3, speaker_id: false, features: {}, auto_summarise: true };
  const pool = { async connect() { return {
    async query(sql: string, params: readonly unknown[] = []) {
      let rows: unknown[] = [];
      if (/^(begin|commit|rollback)/i.test(sql) || sql.includes("set_config")) { /* transaction */ }
      else if (sql.includes("select s.*, p.features")) rows = [session];
      else if (sql.includes("select w.name as workspace_name")) rows = [{ workspace_name: "Wiss", profile: null, owner: null }];
      else if (sql.includes("with prior as")) {
        assert.equal(params[0], SESSION);
        assert.equal(params[1], "media_empty");
        assert.match(String(params[2]), /near digital silence/);
        refused = true;
      } else { unexpected.push(sql); throw new Error("unexpected write or query"); }
      return { rows, rowCount: rows.length };
    }, release() {},
  }; } } as unknown as Pool;
  pools.api = pools.service = pool;
  try {
    await withFetch([
      { method: "GET", url: "https://storage.example.test/storage/v1/object/media-raw/provider.json", response: { json: { provider: "skribby", segments: [{ text: "he gibberish", start_ms: 0, end_ms: 3000, speaker: null }], participants: [{ name: "Test host" }] } } },
      { method: "GET", url: "https://storage.example.test/storage/v1/object/media-canonical/audio.flac", response: { body: audio(true) } },
    ], async (mock) => {
      const job: JobRow = { id: 1, queue: QUEUES.asrBatch, payload: { session_id: SESSION }, idempotency_key: "silence-test", attempts: 1, max_attempts: 3 };
      assert.deepEqual(await transcribeHandlers[QUEUES.asrBatch].run(job.payload, job), { failed: "media_empty" });
      assert.equal(mock.calls.length, 2, "no transcription-provider request");
      assert.equal(refused, true);
    });
  } finally { Object.assign(pools, original); assert.deepEqual(unexpected, []); }
});

for (const identify of [true, false]) {
  test(`batch worker removes silence text and ${identify ? "links the sole attendee to their account before summarisation" : "honours disabled speaker identification"}`, async () => {
    const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
    const original = { ...pools };
    const unexpected: string[] = [];
    let written = false;
    let participantWritten = false;
    let provenance: Record<string, unknown> = {};
    const queued: unknown[] = [];
    const session = { id: SESSION, workspace_id: WORKSPACE, owner_user_id: OWNER, status: "transcribing", source: "bot", language: "en", title: "Single attendee", media_key: "raw.wav", canonical_key: "audio.flac", provider_transcript_key: "provider.json", calendar_event_id: null, duration_seconds: 3, speaker_id: identify, features: {}, auto_summarise: true };
    function answer(sql: string, params: readonly unknown[]) {
      if (/^(begin|commit|rollback)/i.test(sql) || sql.includes("set_config") || sql.includes("pg_advisory_xact_lock")) return [];
      if (sql.includes("select s.*, p.features")) return [session];
      if (sql.includes("select w.name as workspace_name")) return [{ workspace_name: "Wiss", profile: null, owner: null }];
      if (sql.includes("from app.users u")) {
        assert.deepEqual(params, [WORKSPACE]);
        assert.match(sql, /accepted_at is not null and m.revoked_at is null/);
        return [{ id: OWNER, display_name: "Aiden Lee" }];
      }
      if (sql.includes("delete from app.utterances")) { assert.deepEqual(params, [SESSION, WORKSPACE]); return []; }
      if (sql.includes("select id from app.participants")) return [];
      if (sql.includes("insert into app.participants")) {
        assert.equal(params[2], "Aiden Lee");
        assert.equal(params[identify ? 6 : 5], OWNER);
        if (identify) assert.equal(params[3], "Aiden Lee");
        participantWritten = true;
        return [{ id: PARTICIPANT }];
      }
      if (sql.includes("insert into app.utterances")) {
        assert.ok(participantWritten);
        assert.deepEqual(params.slice(0, 2), [SESSION, WORKSPACE]);
        assert.deepEqual(params[3], [identify ? "Aiden Lee" : null]);
        assert.deepEqual(params[4], [identify ? PARTICIPANT : null]);
        assert.deepEqual(params[7], ["I will do it. I promise."]);
        written = true;
        return [];
      }
      if (sql.includes("update app.sessions")) {
        if (sql.includes("transcript_provenance")) {
          assert.equal(params[2], identify);
          provenance = JSON.parse(params[3] as string);
        }
        return [{ ...session, status: params[2] }];
      }
      if (sql.includes("insert into jobs.queue")) {
        assert.ok(written, "speaker links must be persisted before the summariser is queued");
        queued.push(params[0]);
        return [{ id: 1 }];
      }
      if (sql.includes("from app.quota_ledger")) return [{ kind: "consume", seconds: 3, period: "2026-09-01" }];
      throw new Error(`Unexpected query: ${sql}`);
    }
    const pool = { async connect() { return {
      async query(sql: string, params: readonly unknown[] = []) {
        try { const rows = answer(sql, params); return { rows, rowCount: rows.length }; }
        catch (err) { unexpected.push(sql); throw err; }
      }, release() {},
    }; } } as unknown as Pool;
    pools.api = pools.service = pool;
    try {
      await withFetch([
        { method: "GET", url: "https://storage.example.test/storage/v1/object/media-raw/provider.json", response: { json: { provider: "meetstream", segments: [], participants: [{ name: "Aiden Lee", email: null }] } } },
        { method: "GET", url: "https://storage.example.test/storage/v1/object/media-canonical/audio.flac", response: { body: audio() } },
        { method: "POST", url: "https://api.openai.com/v1/audio/transcriptions", response: { json: { language: "english", duration: 3, segments: [
          { start: 0, end: 0.6, text: "Microsoft Word 97-2003 Document MSWordDoc Word.Document.8", avg_logprob: -0.1 },
          { start: 1.2, end: 2.5, text: "I will do it. I promise.", avg_logprob: -0.1 },
        ] } } },
      ], async () => {
        const job: JobRow = { id: 1, queue: QUEUES.asrBatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
        const result = await transcribeHandlers[QUEUES.asrBatch].run(job.payload, job);
        assert.deepEqual(result, { utterances: 1, diarized: identify, model: "openai/whisper-1", source: "asr", duration_seconds: 3 });
        assert.equal(provenance.silence_segments_removed, 1);
        assert.equal(provenance.speaker_attribution, identify ? "single_provider_participant" : "none");
        assert.deepEqual(queued, [QUEUES.summarise, QUEUES.embed]);
      });
    } finally { Object.assign(pools, original); assert.deepEqual(unexpected, []); }
  });
}
