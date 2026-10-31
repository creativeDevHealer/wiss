import "./env/meetstream-bot";
import { processWhatsappJoinCommand } from "../../src/lib/server/whatsapp-join";
import { RECORDING_CONSENT_VERSION } from "../../src/lib/recording-consent";
import type { Db } from "../../src/lib/server/db";
import { env } from "../../src/lib/server/env";
import {dispatchReservationFixture} from "./dispatch-reservation-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Principal } from "../../src/lib/server/auth";
import { withUser } from "../../src/lib/server/db";
import { readOwnedSession, type SessionRow } from "../../src/lib/server/sessions";
import { ProblemError } from "../../src/lib/server/problem";
import { bot, botDisplayNameFor } from "../../src/lib/server/adapters/bot";
import { applyBotState, botJoinMessage, captureHandlers } from "../../src/lib/server/workers/capture";
import { policyFor, QUEUES, type JobRow } from "../../src/lib/server/jobs";
import { handleFeedback, handleHelpNow, handleInterim, handleMute, handleSpeaking, handleWindow, loadContext } from "../../src/lib/server/realtime/pipeline";
import { openAssistantStream } from "../../src/lib/server/realtime/sse";
import { getLiveNotes, updateLiveNotes } from "../../src/lib/server/realtime/live-notes";
import { llm, type LlmMessage } from "../../src/lib/server/adapters/llm";
import type { LiveNotesSnapshot } from "../../src/lib/live-notes";
import { jsonBody, withFetch } from "./harness";

const OWNER = "01H00000000000000000000001";
const OTHER = "01H00000000000000000000002";
const SESSION = "01H00000000000000000000003";
const WORKSPACE = "01H00000000000000000000004";
const BOT_ID = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const BOT_URL = `https://api.meetstream.ai/api/v1/bots/${BOT_ID}`;
const INVITE = `https://wiss.example.com/live/${SESSION}/float`;
const row: SessionRow & {
  plan_cap: number; features: Record<string, boolean>;
  recording_consent_accepted_at: Date | null; recording_consent_version: string | null;
} = {
  id: SESSION, owner_user_id: OWNER, workspace_id: WORKSPACE, status: "joining",
  source: "bot", language: "en", title: "Private meeting", assistant_enabled: true,
  live_transcript_enabled: false,
  external_bot_id: `meetstream:${BOT_ID}:meet:abc-defg-hij`,
  plan_cap: 3600, features: { assistant: true, live_interim: true, video: true },
  // The owner accepted the current recording consent; dispatch refuses without it.
  recording_consent_accepted_at: new Date(), recording_consent_version: RECORDING_CONSENT_VERSION,
  platform: "meet", failure_code: null, failure_detail: null, scheduled_at: null,
  started_at: null, ended_at: null, duration_seconds: null, billable_seconds: null,
  has_video: false, media_key: null, media_bytes: null, media_sha256: null,
  canonical_key: null, playback_key: null, join_url: "https://meet.google.com/abc-defg-hij",
  folder_id: null, calendar_event_id: null, summary_stale: false,
  status_changed_at: new Date(), created_at: new Date(), assistant_override: null,
  sweep_count: 0, diarized: null, transcript_provenance: null, provider_transcript_key: null,
  delayed_at: null, chunk_mime: null, chunks_signed: 0, chunk_count: null,
  last_chunk_at: null, provider_last_segment_at: null, provider_last_segment_end_ms: null,
  leave_requested_at: null, provider_completed_at: null,
};
const principal = (userId: string, role: Principal["role"] = "member"): Principal => ({
  userId, workspaceId: WORKSPACE, role, email: "test@example.com", planCode: "pro", aal: "aal1", mfaEnabled: false,
});

/** Real repository functions, with both pg pools replaced so tests never touch a database. */
async function withDatabase(answer: (sql: string, params: readonly unknown[]) => unknown[], run: () => Promise<void>) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const unexpected: string[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          try {
            const rows = dispatchReservationFixture(sql) ?? answer(sql, params);
            return { rows, rowCount: rows.length };
          } catch (err) {
            unexpected.push(sql);
            throw err;
          }
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try { await run(); } finally {
    Object.assign(pools, before);
    assert.deepEqual(unexpected, [], "unexpected database operations");
  }
}

/** Structured log lines, from both streams. */
function captureLogs(t: TestContext): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  const keep = (line: unknown) => {
    try { lines.push(JSON.parse(String(line))); } catch { /* not a structured line */ }
  };
  t.mock.method(console, "log", keep);
  t.mock.method(console, "error", keep);
  return lines;
}
const announcementLogs = (lines: Record<string, unknown>[]) => lines.filter(line => String(line.msg).startsWith("bot join announcement"));

const notFound = (err: unknown) => err instanceof ProblemError && err.status === 404;
/**
 * Refused: not found, or — for someone who can read the meeting anyway — told
 * it is the owner's (403 not_owner). Either way nothing of the assistant loads.
 */
const refused = (err: unknown) =>
  notFound(err) || (err instanceof ProblemError && err.status === 403 && err.meta?.code === "not_owner");
const message = (overrides: Partial<Parameters<typeof botJoinMessage>[0]> = {}) => botJoinMessage({
  sessionId: SESSION, language: "en", assistantEnabled: true, ownerName: "Adir Cohen",
  appUrl: "https://wiss.example.com", ...overrides,
});

const scanJob: JobRow = { id: 2, queue: QUEUES.captureScan, payload: {}, idempotency_key: "scan-test", attempts: 1, max_attempts: 3 };
const runScan = () => captureHandlers[QUEUES.captureScan].run(scanJob.payload, scanJob);

