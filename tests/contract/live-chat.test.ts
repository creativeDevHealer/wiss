import "./env/openai-luna";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { answerInSession } from "../../src/lib/server/retrieval";
import { rememberBrowserSegments } from "../../src/lib/server/live-preview";
import { ProblemError } from "../../src/lib/server/problem";
import { sha256 } from "../../src/lib/server/crypto";
import { jsonBody, withFetch, type RecordedCall, type RecordedResponse } from "./harness";

const USER = "01M4X1D5RZDAYEF6FCGC30ZP01";
const WORKSPACE = "01M4X1D5RZDAYEF6FCGC30ZP02";
const SESSION = "01M4X1D5RZDAYEF6FCGC30ZP03";
const FINAL = "01M4X1D5RZDAYEF6FCGC30ZP04";
const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const liveKey = (id: string) => `Z${sha256(`${SESSION}:${id}`).slice(0, 25).toUpperCase()}`;
const segment = (id = "first", text = "Dana will send the proposal on Monday.", start = 0) =>
  ({ id, start_ms: start, end_ms: start + 1000, speaker: "WRONGLY ATTRIBUTED PERSON", text });

function state() {
  return {
    session: { id: SESSION, workspace_id: WORKSPACE, title: "Launch", status: "capturing", source: "bot",
      language: "en", external_bot_id: "meetstream:live-chat:meet:abc-defg-hij", live_transcript_enabled: true,
      happened: new Date("2026-10-17T09:00:00Z"), started_at: new Date("2026-10-17T09:00:00Z") },
    visible: true, view: "full" as string | null, live: [segment()],
    final: [] as { id: string; session_id: string; seq: number; start_ms: number; speaker: string; text: string }[],
    liveReads: 0,
  };
}

async function withDb(s: ReturnType<typeof state>, run: () => Promise<void>) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const original = { ...pools };
  const unexpected: string[] = [];
  const pool = { async connect() { return { release() {}, async query(sql: string, params: unknown[] = []) {
    let rows: unknown[] = [];
    if (/^(begin|commit|rollback)/i.test(sql) || sql.includes("set_config")) return { rows, rowCount: 0 };
    if (sql.includes(" as level from app.sessions")) rows = s.view ? [{ level: s.view }] : [];
    else if (sql.includes("from app.sessions")) {
      assert.deepEqual(params, [SESSION]); rows = s.visible ? [s.session] : [];
    } else if (sql.includes("from app.utterances")) {
      assert.deepEqual(params, [SESSION, WORKSPACE]); rows = s.final;
    } else if (sql.includes("from app.summaries")) rows = [];
    else if (sql.includes("from app.live_transcript_segments")) {
      assert.deepEqual(params, [SESSION, WORKSPACE, "live-chat", 100000]);
      s.liveReads++; rows = [...s.live].reverse();
    } else if (sql.includes("from app.embeddings") && sql.includes("source = 'kb_chunk'")) {
      assert.deepEqual(params, [WORKSPACE]); rows = [];
    } else { unexpected.push(sql); throw new Error(`Unexpected SQL: ${sql}`); }
    return { rows, rowCount: rows.length };
  } }; } } as unknown as Pool;
  pools.api = pools.service = pool;
  try { await run(); } finally { Object.assign(pools, original); assert.deepEqual(unexpected, []); }
}

const ask = (options: Partial<Parameters<typeof answerInSession>[0]> = {}) => answerInSession({
  userId: USER, workspaceId: WORKSPACE, sessionId: SESSION, question: "Who sends the proposal?", intent: "answer", ...options,
});
function response(id: string, text = "Dana will send the proposal."): RecordedResponse {
  return { json: { choices: [{ message: { content: JSON.stringify({ found: true, answer: text, citations: [id] }) } }], usage: {} } };
}
function prompt(call: RecordedCall): string { return jsonBody<{ messages: { content: string }[] }>(call).messages[0].content; }

test("live answers use scoped server captions, with provisional citations and no speaker guesses", async () => {
  const s = state();
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("first")) }], async mock => {
    const answer = await ask();
    assert.equal(answer.found, true);
    assert.equal(answer.provisional, true);
    assert.match(answer.promptVersion, /\+live$/);
    assert.deepEqual(answer.citations, [{ session_id: SESSION, utterance_id: "first", start_ms: 0, quote: s.live[0].text, source: "live" }]);
    assert.match(prompt(mock.calls[0]), /PROVISIONAL live transcript/);
    assert.match(prompt(mock.calls[0]), /Dana will send the proposal on Monday/);
    assert.doesNotMatch(prompt(mock.calls[0]), /WRONGLY ATTRIBUTED PERSON/);
  }));
});

