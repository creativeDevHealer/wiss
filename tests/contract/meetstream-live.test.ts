import "./env/meetstream-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Db } from "../../src/lib/server/db";
import type { SessionRow } from "../../src/lib/server/sessions";
import { hmacHex } from "../../src/lib/server/crypto";
import { meetstreamLiveToken, parseMeetstreamLive, verifyMeetstreamLive, type MeetstreamLivePhrase } from "../../src/lib/server/adapters/meetstream-live";
import { POST_meetstreamTranscript } from "../../src/lib/server/api/meetstream-live";
import { readLiveSegments, readLiveSnapshot, storeLivePhrase } from "../../src/lib/server/live-transcripts";

const SESSION = "01H00000000000000000000003";
const SECRET = "test-callback-secret";
const BOT = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const URL_BASE = `https://wiss.example.com/api/v1/webhooks/meetstream/transcript?session_id=${SESSION}`;
const URL_SIGNED = `${URL_BASE}&token=${meetstreamLiveToken(SECRET, SESSION)}`;
const payload = {
  bot_id: BOT, speakerName: "Alice", timestamp: "2026-09-23T00:00:03.000000",
  new_text: "Hello everyone.", transcript: "Hello everyone.", utterance: "Hello everyone.",
  words: [{ start: 1.2, end: 2.9, word: "Hello", word_is_final: true }], end_of_turn: true,
};
const session = {
  id: SESSION, workspace_id: "workspace", owner_user_id: "owner", language: "en",
  status: "capturing", live_transcript_enabled: true, external_bot_id: `meetstream:${BOT}:meet:abc-defg-hij`,
  created_at: new Date("2026-09-23T00:00:00Z"), started_at: new Date("2026-09-23T00:00:00Z"),
} as SessionRow;
const phrase = () => {
  const p = parseMeetstreamLive(payload);
  assert.equal(typeof p, "object");
  return p as MeetstreamLivePhrase;
};

test("live callback credentials are bound to their session and purpose", () => {
  assert.equal(verifyMeetstreamLive(new URL(URL_SIGNED), SECRET), SESSION);
  assert.equal(verifyMeetstreamLive(new URL(URL_BASE), SECRET), null);
  assert.equal(verifyMeetstreamLive(new URL(`${URL_BASE}&token=${hmacHex(SECRET, SESSION)}`), SECRET), null);
  const changed = new URL(URL_SIGNED); changed.searchParams.set("session_id", "01H00000000000000000000004");
  assert.equal(verifyMeetstreamLive(changed, SECRET), null);
});

test("final phrases retain names and millisecond timings; duplicates and corrections share a key", () => {
  const a = phrase();
  assert.equal(a.startMs, 1200); assert.equal(a.endMs, 2900); assert.equal(a.speaker, "Alice");
  assert.equal(a.key, phrase().key);
  const corrected = parseMeetstreamLive({ ...payload, utterance: "Hello, everyone!" }) as MeetstreamLivePhrase;
  assert.equal(corrected.key, a.key);
});

test("interim words and empty phrases are ignored, malformed or excessive input is rejected", () => {
  assert.equal(parseMeetstreamLive({ ...payload, utterance: "", end_of_turn: false, words: [{ word_is_final: false }] }), "ignored");
  assert.equal(parseMeetstreamLive({ ...payload, utterance: "", new_text: "", transcript: "" }), "ignored");
  for (const input of [null, [], {}, { ...payload, bot_id: "../x" }, { ...payload, utterance: "x".repeat(16001) }, { ...payload, words: Array(2001).fill({}) }]) {
    assert.equal(parseMeetstreamLive(input), "invalid");
  }
});

test("sentence events without word timings use the provider UTC timestamp", () => {
  const p = parseMeetstreamLive({ ...payload, words: [] }) as MeetstreamLivePhrase;
  assert.equal(p.startMs, null);
  assert.equal(p.atMs, Date.parse("2026-09-23T00:00:03Z"));
  assert.equal(parseMeetstreamLive({ ...payload, words: [], timestamp: "bad" }), "invalid");
});