test("capture scans never treat an empty or stalled transcript as an empty room", async (t) => {
  const externalBotId = "vexa:4211:google_meet:abc-defg-hij";
  const adapter = bot(externalBotId);
  assert.equal(adapter.supportsLiveTranscript, true, "exercise the former application silence timer");
  t.mock.method(adapter, "status", async () => ({ state: "capturing" }));
  t.mock.method(adapter, "transcript", async () => ({ segments: [], startedAt: null, endedAt: null }));
  const leave = t.mock.method(adapter, "leave", async () => {});

  for (const quietMinutes of [6, 31]) {
    for (const lastSegmentAt of [null, new Date(Date.now() - quietMinutes * 60_000)]) {
      await withDatabase((sql) => {
        if (sql.startsWith("select s.*, p.max_session_seconds")) return [{
          ...row, external_bot_id: externalBotId, status: "capturing",
          started_at: new Date(Date.now() - 35 * 60_000),
          provider_last_segment_at: lastSegmentAt, provider_last_segment_end_ms: 0,
        }];
        throw new Error(`Unexpected query: ${sql}`);
      }, async () => {
        await withFetch([], async () => {
          assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing`] });
        });
      });
    }
  }
  assert.equal(leave.mock.callCount(), 0);
});

test("an unavailable live transcript does not trigger a leave", async (t) => {
  const externalBotId = "vexa:4211:google_meet:abc-defg-hij";
  const adapter = bot(externalBotId);
  t.mock.method(adapter, "status", async () => ({ state: "capturing" }));
  t.mock.method(adapter, "transcript", async () => { throw new Error("Provider unavailable"); });
  const leave = t.mock.method(adapter, "leave", async () => {});
  await withDatabase((sql) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{
      ...row, external_bot_id: externalBotId, status: "capturing", started_at: new Date(Date.now() - 35 * 60_000),
    }];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([], async () => {
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing`] });
    });
  });
  assert.equal(leave.mock.callCount(), 0);
});

test("MeetStream capture scans do not request a silence-based leave", async () => {
  await withDatabase((sql) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{
      ...row, status: "capturing", started_at: new Date(Date.now() - 35 * 60_000),
    }];
    if (sql.startsWith("delete from jobs.queue") || sql.startsWith("update app.sessions set humans_seen_at")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([{
      method: "GET", url: `${BOT_URL}/detail`,
      response: { json: { bot_details: { BotID: BOT_ID, Status: "Recording" } } },
    }, {
      method: "GET", url: `${BOT_URL}/get_participants`,
      response: { json: [{ fullName: "Wiss Notetaker (recording)", status: "active" }, { fullName: "Alice", status: "active" }] },
    }], async (mock) => {
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing`] });
      assert.deepEqual(mock.calls.map((call) => call.url), [`${BOT_URL}/detail`, `${BOT_URL}/get_participants`], "no remove_bot or transcript request");
    });
  });
});

const BOT_ENTRY = { fullName: "Wiss Notetaker (recording)", status: "active" };
const participants = (json: unknown[]) => ({ method: "GET" as const, url: `${BOT_URL}/get_participants`, response: { json } });
const recording = { method: "GET" as const, url: `${BOT_URL}/detail`, response: { json: { bot_details: { BotID: BOT_ID, Status: "Recording" } } } };
const emptyCheckJob: JobRow = { id: 3, queue: QUEUES.captureEmptyCheck, payload: { session_id: SESSION, humans: 1 }, idempotency_key: "empty-test", attempts: 1, max_attempts: 3 };
const runEmptyCheck = (payload: Record<string, unknown> = emptyCheckJob.payload) => captureHandlers[QUEUES.captureEmptyCheck].run(payload, { ...emptyCheckJob, payload });

test("a scan that finds the bot alone schedules a delayed re-check instead of leaving at once", async () => {
  const enqueued: unknown[][] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "capturing", started_at: new Date(Date.now() - 10 * 60_000) }];
    if (sql.startsWith("insert into jobs.queue")) { enqueued.push([...params]); return []; }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    // Google Meet removed the only person for inactivity; the bot stayed.
    await withFetch([recording, participants([BOT_ENTRY, { fullName: "Alice", status: "left" }])], async (mock) => {
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing:alone`] });
      assert.ok(!mock.calls.some((call) => call.url.endsWith("/remove_bot")), "the leave waits for the re-check");
    });
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0][0], QUEUES.captureEmptyCheck);
  assert.deepEqual(JSON.parse(String(enqueued[0][1])), { session_id: SESSION, humans: 1 });
  assert.equal(enqueued[0][3], 120, "BOT_EMPTY_LEAVE_SECONDS");
});

test("seeing a person cancels a pending re-check and records the sighting", async () => {
  const writes: [string, unknown[]][] = [];
  const started = new Date(Date.now() - 10 * 60_000);
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "capturing", started_at: started }];
    if (sql.startsWith("delete from jobs.queue") || sql.startsWith("update app.sessions set humans_seen_at")) {
      writes.push([sql.slice(0, 20), [...params]]);
      return [];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([recording, participants([BOT_ENTRY, { fullName: "Alice", status: "active" }])], async () => {
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing`] });
    });
  });
  assert.deepEqual(writes, [
    ["delete from jobs.que", [QUEUES.captureEmptyCheck, SESSION]],
    ["update app.sessions ", [SESSION, started]],
  ]);
});

test("a provider that drops people who left still gets an empty room noticed", async () => {
  const started = new Date(Date.now() - 10 * 60_000);
  for (const [seenAt, alone] of [
    [new Date(Date.now() - 2 * 60_000), true],
    // Seen by an earlier bot for this session, before this capture began.
    [new Date(started.getTime() - 60_000), false],
    [null, false],
  ] as const) {
    let enqueued = 0;
    await withDatabase((sql) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "capturing", started_at: started, humans_seen_at: seenAt }];
      if (sql.startsWith("insert into jobs.queue")) { enqueued++; return []; }
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      for (const list of [[BOT_ENTRY], []]) {
        await withFetch([recording, participants(list)], async () => {
          assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:${alone ? "capturing:alone" : "capturing"}`] });
        });
      }
    });
    assert.equal(enqueued, alone ? 2 : 0, String(seenAt));
  }
});

