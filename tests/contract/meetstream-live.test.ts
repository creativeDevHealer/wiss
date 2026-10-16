import "./env/meetstream-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Db } from "../../src/lib/server/db";
import type { SessionRow } from "../../src/lib/server/sessions";
import { hmacHex } from "../../src/lib/server/crypto";
import { meetstreamEventsToken, meetstreamLiveToken, parseMeetstreamLive, parseMeetstreamRealtimeEvent, verifyMeetstreamLive, type MeetstreamLivePhrase } from "../../src/lib/server/adapters/meetstream-live";
import { looksLikeBot } from "../../src/lib/server/adapters/attendee";
import { POST_meetstreamEvents, POST_meetstreamTranscript } from "../../src/lib/server/api/meetstream-live";
import { readLiveFeed, readLiveSegments, readLiveSnapshot, storeLivePhrase } from "../../src/lib/server/live-transcripts";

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

test("a provider correction replaces speaker and timing even when the words are unchanged", async () => {
  let stored: unknown[] = [];
  const db = {
    async maybe() { return session; },
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /speaker = excluded.speaker/);
      assert.match(sql, /start_ms = excluded.start_ms, end_ms = excluded.end_ms/);
      assert.match(sql, /is distinct from \(excluded.text, excluded.speaker, excluded.start_ms, excluded.end_ms\)/);
      stored = params;
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Db;
  const corrected = { ...phrase(), speaker: "Bob", endMs: 3100 };
  assert.equal(await storeLivePhrase(db, SESSION, corrected), true);
  assert.equal(stored[6], "Bob");
  assert.equal(stored[5], 3100);
});