test("each question reads corrected captions; final transcript replaces live context automatically", async () => {
  const s = state();
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: call => {
    const text = prompt(call);
    return response(s.final.length ? FINAL : liveKey("first"), text.includes("Tuesday") ? "Tuesday" : "Monday");
  } }], async mock => {
    await ask();
    s.live[0].text = "Dana will send the proposal on Tuesday.";
    assert.equal((await ask()).answer, "Tuesday");
    assert.doesNotMatch(prompt(mock.calls[1]), /Monday/);
    s.session.status = "summarising";
    s.final = [{ id: FINAL, session_id: SESSION, seq: 0, start_ms: 100, speaker: "Dana", text: "The final deadline is Tuesday." }];
    const answer = await ask();
    assert.equal(answer.provisional, undefined);
    assert.equal(answer.citations[0].utterance_id, FINAL);
    assert.doesNotMatch(answer.promptVersion, /\+live/);
    assert.doesNotMatch(prompt(mock.calls[2]), /PROVISIONAL|Unverified speaker/);
    assert.equal(s.liveReads, 2);
  }));
});

test("live Q&A remains available while the recording is saved and transcribed", async () => {
  const s = state();
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("first")) }], async () => {
    for (const status of ["capturing", "captured", "transcribing"]) {
      s.session.status = status;
      assert.equal((await ask()).provisional, true);
    }
  }));
});

test("transcript-level shared readers can ask; summary-only, revoked and missing access cannot", async () => {
  const s = state(); s.view = "transcript";
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("first")) }], async mock => {
    assert.equal((await ask({ workspaceId: "01M4X1D5RZDAYEF6FCGC30ZP09" })).found, true);
    s.view = "summary";
    await assert.rejects(ask(), (e: unknown) => e instanceof ProblemError && e.status === 403);
    s.view = null;
    await assert.rejects(ask(), (e: unknown) => e instanceof ProblemError && e.status === 404);
    s.visible = false;
    await assert.rejects(ask(), (e: unknown) => e instanceof ProblemError && e.status === 404);
    assert.equal(s.liveReads, 1); assert.equal(mock.calls.length, 1);
  }));
});

test("empty or finished-without-transcript sessions never invent answers from stale live data", async () => {
  const s = state(); s.live = [];
  await withDb(s, () => withFetch([], async () => {
    assert.equal((await ask()).found, false);
    s.live = [segment()];
    for (const status of ["ready", "cancelled", "deleted"]) {
      s.session.status = status;
      assert.equal((await ask()).found, false);
    }
    assert.equal(s.liveReads, 1);
  }));
});

test("Q&A retains earlier passages beyond the rolling live-caption window", async () => {
  const s = state(); s.live = [segment(), ...Array.from({ length: 550 }, (_, i) => segment(`later-${i}`, "Other discussion.", (i + 1) * 1000))];
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("first")) }], async mock => {
    const answer = await ask();
    assert.equal(answer.citations[0].utterance_id, "first");
    assert.match(prompt(mock.calls[0]), /Dana will send the proposal on Monday/);
  }));
});

test("long live meetings retrieve bounded passages without querying the final transcript index", async () => {
  const s = state(); s.live = [segment(), ...Array.from({ length: 1000 }, (_, i) => segment(`later-${i}`, "Unrelated discussion. ".repeat(15), (i + 1) * 1000))];
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("first")) }], async mock => {
    assert.equal((await ask()).found, true);
    const text = prompt(mock.calls[0]);
    assert.match(text, /selected passages from the live transcript/);
    assert.match(text, /Dana will send the proposal/);
    assert.ok(text.length < 70000);
  }));
});

test("streamed live replies retain validated citations and reject invented ids", async () => {
  const s = state(); let permitted = true;
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: () => ({ chunks: [
    `data: ${JSON.stringify({ choices: [{ delta: { content: `Dana sends it. [${permitted ? liveKey("first") : FINAL}]` } }] })}\n\n`,
    "data: [DONE]\n\n",
  ] }) }], async () => {
    let streamed = "";
    const answer = await ask({ onDelta: text => { streamed += text; } });
    assert.equal(answer.provisional, true); assert.equal(answer.citations[0].utterance_id, "first");
    assert.match(streamed, /Dana sends/);
    permitted = false;
    assert.equal((await ask({ onDelta: () => {} })).found, false);
  }));
});

test("browser meetings use the authorized server-side caption cache", async () => {
  const s = state(); s.session.source = "browser";
  rememberBrowserSegments(SESSION, [segment("browser-one")]);
  await withDb(s, () => withFetch([{ method: "POST", url: ENDPOINT, response: response(liveKey("browser-one")) }], async () => {
    assert.equal((await ask()).citations[0].utterance_id, "browser-one");
    assert.equal(s.liveReads, 0);
  }));
});