test("a bot early to its meeting is not an empty room", async () => {
  await withDatabase((sql) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "capturing", started_at: new Date(Date.now() - 2 * 60_000) }];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    for (const list of [[BOT_ENTRY], []]) {
      await withFetch([recording, participants(list)], async () => {
        assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:capturing`] });
      });
    }
  });
});

test("the re-check removes a bot still alone, and spares one someone rejoined", async () => {
  let leaveRequested = 0;
  const answer = (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith("select * from app.sessions where id = $1")) {
      assert.deepEqual(params, [SESSION]);
      return [{ ...row, status: "capturing", started_at: new Date(Date.now() - 10 * 60_000) }];
    }
    if (sql.startsWith("update app.sessions set leave_requested_at")) { leaveRequested++; return []; }
    if (sql.startsWith("delete from jobs.queue") || sql.startsWith("update app.sessions set humans_seen_at")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  };
  await withDatabase(answer, async () => {
    await withFetch([recording, participants([BOT_ENTRY, { fullName: "Alice", status: "active" }])], async (mock) => {
      assert.deepEqual(await runEmptyCheck(), { skipped: "not_alone" });
      assert.ok(!mock.calls.some((call) => call.url.endsWith("/remove_bot")));
    });
    // Alice came back and left again during the wait: a fresh wait, not a leave.
    await withFetch([recording, participants([BOT_ENTRY, { fullName: "Alice", status: "left" }, { fullName: "Alice", status: "left" }])], async (mock) => {
      assert.deepEqual(await runEmptyCheck(), { skipped: "changed" });
      assert.ok(!mock.calls.some((call) => call.url.endsWith("/remove_bot")));
    });
    await withFetch([
      recording,
      participants([BOT_ENTRY, { fullName: "Alice", status: "left" }]),
      { method: "GET", url: `${BOT_URL}/remove_bot`, response: { json: { success: true } } },
    ], async (mock) => {
      assert.deepEqual(await runEmptyCheck(), { outcome: "leaving:everyone_left" });
      assert.equal(mock.calls.filter((call) => call.url.endsWith("/remove_bot")).length, 1);
    });
  });
  assert.equal(leaveRequested, 1);
});

test("the re-check leaves a bot the provider has already stopped alone", async () => {
  for (const [provider_completed_at, status] of [[new Date(), "Recording"], [null, "Leaving"], [null, "Stopped"]] as const) {
    await withDatabase((sql) => {
      if (sql.startsWith("select * from app.sessions where id = $1")) return [{ ...row, status: "capturing", started_at: new Date(Date.now() - 10 * 60_000), provider_completed_at }];
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      await withFetch([{ method: "GET", url: `${BOT_URL}/detail`, response: { json: { bot_details: { BotID: BOT_ID, Status: status } } } }], async (mock) => {
        const result = (await runEmptyCheck()) as { skipped?: string };
        assert.ok(result.skipped === "leaving" || result.skipped === "not_capturing", JSON.stringify(result));
        assert.ok(!mock.calls.some((call) => /get_participants|remove_bot/.test(call.url)));
      });
    });
  }
});

test("the re-check does nothing once the meeting has moved on", async () => {
  await withDatabase((sql) => {
    if (sql.startsWith("select * from app.sessions where id = $1")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([], async (mock) => {
      assert.deepEqual(await runEmptyCheck(), { skipped: "not_capturing" });
      assert.equal(mock.calls.length, 0);
    });
  });
});

test("capture scans still enforce the plan cap once and wait for a requested leave", async () => {
  let leaveRequestedAt: Date | null = null;
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{
      ...row, status: "capturing", started_at: new Date(Date.now() - 61 * 60_000),
      leave_requested_at: leaveRequestedAt,
    }];
    if (sql.startsWith("update app.sessions set leave_requested_at")) {
      assert.deepEqual(params, [SESSION]);
      leaveRequestedAt = new Date();
      return [];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([
      { method: "GET", url: `${BOT_URL}/detail`, response: { json: { bot_details: { BotID: BOT_ID, Status: "Recording" } } } },
      { method: "GET", url: `${BOT_URL}/remove_bot`, response: { json: { success: true } } },
    ], async (mock) => {
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:leaving:hard_cap`] });
      assert.deepEqual(await runScan(), { scanned: 1, results: [`${SESSION}:leaving`] });
      assert.equal(mock.calls.filter((call) => call.url.endsWith("/remove_bot")).length, 1);
    });
  });
});

test("the assistant name is personal and consistent in Hebrew and English accounts", () => {
  assert.equal(botDisplayNameFor(" Adir  Cohen "), "העוזר של Adir Cohen");
  assert.equal(botDisplayNameFor("אדיר כהן"), "העוזר של אדיר כהן");
  for (const name of [null, undefined, "  "]) assert.equal(botDisplayNameFor(name), "העוזר של Wiss");
});

test("admission posts only the assistant invitation and a destination without a bearer token", () => {
  const text = message()!;
  assert.equal(text, `Live assistant for Adir Cohen (account owner only): ${INVITE}`);
  assert.equal(message({ language: "he" }), `העוזר בזמן אמת של Adir Cohen (גישה אישית בלבד): ${INVITE}`);
  const url = new URL(text.match(/https:\/\/\S+/)![0]);
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
});

test("a local, malformed or credential-bearing app URL is never posted in meeting chat", () => {
  for (const appUrl of ["http://localhost:3000", "not-a-url", "https://user:secret@wiss.example.com"]) {
    assert.equal(message({ appUrl }), null);
  }
});

test("dispatch preserves the owner-only invitation and respects the plan's video entitlement", async () => {
  const job: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
  for (const video of [true, false]) {
    await withDatabase((sql, params) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{
        ...row, status: "dispatching", owner_display_name: "Adir Cohen", features: { ...row.features, video },
      }];
      if (sql.includes("select u.ui_locale, p.features, u.display_name from app.users")) {
        assert.deepEqual(params, [OWNER, row.workspace_id]);
        return [{ ui_locale: "en", display_name: "Adir Cohen", features: { assistant: true } }];
      }
      if (sql.startsWith("update app.sessions")) return [{ ...row, status: "joining" }];
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      await withFetch([
        { method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 201, json: { bot_id: BOT_ID, meeting_url: row.join_url } } },
      ], async (mock) => {
        await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
        const body = jsonBody(mock.calls[0]);
        assert.equal(body.bot_name, "העוזר של Adir Cohen");
        assert.equal(body.bot_message, `Live assistant for Adir Cohen (account owner only): ${INVITE}`);
        assert.equal(body.video_required, video);
        assert.equal(mock.calls.length, 1);
      });
    });
  }
});