test("end-of-turn events commit the full buffer, not only its last increment", () => {
  const p = parseMeetstreamLive({ ...payload, utterance: "", new_text: "everyone.", transcript: "Hello everyone." }) as MeetstreamLivePhrase;
  assert.equal(p.text, "Hello everyone.");
  const word = parseMeetstreamLive({ ...payload, utterance: "", end_of_turn: false, new_text: "everyone.", transcript: "Hello everyone." }) as MeetstreamLivePhrase;
  assert.equal(word.text, "everyone.");
});

function dbFor(row: SessionRow | null) {
  const writes: unknown[][] = [];
  const db = {
    async maybe(sql: string, params: unknown[]) { assert.match(sql, /id = \$1.*deleted_at is null/); assert.equal(params[0], SESSION); return row; },
    async query(sql: string, params: unknown[]) { assert.match(sql, /on conflict \(session_id, bot_id, event_key\) do update/); writes.push(params); return { rows: [], rowCount: 1 }; },
  } as unknown as Db;
  return { db, writes };
}

test("storage validates the session's bot binding, live mode and active state before any write", async () => {
  for (const row of [null, { ...session, live_transcript_enabled: false }, { ...session, status: "ready" as const }, { ...session, status: "cancelled" as const }, { ...session, external_bot_id: `meetstream:other:meet:abc-defg-hij` }, { ...session, external_bot_id: `vexa:${BOT}:meet:abc-defg-hij` }]) {
    const { db, writes } = dbFor(row);
    assert.equal(await storeLivePhrase(db, SESSION, phrase()), false); assert.equal(writes.length, 0);
  }
  const { db, writes } = dbFor(session);
  assert.equal(await storeLivePhrase(db, SESSION, phrase()), true);
  assert.deepEqual(writes[0].slice(0, 3), [SESSION, session.workspace_id, BOT]);
});

test("late phrases and revisions are returned as a scoped snapshot, not lost behind a time watermark", async () => {
  const db = { async query(sql: string, params: unknown[]) {
    assert.match(sql, /session_id = \$1 and workspace_id = \$2 and bot_id = \$3/);
    assert.deepEqual(params.slice(0, 3), [SESSION, session.workspace_id, BOT]);
    return { rows: [
      { id: "late", start_ms: 5000, end_ms: 6000, text: "Later", speaker: "Bob" },
      { id: "early", start_ms: 1000, end_ms: 2000, text: "Revised earlier phrase", speaker: "Alice" },
    ], rowCount: 2 };
  } } as unknown as Db;
  assert.deepEqual((await readLiveSegments(db, session)).map(s => s.id), ["early", "late"]);
  const snapshot = await readLiveSnapshot(db, session);
  assert.equal(snapshot.segments[0].speaker, "Alice");
  assert.equal(snapshot.startedAt, "2026-09-23T00:00:00.000Z");
});

test("live webhook refuses unauthenticated, oversized and malformed bodies without a database", async () => {
  const send = (url: string, body: string) => POST_meetstreamTranscript(new Request(url, { method: "POST", body }));
  assert.equal((await send(URL_BASE, JSON.stringify(payload))).status, 401);
  assert.equal((await send(URL_SIGNED, "x".repeat(128 * 1024 + 1))).status, 413);
  assert.equal((await send(URL_SIGNED, "invalid JSON")).status, 400);
  assert.equal((await send(URL_SIGNED, JSON.stringify({ ...payload, utterance: "", words: [], end_of_turn: false }))).status, 200);
});

test("authenticated webhook stores a phrase and rejects a different bot without logging content", async () => {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = pools.service;
  let inserts = 0;
  const client = { release() {}, async query(sql: string) {
    if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.startsWith("select * from app.sessions")) return { rows: [session], rowCount: 1 };
    if (sql.includes("insert into app.live_transcript_segments")) { inserts++; return { rows: [], rowCount: 1 }; }
    throw new Error("Unexpected database query");
  } };
  pools.service = { connect: async () => client } as unknown as Pool;
  try {
    for (const [bot_id, stored] of [[BOT, true], ["other", false]] as const) {
      const res = await POST_meetstreamTranscript(new Request(URL_SIGNED, { method: "POST", body: JSON.stringify({ ...payload, bot_id }) }));
      assert.equal(res.status, 200); assert.deepEqual(await res.json(), { received: true, stored });
    }
    assert.equal(inserts, 1);
  } finally { pools.service = before; }
});