test("live feed totals cover the full meeting and refresh corrections outside the preview window", async () => {
  const history = Array.from({ length: 520 }, (_, i) => ({
    id: String(i), start_ms: i * 1000, end_ms: (i + 1) * 1000,
    text: i === 0 ? "Ready?" : "Yes.", speaker: i === 0 ? "Alice" : "Bob",
  }));
  const db = { async query(sql: string, params: unknown[]) {
    assert.match(sql, /session_id = \$1 and workspace_id = \$2 and bot_id = \$3/);
    assert.deepEqual(params.slice(0, 3), [SESSION, session.workspace_id, BOT]);
    const count = params[3] === null ? history.length : Number(params[3]);
    return { rows: history.slice(-count).reverse(), rowCount: count };
  } } as unknown as Db;
  const first = await readLiveFeed(db, session, true);
  assert.equal(first.segments.length, 400);
  assert.equal(first.segments[0].id, "120");
  assert.equal(first.insights?.speakers.length, 2);
  assert.equal(first.insights?.questions, 1);
  assert.equal(first.insights?.speakers.reduce((ms, s) => ms + s.talkMs, 0), 520_000);
  history[0] = { ...history[0], speaker: "Bob", text: "Ready." };
  const corrected = await readLiveFeed(db, session, true);
  assert.equal(corrected.insights?.speakers.length, 1);
  assert.equal(corrected.insights?.questions, 0);
  assert.equal(corrected.insights?.longestMonologue?.durationMs, 520_000);
  assert.deepEqual((await readLiveFeed(db, session, true)).insights?.speakers, corrected.insights?.speakers, "reloading recovers full totals");
  assert.equal((await readLiveFeed(db, session, false)).insights, undefined);
  for (const marker of ["leave_requested_at", "provider_completed_at"] as const) {
    const saving = { ...session, [marker]: new Date(new Date(session.started_at!).getTime() + 600_000) };
    const feed = await readLiveFeed(db, saving, true);
    assert.equal(feed.insights?.running, false, "saving is not live capture");
    assert.equal(feed.insights?.elapsedMs, 600_000, "storage time is excluded");
    assert.equal((await readLiveFeed(db, saving, true)).insights?.elapsedMs, 600_000);
  }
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

// ---------------------------------------------------------------------------
// Realtime participant events (recording_config.realtime_endpoints)
// ---------------------------------------------------------------------------
const EVENTS_BASE = `https://wiss.example.com/api/v1/webhooks/meetstream/events?session_id=${SESSION}`;
const EVENTS_SIGNED = `${EVENTS_BASE}&token=${meetstreamEventsToken(SECRET, SESSION)}`;
const joined = { event: "participant_events.join", bot_id: BOT, participant: { id: "p-7", name: "Dana Levi" }, timestamp: "2026-10-12T09:00:05Z" };

test("participant events are read in their usual spellings, keyed without names, and the bot is told apart", () => {
  const join = parseMeetstreamRealtimeEvent(joined, looksLikeBot);
  const leave = parseMeetstreamRealtimeEvent({ bot_event: "participant_events.leave", bot_id: BOT, data: { participantId: "p-7", displayName: "Dana Levi" } }, looksLikeBot);
  assert.ok(typeof join === "object" && typeof leave === "object");
  assert.deepEqual([join.kind, join.isBot, join.atMs], ["join", false, Date.parse("2026-10-12T09:00:05Z")]);
  assert.equal(leave.kind, "leave");
  assert.equal(join.participant, leave.participant, "a join and a leave by the same person pair up");
  assert.equal(JSON.stringify(join).includes("Dana"), false, "no name is kept");
  const chat = parseMeetstreamRealtimeEvent({ event: "participant_events.chat_message", bot_id: BOT, sender_name: "Wiss Notetaker (recording)", message: "private chat text" }, looksLikeBot);
  assert.ok(typeof chat === "object");
  assert.deepEqual([chat.kind, chat.isBot], ["chat", true]);
  assert.equal(JSON.stringify(chat).includes("private chat text"), false, "no chat text is kept");
  assert.ok(chat.keys.includes("message"), "field names are reported for the log");
});

test("bot lifecycle events are not participant events; events without a usable bot id are refused", () => {
  assert.equal(parseMeetstreamRealtimeEvent({ event: "bot.joining", bot_id: BOT }, looksLikeBot), "ignored");
  assert.equal(parseMeetstreamRealtimeEvent({ event: "participant_events.join" }, looksLikeBot), "invalid");
  assert.equal(parseMeetstreamRealtimeEvent({ event: "participant_events.join", bot_id: "../x" }, looksLikeBot), "invalid");
  assert.equal(parseMeetstreamRealtimeEvent([], looksLikeBot), "invalid");
});

test("the events webhook refuses unauthenticated, cross-purpose and malformed requests without a database", async () => {
  const send = (url: string, body: string) => POST_meetstreamEvents(new Request(url, { method: "POST", body }));
  assert.equal((await send(EVENTS_BASE, JSON.stringify(joined))).status, 401);
  // A live-transcript token does not open the events webhook.
  assert.equal((await send(`${EVENTS_BASE}&token=${meetstreamLiveToken(SECRET, SESSION)}`, JSON.stringify(joined))).status, 401);
  assert.equal((await send(EVENTS_SIGNED, "invalid JSON")).status, 400);
  assert.equal((await send(EVENTS_SIGNED, "x".repeat(64 * 1024 + 1))).status, 413);
  assert.equal((await send(EVENTS_SIGNED, JSON.stringify({ event: "bot.inmeeting", bot_id: BOT }))).status, 200);
});

test("an authenticated join is recorded and marks a person seen, only for the bot the session sent", async () => {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = pools.service;
  let inserts = 0;
  let seen = 0;
  const client = { release() {}, async query(sql: string) {
    if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.startsWith("select external_bot_id from app.sessions")) return { rows: [{ external_bot_id: session.external_bot_id }], rowCount: 1 };
    if (sql.includes("insert into app.webhook_events")) { inserts++; return { rows: [{ id: String(inserts) }], rowCount: 1 }; }
    if (sql.includes("update app.sessions set humans_seen_at")) { seen++; return { rows: [], rowCount: 1 }; }
    throw new Error("Unexpected database query");
  } };
  pools.service = { connect: async () => client } as unknown as Pool;
  try {
    for (const body of [joined, { ...joined, bot_id: "another-bot" }, { ...joined, participant: { name: "Wiss Notetaker (recording)" } }]) {
      const res = await POST_meetstreamEvents(new Request(EVENTS_SIGNED, { method: "POST", body: JSON.stringify(body) }));
      assert.equal(res.status, 200);
    }
    assert.equal(inserts, 2, "the other bot's event is not recorded");
    assert.equal(seen, 1, "only a person, not this bot, counts as someone in the room");
  } finally { pools.service = before; }
});