test("the meeting chat message is in the owner's interface language, Hebrew by default", async () => {
  const job: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
  // The session's transcript language is English (row.language); the owner reads Hebrew.
  for (const [locale, expected] of [["he", "העוזר בזמן אמת של Adir Cohen"], [null, "העוזר בזמן אמת של Adir Cohen"], ["en", "Live assistant for Adir Cohen"]] as const) {
    await withDatabase((sql, params) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching" }];
      if (sql.includes("select u.ui_locale, p.features, u.display_name from app.users")) {
        assert.deepEqual(params, [OWNER, row.workspace_id]);
        return [{ announce: null, ui_locale: locale, display_name: "Adir Cohen", features: { assistant: true } }];
      }
      if (sql.startsWith("update app.sessions")) return [{ ...row, status: "joining" }];
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      await withFetch([
        { method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 201, json: { bot_id: BOT_ID, meeting_url: row.join_url } } },
      ], async (mock) => {
        await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
        const text = String(jsonBody(mock.calls[0]).bot_message);
        assert.ok(text.includes(expected), `${locale}: ${text}`);
        assert.ok(text.includes(INVITE), "the assistant link is always there");
      });
    });
  }
});

test("a rejected live configuration still transitions to joining with the live feed disabled", async () => {
  const job: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
  let joined = false;
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching" }];
    if (sql.includes("select u.ui_locale, p.features, u.display_name from app.users")) return [{ announce: true, ui_locale: "en", display_name: "Adir Cohen", features: { assistant: true } }];
    if (sql.startsWith("update app.sessions")) {
      assert.deepEqual(params, [SESSION, ["dispatching"], "joining", row.external_bot_id, false]);
      assert.match(sql, /live_transcript_enabled = \$5/);
      joined = true;
      return [{ ...row, status: "joining", live_transcript_enabled: false }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([
      { method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: [
        { status: 400, json: { message: "Unsupported or unconfigured provider deepgram_streaming" } },
        { status: 201, json: { bot_id: BOT_ID, meeting_url: row.join_url } },
      ] },
    ], async (mock) => {
      const result = await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
      assert.deepEqual(result, { external_bot_id: row.external_bot_id, adopted: false });
      assert.equal(mock.calls.length, 2);
      const fallback = jsonBody(mock.calls[1]);
      assert.ok(String(fallback.bot_message).includes(INVITE));
      assert.equal(fallback.bot_message, `Live assistant for Adir Cohen (account owner only): ${INVITE}`);
      assert.equal(fallback.live_transcription_required, undefined);
      assert.equal(fallback.video_required, true);
    });
  });
  assert.equal(joined, true);
});

test("native join messages schedule one delayed check atomically with admission", async () => {
  let status = row.status;
  let queued = 0;
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions")) {
      if (!(params[1] as string[]).includes(status)) return [];
      status = params[2] as SessionRow["status"];
      return [{ ...row, status }];
    }
    if (sql.startsWith("insert into jobs.queue")) {
      assert.equal(status, "capturing");
      assert.equal(params[0], QUEUES.captureAnnounce);
      assert.deepEqual(JSON.parse(String(params[1])), { session_id: SESSION, workspace_id: WORKSPACE });
      assert.equal(params[3], 20);
      assert.equal(params[4], policyFor(QUEUES.captureAnnounce).maxAttempts);
      queued++;
      return [{}];
    }
    if (sql.includes("from app.users u")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([], async (mock) => {
      await applyBotState(row, { state: "capturing", joinMessageConfigured: true });
      await applyBotState(row, { state: "capturing", joinMessageConfigured: true });
      // The cover went out with create_bot; admission sends nothing to MeetStream.
      assert.equal(mock.calls.length, 0);
      assert.equal(queued, 1);
    });
  });
});

test("bots without a native message also wait for chat readiness after admission", async () => {
  let status = row.status;
  let queued = 0;
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions")) {
      if (!(params[1] as string[]).includes(status)) return [];
      status = params[2] as SessionRow["status"];
      return [{ ...row, status }];
    }
    if (sql.startsWith("insert into jobs.queue")) {
      assert.equal(params[0], QUEUES.captureAnnounce);
      queued++;
      return [{}];
    }
    if (sql.includes("from app.users u")) return [];
    if (sql.includes("select u.ui_locale, p.features, u.display_name from app.users")) return [{ announce: true, ui_locale: "en", display_name: "Adir Cohen", features: { assistant: true } }];
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([], async (mock) => {
      await applyBotState(row, { state: "joining" });
      await applyBotState(row, { state: "waiting_room" });
      assert.equal(mock.calls.length, 0);
      assert.equal(queued, 0);
      await applyBotState({ ...row, status }, { state: "capturing" });
      await applyBotState(row, { state: "capturing" });
      await applyBotState({ ...row, status }, { state: "capturing" });
      assert.equal(mock.calls.filter(call => call.url.endsWith("/send_message")).length, 0);
      assert.equal(queued, 1);
    });
  });
});

test("a native message from a provider without a chat log is trusted at admission, and the outcome logged", async (t) => {
  const logs = captureLogs(t);
  const recorder = { ...row, external_bot_id: `browser:${SESSION}:meet:abc-defg-hij` };
  assert.equal(bot(recorder.external_bot_id).hasChatMessage, undefined);
  let status = recorder.status;
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions")) {
      if (!(params[1] as string[]).includes(status)) return [];
      status = params[2] as SessionRow["status"];
      return [{ ...recorder, status }];
    }
    if (sql.includes("from app.users u")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  }, () => withFetch([], async () => {
    assert.equal(await applyBotState(recorder, { state: "capturing", joinMessageConfigured: true }), "capturing");
    assert.equal(await applyBotState(recorder, { state: "capturing", joinMessageConfigured: true }), "capturing");
  }));
  assert.deepEqual(announcementLogs(logs).map(line => [line.msg, line.session_id, line.announcement]), [
    ["bot join announcement", SESSION, "native_assumed"],
  ]);
});

const announcementJob: JobRow = {
  id: 2, queue: QUEUES.captureAnnounce, payload: { session_id: SESSION, workspace_id: WORKSPACE },
  idempotency_key: "announcement", attempts: 1, max_attempts: 4,
};
const runAnnouncement = () => captureHandlers[QUEUES.captureAnnounce].run(announcementJob.payload, announcementJob);
const activeBot = { method: "GET", url: `${BOT_URL}/detail`, response: { json: { bot_details: {
  BotID: BOT_ID, Status: "Recording", BotMessage: message(),
} } } };
function announcementRows(sql: string, params: readonly unknown[]) {
  if (sql.startsWith("select * from app.sessions")) {
    assert.match(sql, /workspace_id = \$2 and deleted_at is null/);
    assert.deepEqual(params, [SESSION, WORKSPACE]);
    return [{ ...row, status: "capturing" }];
  }
  if (sql.includes("select u.ui_locale, p.features, u.display_name from app.users")) return [{ announce: true, ui_locale: "en", display_name: "Adir Cohen", features: { assistant: true } }];
  throw new Error(`Unexpected query: ${sql}`);
}

test("a native assistant invitation observed in chat is never resent", async (t) => {
  const logs = captureLogs(t);
  await withDatabase(announcementRows, () => withFetch([
    activeBot,
    { method: "GET", url: `${BOT_URL}/get_chats`, response: { json: { chatMessages: [{ text: `Welcome!\n${INVITE}` }] } } },
  ], async mock => {
    assert.deepEqual(await runAnnouncement(), { announcement: "observed" });
    assert.equal(mock.calls.some(call => call.method === "POST"), false);
  }));
  assert.deepEqual(announcementLogs(logs).map(line => [line.level, line.session_id, line.announcement]), [["info", SESSION, "observed"]]);
});

test("a configured but absent native message falls back, and transient failures are retried", async (t) => {
  const logs = captureLogs(t);
  assert.equal(policyFor(QUEUES.captureAnnounce).maxAttempts, 8);
  assert.equal(policyFor(QUEUES.captureAnnounce).backoff(1), 45);
  assert.equal(captureHandlers[QUEUES.captureAnnounce].deadLetterCode, undefined, "chat failure cannot fail the recording");
  await withDatabase(announcementRows, () => withFetch([
    activeBot,
    { method: "GET", url: `${BOT_URL}/get_chats`, response: { json: { chatMessages: [] } } },
    { method: "POST", url: `${BOT_URL}/send_message`, response: [
      { status: 503, json: { error: "Delivery failed", detail: "timed out" } },
      { json: { status: "accepted", bot_id: BOT_ID, command: "sendmsg" } },
    ] },
  ], async mock => {
    await assert.rejects(runAnnouncement(), /announcement was not accepted \(meetstream; HTTP 503; delivery_timeout\)/);
    assert.deepEqual(await runAnnouncement(), { announcement: "accepted" });
    const sent = mock.calls.filter(call => call.url.endsWith("/send_message"));
    assert.equal(sent.length, 2);
    assert.ok(String(jsonBody(sent[1]).message).includes(INVITE));
  }));
  assert.deepEqual(announcementLogs(logs).map(line => [line.level, line.session_id, line.announcement, line.status, line.chat_history]), [
    ["warn", SESSION, "refused", 503, "missing"],
    ["info", SESSION, "accepted", 200, "missing"],
  ]);
});

test("a timeout followed by a visible invitation does not send a duplicate", async () => {
  await withDatabase(announcementRows, () => withFetch([
    activeBot,
    { method: "GET", url: `${BOT_URL}/get_chats`, response: [
      { json: { chatMessages: [] } },
      { json: { chatMessages: [{ text: message() }] } },
    ] },
    { method: "POST", url: `${BOT_URL}/send_message`, response: { timeout: true } },
  ], async mock => {
    await assert.rejects(runAnnouncement(), /announcement was not accepted/);
    assert.deepEqual(await runAnnouncement(), { announcement: "observed" });
    assert.equal(mock.calls.filter(call => call.method === "POST").length, 1);
  }));
});

test("unavailable chat history leaves a native invitation as the only message", async (t) => {
  const logs = captureLogs(t);
  // 202 is MeetStream's pending manifest while the meeting runs; the rest are refusals and a lost connection.
  for (const response of [{ status: 202, json: "Manifest is still being processed" }, { status: 404 }, { status: 503 }, { timeout: true as const }]) {
    await withDatabase(announcementRows, () => withFetch([
      activeBot,
      { method: "GET", url: `${BOT_URL}/get_chats`, response },
    ], async mock => {
      assert.deepEqual(await runAnnouncement(), { announcement: "native_assumed" });
      assert.equal(mock.calls.some(call => call.method === "POST"), false);
    }));
  }
  // The stored create_bot request is evidence of a native message too.
  await withDatabase(announcementRows, () => withFetch([
    { ...activeBot, response: { json: { bot_details: { BotID: BOT_ID, Status: "InMeeting", RequestPayload: JSON.stringify({ bot_message: message() }) } } } },
    { method: "GET", url: `${BOT_URL}/get_chats`, response: { status: 404 } },
  ], async mock => {
    assert.deepEqual(await runAnnouncement(), { announcement: "native_assumed" });
    assert.equal(mock.calls.some(call => call.method === "POST"), false);
  }));
  const lines = announcementLogs(logs);
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.deepEqual([line.level, line.session_id, line.provider, line.announcement], ["info", SESSION, "meetstream", "native_assumed"]);
  }
});

test("without a native message, unavailable chat history still sends the assistant link once", async (t) => {
  const logs = captureLogs(t);
  await withDatabase(announcementRows, () => withFetch([
    { ...activeBot, response: { json: { bot_details: { BotID: BOT_ID, Status: "Recording" } } } },
    { method: "GET", url: `${BOT_URL}/get_chats`, response: { status: 404 } },
    { method: "POST", url: `${BOT_URL}/send_message`, response: { json: { status: "accepted" } } },
  ], async mock => {
    assert.deepEqual(await runAnnouncement(), { announcement: "accepted" });
    const sent = mock.calls.filter(call => call.url.endsWith("/send_message"));
    assert.equal(sent.length, 1);
    assert.ok(String(jsonBody(sent[0]).message).includes(INVITE));
  }));
  assert.deepEqual(announcementLogs(logs).map(line => [line.session_id, line.announcement, line.status, line.chat_history]), [
    [SESSION, "accepted", 200, "unavailable"],
  ]);
});

test("announcement jobs stop when the session is gone, finished, or leaving", async () => {
  for (const session of [null, { ...row, status: "ready" }, { ...row, status: "capturing", leave_requested_at: new Date() }]) {
    await withDatabase(() => session ? [session] : [], () => withFetch([], async () => {
      assert.deepEqual(await runAnnouncement(), { skipped: "not_capturing" });
    }));
  }
  for (const Status of ["Leaving", "Done", "Denied"]) {
    await withDatabase(announcementRows, () => withFetch([
      { ...activeBot, response: { json: { bot_details: { BotID: BOT_ID, Status } } } },
    ], async () => assert.deepEqual(await runAnnouncement(), { skipped: "meeting_ended" })));
  }
});

test("permanent chat permission errors do not exhaust retries or change capture state", async (t) => {
  const logs = captureLogs(t);
  await withDatabase(announcementRows, () => withFetch([
    activeBot,
    { method: "GET", url: `${BOT_URL}/get_chats`, response: { json: { chatMessages: [] } } },
    { method: "POST", url: `${BOT_URL}/send_message`, response: { status: 403 } },
  ], async () => assert.deepEqual(await runAnnouncement(), {
    announcement: "failed", http_status: 403, failure_code: "provider_rejected",
  })));
  assert.deepEqual(announcementLogs(logs).map(line => [line.msg, line.session_id, line.announcement, line.status, line.failure_code]), [
    ["bot join announcement was not sent", SESSION, "refused", 403, "provider_rejected"],
  ]);
});

function assistantRows(sql: string) {
  if (sql.includes("from app.sessions")) return [{ ...row, status: "capturing", can_write: true, writable: true }];
  if (sql.includes("from app.assistant_profiles")) return [];
  if (sql.includes("from app.users")) return [{ display_name: "Owner" }];
  if (sql.startsWith("update app.suggestions")) return [{ id: "suggestion" }];
  throw new Error(`Unexpected query: ${sql}`);
}

test("automatic departure waits for media, then saves it and queues processing for audio and video bots", async () => {
  for (const [streaming, video] of [[false, false], [true, false], [false, true], [true, true]]) {
    const ext = video ? "mp4" : "wav";
    const mime = video ? "video/mp4" : "audio/wav";
    let audioReady = false;
    let saved = false;
    let transitioned = false;
    let jobs = 0;
    const session = { ...row, status: "capturing" as const, live_transcript_enabled: streaming };
    await withDatabase((sql, params) => {
      if (sql.includes("from app.live_transcript_segments")) return [];
      if (sql.startsWith("update app.sessions set provider_completed_at")) return [];
      if (sql.startsWith("update app.sessions set status")) {
        assert.equal(saved, true, "recording must be durable before capture finishes");
        assert.equal(params[0], SESSION);
        assert.equal(params[2], "captured");
        assert.ok(params.includes(`${WORKSPACE}/${SESSION}/capture.${ext}`));
        assert.equal(params[7], video, "has_video must reflect the saved media");
        transitioned = true;
        return [{ ...session, status: "captured" }];
      }
      if (sql.startsWith("insert into jobs.queue")) {
        assert.equal(transitioned, true);
        assert.equal(params[0], QUEUES.ingestFinalise);
        assert.deepEqual(JSON.parse(String(params[1])), { session_id: SESSION, workspace_id: WORKSPACE });
        jobs++;
        return [{}];
      }
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      await withFetch([
        { method: "GET", url: `${BOT_URL}/detail`, response: () => ({ json: { bot_details: {
          BotID: BOT_ID, Status: !audioReady ? "Stopped" : streaming ? "MediaProcessing" : "Done",
          RequestPayload: { video_required: video, recording_config: { transcript: { provider: streaming ? { deepgram_streaming: {} } : { meetstream: {} } } } },
        } } }) },
        { method: "GET", url: `${BOT_URL}/get_audio`, response: () => audioReady
          ? { json: { audio_url: "https://media.example.test/recording.wav" } } : { status: 202 } },
        { method: "GET", url: `${BOT_URL}/get_video`, response: () => audioReady
          ? { json: { video_url: "https://media.example.test/recording.mp4" } } : { status: 202 } },
        { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [] } } },
        { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
        { method: "GET", url: `https://media.example.test/recording.${ext}`, response: { body: Buffer.from("media-fixture"), headers: { "content-type": mime } } },
        { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/capture.${ext}`, response: call => {
          assert.equal(call.headers["content-type"], mime);
          saved = true;
          return { json: {} };
        } },
      ], async () => {
        assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "awaiting_recording:pending");
        assert.equal(jobs, 0);
        assert.equal(saved, false);
        audioReady = true;
        assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "captured");
        assert.equal(jobs, 1);
        await applyBotState({ ...session, status: "captured" }, { state: "done" });
        assert.equal(jobs, 1, "duplicate completion must not queue ingestion again");
      });
    });
  }
});

test("a recording the store refuses for size falls back to the provider's transcript instead of retrying forever", async () => {
  const session = { ...row, status: "capturing" as const, provider_completed_at: new Date(Date.now() - 5 * 60_000) };
  let provenance = "";
  let queued = 0;
  let uploads = 0;
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions set provider_transcript_key")) return [];
    if (sql.startsWith("update app.sessions set status")) {
      provenance = JSON.stringify(params);
      return [{ ...session, status: "captured" }];
    }
    if (sql.startsWith("insert into jobs.queue")) { queued++; return [{}]; }
    throw new Error(`Unexpected query: ${sql}`);
  }, async () => {
    await withFetch([
      { method: "GET", url: `${BOT_URL}/detail`, response: { json: { bot_details: { BotID: BOT_ID, Status: "Done", RequestPayload: { recording_config: { transcript: { provider: { meetstream: {} } } } } } } } },
      { method: "GET", url: `${BOT_URL}/get_audio`, response: { json: { audio_url: "https://media.example.test/recording.wav" } } },
      { method: "GET", url: "https://media.example.test/recording.wav", response: { body: Buffer.from("a-very-long-meeting"), headers: { "content-type": "audio/wav" } } },
      // Supabase's answer when an object exceeds the project's upload limit.
      { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/capture.wav`, response: () => {
        uploads++;
        return { status: 400, json: { statusCode: "413", error: "Payload too large", message: "The object exceeded the maximum allowed size" } };
      } },
      { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [{ transcript_id: "tr-1", status: "Success", created_at: "2026-09-26T10:00:00Z" }] } } },
      { method: "GET", url: "https://api.meetstream.ai/api/v1/transcript/tr-1/get_transcript", response: { json: [{ transcript: "Let's confirm the launch date.", start_time: 1, end_time: 3.5, speaker: "Alex" }] } },
      { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
      { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/provider-transcript.json`, response: { json: {} } },
    ], async () => {
      assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "captured:provider_transcript");
    });
  });
  assert.equal(uploads, 1, "tried once, not on every scan");
  assert.match(provenance, /recording_too_large/);
  assert.equal(queued, 1, "the transcript goes on to processing");
});

test("the storage layer names a size refusal apart from other failures", async () => {
  const { BUCKETS, putObject, ObjectTooLargeError } = await import("../../src/lib/server/storage");
  const url = `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/x.wav`;
  for (const [status, json, tooLarge] of [
    [400, { statusCode: "413", error: "Payload too large", message: "The object exceeded the maximum allowed size" }, true],
    [413, { error: "EntityTooLarge" }, true],
    [400, { statusCode: "400", error: "InvalidKey" }, false],
    [503, { error: "unavailable" }, false],
  ] as const) {
    await withFetch([{ method: "POST", url, response: { status, json } }], async () => {
      const err = await putObject(BUCKETS.raw, `${WORKSPACE}/x.wav`, Buffer.from("x"), "audio/wav").then(() => null, (e: unknown) => e);
      assert.ok(err instanceof Error);
      assert.equal(err instanceof ObjectTooLargeError, tooLarge, `${status} ${JSON.stringify(json)}`);
    });
  }
});

test("the owner can load the assistant and its live session", async () => {
  await withDatabase(assistantRows, async () => {
    const ctx = await loadContext(principal(OWNER), SESSION);
    assert.equal(ctx.canWrite, true);
    assert.equal(ctx.session.id, SESSION);
    assert.equal(ctx.entitled.assistant, true);
    assert.equal((await withUser(OWNER, db => readOwnedSession(db, SESSION, OWNER))).id, SESSION);
    assert.deepEqual(await handleMute(principal(OWNER), SESSION, false), { muted: false });
    assert.deepEqual(await handleFeedback(principal(OWNER), SESSION, "suggestion", 1), { ok: true });
  });
});

test("shared users and workspace admins cannot load somebody else's assistant or live transcript", async () => {
  await withDatabase(assistantRows, async () => {
    for (const role of ["viewer", "member", "admin"] as const) {
      await assert.rejects(loadContext(principal(OTHER, role), SESSION), refused);
      await assert.rejects(withUser(OTHER, db => readOwnedSession(db, SESSION, OTHER)), notFound);
    }
  });
});

test("an admin cannot bypass owner checks through SSE, feedback, mute, speech or generation", async () => {
  await withDatabase(assistantRows, async () => {
    await withFetch([], async () => {
      const admin = principal(OTHER, "admin");
      await assert.rejects(openAssistantStream(admin, SESSION, new Request(`https://wiss.example.com/api/v1/sessions/${SESSION}/assistant/stream`)), refused);
      await assert.rejects(handleFeedback(admin, SESSION, "suggestion", 1), refused);
      await assert.rejects(handleMute(admin, SESSION, true), refused);
      await assert.rejects(handleSpeaking(admin, SESSION, 1000), refused);
      await assert.rejects(handleWindow(admin, SESSION, { segments: [] }), refused);
      await assert.rejects(handleHelpNow(admin, SESSION, { segments: [] }), refused);
      await assert.rejects(handleInterim(admin, SESSION, { segments: [] }), refused);
      await assert.rejects(getLiveNotes(admin, SESSION), refused);
      await assert.rejects(updateLiveNotes(admin, SESSION, []), refused);
    });
  });
});

test("live drafts persist, deduplicate generation across tabs and recover from a failed update", async (t) => {
  let record: { notes: LiveNotesSnapshot | null; source_hashes: Record<string, string>; revision: number; updating: boolean } | null = null;
  let lease: string | null = null;
  const phrases = [{ id: "phrase-1", start_ms: 1000, end_ms: 4000, text: "Alice will send the proposal tomorrow.", speaker: "Bob" }];
  const content = { summary: "The proposal is due tomorrow.", key_points: ["Prepare the proposal."], decisions: [], action_items: [{ text: "Send the proposal.", owner: "Alice", due: "tomorrow" }], open_questions: [] };
  let pending: (() => void) | undefined;
  let fail = false;
  let invalid = false;
  const generation = t.mock.method(llm(), "structured", async (messages: LlmMessage[]) => {
    const input = JSON.parse(messages[1].content);
    assert.equal(input.transcript[0].speaker, undefined);
    assert.equal(input.transcript[0].text, phrases[0].text, "use the stored feed, not the caller's transcript");
    if (fail) throw new Error("Provider unavailable");
    if (invalid) return { value: { ...content, decisions: "invalid" }, model: "test", inputTokens: 0, outputTokens: 0 };
    await new Promise<void>(resolve => { pending = resolve; });
    return { value: content, model: "test", inputTokens: 0, outputTokens: 0 };
  });
  await withDatabase((sql, params) => {
    if (sql.includes("from app.live_notes")) return record ? [record] : [];
    if (sql.includes("from app.live_transcript_segments")) return [...phrases].reverse();
    if (sql.startsWith("insert into app.live_notes")) {
      if (record?.updating) return [];
      lease = String(params[2]);
      record ??= { notes: null, source_hashes: {}, revision: 0, updating: false };
      record.updating = true;
      assert.match(sql, /attempted_at < now\(\) - interval '30 seconds'/);
      assert.match(sql, /live_notes.revision = \$4/);
      return [{ session_id: SESSION }];
    }
    if (sql.startsWith("update app.live_notes set notes")) {
      assert.equal(params[1], lease);
      record!.notes = JSON.parse(String(params[2]));
      Object.assign(record!.source_hashes, JSON.parse(String(params[3])));
      record!.revision++;
      record!.updating = false;
      lease = null;
      return [];
    }
    if (sql.startsWith("update app.live_notes set lease_token")) {
      if (params[1] === lease) { record!.updating = false; lease = null; }
      return [];
    }
    return assistantRows(sql);
  }, async () => {
    assert.deepEqual(await getLiveNotes(principal(OWNER), SESSION), { notes: null, updating: false });
    const first = updateLiveNotes(principal(OWNER), SESSION, []);
    while (!pending) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await updateLiveNotes(principal(OWNER), SESSION, []), { notes: null, updating: true, pending: true });
    pending();
    const saved = await first;
    assert.equal(saved.notes?.revision, 1);
    assert.deepEqual((await getLiveNotes(principal(OWNER), SESSION)).notes, saved.notes, "reload restores the saved draft");
    await updateLiveNotes(principal(OWNER), SESSION, []);
    assert.equal(generation.mock.callCount(), 1, "unchanged speech skips the model");
    phrases[0].text = "Alice will not send the proposal tomorrow.";
    fail = true;
    await assert.rejects(updateLiveNotes(principal(OWNER), SESSION, []), /Provider unavailable/);
    assert.deepEqual(await getLiveNotes(principal(OWNER), SESSION), { notes: saved.notes, updating: false }, "failure retains the last draft and releases the lease");
    fail = false;
    invalid = true;
    await assert.rejects(updateLiveNotes(principal(OWNER), SESSION, []), /expected array/);
    assert.deepEqual(await getLiveNotes(principal(OWNER), SESSION), { notes: saved.notes, updating: false }, "malformed model output never replaces good notes");
  });
});

test("live draft generation respects entitlements and stops when recording ends", async () => {
  for (const overrides of [{ features: { live_interim: false } }, { status: "captured" }, { saving_recording: true }]) {
    await withDatabase(sql => sql.includes("from app.sessions") ? [{ ...row, status: "capturing", can_write: true, ...overrides }] : assistantRows(sql), async () => {
      await assert.rejects(updateLiveNotes(principal(OWNER), SESSION, []), err => err instanceof ProblemError && [402, 403, 409].includes(err.status));
    });
  }
});

test("a missing session and somebody else's session give the same not-found result", async () => {
  await withDatabase(() => [], async () => {
    await assert.rejects(loadContext(principal(OWNER), SESSION), notFound);
    await assert.rejects(withUser(OWNER, db => readOwnedSession(db, SESSION, OWNER)), notFound);
  });
});

test("the invitation stays readable where the chat drops line breaks: sentences and the link stay apart", () => {
  for (const language of ["en", "he"] as const) {
    // What Teams (through MeetStream) showed: the breaks removed, nothing put in their place.
    const flattened = message({ language })!.replace(/\n/g, "");
    assert.equal(/[.:][^\s]/.test(flattened.replace(/https:\/\/\S+/g, "")), false, `${language}: a sentence runs into the next`);
    assert.equal(flattened.match(/https:\/\/\S+/)![0], INVITE, `${language}: the link ends where it should`);
  }
});


test("dispatch sends a usable meeting page when the plan or session disables the assistant", async () => {
  const job: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "plan-link-test", attempts: 1, max_attempts: 3 };
  for (const [entitled, enabled] of [[false, true], [true, false], [false, false]]) {
    await withDatabase((sql) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching", assistant_enabled: enabled, features: { ...row.features, assistant: entitled } }];
      if (sql.includes("select u.ui_locale, p.features, u.display_name")) return [{ ui_locale: "he", display_name: "Adir Cohen", features: { assistant: entitled } }];
      if (sql.startsWith("update app.sessions")) return [{ ...row, status: "joining" }];
      throw new Error(`Unexpected query: ${sql}`);
    }, async () => {
      await withFetch([
        { method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 201, json: { bot_id: BOT_ID, meeting_url: row.join_url } } },
      ], async (mock) => {
        const result = await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
        assert.ok(result);
        const text = String(jsonBody(mock.calls[0]).bot_message);
        assert.match(text, /עמוד הפגישה של Adir Cohen/);
        assert.ok(text.endsWith(`/meetings/${SESSION}`));
        assert.ok(!text.includes("/live/"));
      });
    });
  }
});

test("WhatsApp replies respect both plan entitlement and a reused session's assistant setting", async (t) => {
  t.mock.getter(env, "authSecret", () => "test-phone-lookup-secret-not-production");
  for (const [entitled, enabled] of [[false, false], [false, true], [true, false], [true, true]]) {
    const db = {
      async query(sql: string) {
        if (sql.includes("select id, status, join_url")) return { rows: [{ id: SESSION, status: "capturing", join_url: row.join_url, assistant_enabled: enabled }], rowCount: 1 };
        if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
        throw new Error(`Unexpected query: ${sql}`);
      },
      async one(sql: string) {
        if (sql.includes("count(*)::int")) return { n: 1 };
        throw new Error(`Unexpected query: ${sql}`);
      },
      async maybe(sql: string) {
        if (sql.includes("app.whatsapp_join_bindings")) return { user_id: OWNER, workspace_id: WORKSPACE };
        if (sql.includes("p.max_session_seconds,p.features")) return { max_session_seconds: 3600, features: { assistant: entitled }, language: "he", verified: true, consent: RECORDING_CONSENT_VERSION, accepted: new Date() };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Db;
    const result = await processWhatsappJoinCommand(db, "test-event", "+972500000001", row.join_url!);
    const expectedPath = entitled && enabled ? `/live/${SESSION}/float` : `/meetings/${SESSION}`;
    assert.ok(result.reply.endsWith(`${env.appUrl}${expectedPath}`), result.reply);
    assert.ok(result.reply.includes(entitled && enabled ? "העוזר בזמן אמת" : "עמוד הפגישה"));
  }
});


test("meeting invitations normalize the owner's name and keep access owner-only", () => {
  assert.match(message({ language: "he", ownerName: "  אדיר\n  כהן " })!, /העוזר בזמן אמת של אדיר כהן \(גישה אישית בלבד\)/);
  assert.match(message({ ownerName: null })!, /Live assistant for the meeting owner/);
  assert.match(message({ language: "he", ownerName: " ", assistantEnabled: false })!, /עמוד הפגישה של בעל הפגישה/);
});
