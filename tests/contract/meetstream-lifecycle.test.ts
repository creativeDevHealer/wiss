import {dispatchReservationFixture} from "./dispatch-reservation-fixture";
import "./env/meetstream-bot";
import { RECORDING_CONSENT_VERSION } from "../../src/lib/recording-consent";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { LOBBY_SECONDS, type SessionRow } from "../../src/lib/server/sessions";
import { bot } from "../../src/lib/server/adapters/bot";
import { applyBotState, captureHandlers } from "../../src/lib/server/workers/capture";
import { lifecycleHandlers } from "../../src/lib/server/workers/lifecycle";
import { QUEUES, type JobRow } from "../../src/lib/server/jobs";
import { POST_botEvents } from "../../src/lib/server/api/webhooks";
import { hmacHex } from "../../src/lib/server/crypto";
import { env } from "../../src/lib/server/env";
import { withFetch, type RecordedResponse, type Route } from "./harness";

/**
 * The bot stays in the meeting: a provider error after admission keeps the
 * recording, the dwell sweep never fails a bot the provider is still letting
 * wait in the lobby, and every removal is logged with its reason.
 */

const OWNER = "01H00000000000000000000001";
const SESSION = "01H00000000000000000000003";
const WORKSPACE = "01H00000000000000000000004";
const BOT_ID = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const BOT_URL = `https://api.meetstream.ai/api/v1/bots/${BOT_ID}`;
type Row = SessionRow & { plan_cap: number; features: Record<string, boolean> | null 
  recording_consent_accepted_at: Date | null; recording_consent_version: string | null };
const row: Row = {
  id: SESSION, owner_user_id: OWNER, workspace_id: WORKSPACE, status: "joining",
  source: "bot", language: "en", title: "Private meeting", assistant_enabled: true,
  live_transcript_enabled: false,
  external_bot_id: `meetstream:${BOT_ID}:meet:abc-defg-hij`,
  plan_cap: 3600, features: { assistant: true },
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

/**
 * Both pg pools replaced, every statement recorded. A statement `answer` does
 * not name gets no rows: the quota, audit and notification writes around a
 * state change need nothing more here, and the assertions read `statements`.
 */
async function withDatabase(
  answer: (sql: string, params: readonly unknown[]) => unknown[] | undefined,
  run: (statements: string[]) => Promise<void>,
) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const statements: string[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          statements.push(sql);
          const rows = answer(sql, params) ?? dispatchReservationFixture(sql) ?? [];
          return { rows, rowCount: rows.length };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try { await run(statements); } finally { Object.assign(pools, before); }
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

const failed = (statements: string[]) => statements.some(sql => sql.startsWith("with prior as"));
const detail = (Status: string, response?: RecordedResponse): Route => ({
  method: "GET", url: `${BOT_URL}/detail`,
  response: response ?? { json: { bot_details: { BotID: BOT_ID, Status, RequestPayload: { recording_config: { transcript: { provider: { meetstream: {} } } } } } } },
});
const removed: Route = { method: "GET", url: `${BOT_URL}/remove_bot`, response: { json: { success: true } } };
/** What leave() checks first: a bot past scheduling is stopped with remove_bot, not the scheduler. */
const inLobbyDetail: Route = { method: "GET", url: `${BOT_URL}/detail`, response: { json: { bot_details: { BotID: BOT_ID, Status: "InWaitingRoom" } } } };

test("a provider error during capture waits out the recording grace window, then collects the recording instead of failing the meeting", async (t) => {
  const logs = captureLogs(t);
  const erroredNow = { ...row, status: "capturing" as const, started_at: new Date(Date.now() - 40 * 60_000) };
  // At the error, its media may still be in production: nothing is fetched,
  // nothing is failed or removed, and the grace window starts.
  await withDatabase(() => undefined, async (statements) => {
    await withFetch([detail("Error")], async (mock) => {
      const state = await bot().status(erroredNow.external_bot_id!);
      assert.equal(state.state, "failed");
      assert.equal(await applyBotState(erroredNow, state), "awaiting_recording:pending");
      assert.equal(mock.calls.some(call => /\/(get_audio|get_video|transcriptions|remove_bot)$/.test(call.url)), false);
    });
    assert.equal(failed(statements), false);
    assert.ok(statements.some(sql => sql.includes("set provider_completed_at = coalesce(provider_completed_at, now())")));
  });
  const session = { ...erroredNow, provider_completed_at: new Date(Date.now() - (env.botRecordingGraceSeconds + 60) * 1000) };
  let patch: readonly unknown[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions set status")) {
      patch = params;
      return [{ ...session, status: "captured" }];
    }
    return undefined;
  }, async (statements) => {
    await withFetch([
      detail("Error"),
      { method: "GET", url: `${BOT_URL}/get_audio`, response: { json: { audio_url: "https://media.example.test/partial.wav" } } },
      { method: "GET", url: "https://media.example.test/partial.wav", response: { body: Buffer.from("RIFF-partial"), headers: { "content-type": "audio/wav" } } },
      { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [] } } },
      { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
      { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/capture.wav`, response: { json: {} } },
    ], async (mock) => {
      const state = await bot().status(session.external_bot_id!);
      assert.equal(state.state, "failed");
      assert.equal(await applyBotState(session, state), "captured");
      assert.equal(mock.calls.some(call => call.url.endsWith("/remove_bot")), false, "the bot is not removed");
    });
    assert.equal(failed(statements), false, "the session is not failed");
    assert.ok(statements.some(sql => sql.startsWith("insert into jobs.queue")), "ingest is queued");
  });
  assert.equal(patch[2], "captured");
  assert.ok(patch.includes(`${WORKSPACE}/${SESSION}/capture.wav`));
  assert.deepEqual(patch[6], session.provider_completed_at, "capture ends when the provider completed, not when delayed media arrives");
  const warning = logs.find(line => line.msg === "bot failed during capture; keeping what it recorded");
  assert.deepEqual([warning?.level, warning?.session_id, warning?.code], ["warn", SESSION, "internal_error"]);
});

test("a bot refused during capture that recorded nothing fails with the provider's reason", async (t) => {
  const logs = captureLogs(t);
  const session = { ...row, status: "capturing" as const, started_at: new Date(Date.now() - 2 * 60_000) };
  let failure: readonly unknown[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("with prior as")) {
      failure = params;
      return [{ ...session, status: "failed", prior_status: "capturing" }];
    }
    return undefined;
  }, async () => {
    await withFetch([
      detail("RecordingPermissionDenied"),
      { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [] } } },
      { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
      removed,
    ], async (mock) => {
      assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "failed:not_admitted");
      assert.equal(mock.calls.some(call => call.url.endsWith("/get_audio")), false, "only an errored bot's media is looked for early");
    });
  });
  assert.deepEqual(failure.slice(0, 2), [SESSION, "not_admitted"]);
  assert.ok(logs.some(line => line.msg === "bot leave requested" && line.reason === "failed:not_admitted"));
});

test("a refusal before admission still fails the session, and the removal is logged", async (t) => {
  const logs = captureLogs(t);
  await withDatabase((sql) => sql.startsWith("with prior as") ? [{ ...row, status: "failed", prior_status: "waiting_room" }] : undefined, async (statements) => {
    await withFetch([inLobbyDetail, removed], async (mock) => {
      assert.equal(await applyBotState({ ...row, status: "waiting_room" }, { state: "failed", code: "not_admitted" }), "failed:not_admitted");
      assert.equal(mock.calls.filter(call => call.url.endsWith("/remove_bot")).length, 1);
    });
    assert.equal(failed(statements), true);
  });
  const leave = logs.find(line => line.msg === "bot leave requested");
  assert.deepEqual([leave?.level, leave?.session_id, leave?.reason], ["info", SESSION, "failed:not_admitted"]);
});

test("a late provider error for a meeting already collected changes nothing", async () => {
  for (const status of ["captured", "transcribing", "ready"] as const) {
    await withDatabase(() => undefined, async (statements) => {
      await withFetch([], async () => {
        assert.equal(await applyBotState({ ...row, status }, { state: "failed", code: "internal_error" }), status);
      });
      assert.deepEqual(statements, []);
    });
  }
});

const sweepJob: JobRow = { id: 4, queue: QUEUES.sessionSweep, payload: {}, idempotency_key: "sweep-test", attempts: 1, max_attempts: 3 };
const runSweep = () => lifecycleHandlers[QUEUES.sessionSweep].run(sweepJob.payload, sweepJob) as Promise<{ swept: string[] }>;
const lobby = (status: "joining" | "waiting_room", secondsAgo: number): Row =>
  ({ ...row, status, status_changed_at: new Date(Date.now() - secondsAgo * 1000) });
function sweepAnswer(session: Row) {
  return (sql: string, params: readonly unknown[]) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [session];
    if (sql.startsWith("update app.sessions set status")) return [{ ...session, status: params[2] }];
    if (sql.startsWith("with prior as")) return [{ ...session, status: "failed", prior_status: session.status }];
    return undefined;
  };
}

test("the sweep leaves a bot in the lobby alone while the provider may still let it wait", async () => {
  // Both were failed by the former limits (300 s joining, 900 s in the lobby).
  for (const session of [lobby("joining", 600), lobby("waiting_room", 960)]) {
    await withDatabase(sweepAnswer(session), async (statements) => {
      await withFetch([], async () => assert.deepEqual((await runSweep()).swept, []));
      assert.equal(failed(statements), false);
    });
  }
});

test("past the lobby limit, the sweep asks the provider and fails only a bot still not admitted", async (t) => {
  const logs = captureLogs(t);
  for (const [status, provider, expected, removal] of [
    ["joining", "InMeeting", "provider:capturing", false],
    ["waiting_room", "Recording", "provider:capturing", false],
    // Only now in the lobby: the provider's own wait starts, and so does ours.
    ["joining", "InWaitingRoom", "provider:waiting_room", false],
    ["waiting_room", "InWaitingRoom", "failed:not_admitted", true],
    ["joining", "Joining", "failed:join_timeout", true],
    ["joining", "Denied", "provider:failed:not_admitted", true],
  ] as const) {
    await withDatabase(sweepAnswer(lobby(status, LOBBY_SECONDS + 60)), async (statements) => {
      await withFetch([
        detail(provider), removed,
      ], async (mock) => {
        assert.deepEqual((await runSweep()).swept, [`${SESSION}:${expected}`], `${status} ${provider}`);
        assert.equal(mock.calls.some(call => call.url.endsWith("/remove_bot")), removal, `${status} ${provider}`);
      });
      assert.equal(failed(statements), removal, `${status} ${provider}`);
    });
  }
  const leaves = logs.filter(line => line.msg === "bot leave requested");
  assert.deepEqual(leaves.map(line => line.reason), ["failed:not_admitted", "failed:join_timeout", "failed:not_admitted"]);
  assert.ok(leaves.every(line => line.session_id === SESSION));
});

test("an unreachable provider postpones a lobby failure, but not past twice the limit", async (t) => {
  const logs = captureLogs(t);
  for (const [age, response, expected] of [
    [LOBBY_SECONDS + 60, { timeout: true }, "provider_unavailable"],
    [2 * LOBBY_SECONDS + 60, { timeout: true }, "failed:join_timeout"],
    // A bot the provider does not know is not coming back.
    [LOBBY_SECONDS + 60, { status: 404, json: { detail: "not found" } }, "failed:join_timeout"],
  ] as const) {
    await withDatabase(sweepAnswer(lobby("joining", age)), async () => {
      await withFetch([detail("Joining", response), removed], async () => {
        assert.deepEqual((await runSweep()).swept, [`${SESSION}:${expected}`]);
      });
    });
  }
  assert.equal(logs.filter(line => line.msg === "bot status unavailable at the lobby dwell limit").length, 1);
});

test("the sweep leaves a dispatch that is still retrying to its own job, but not past twice the limit", async () => {
  for (const [age, queued, expected] of [
    [200, true, null],
    // Formerly failed at 120 s, and the retry's late success then removed its bot.
    [360, true, "dispatch_pending"],
    [360, false, "failed:dispatch_timeout"],
    [660, true, "failed:dispatch_timeout"],
  ] as const) {
    const session: Row = { ...row, status: "dispatching", external_bot_id: null, status_changed_at: new Date(Date.now() - age * 1000) };
    await withDatabase((sql, params) => {
      if (sql.startsWith("select 1 from jobs.queue")) {
        assert.deepEqual(params, [QUEUES.captureDispatch, SESSION]);
        return queued ? [{}] : [];
      }
      return sweepAnswer(session)(sql, params);
    }, async (statements) => {
      await withFetch([], async () => {
        assert.deepEqual((await runSweep()).swept, expected ? [`${SESSION}:${expected}`] : [], `${age} s, queued ${queued}`);
      });
      assert.equal(failed(statements), expected?.startsWith("failed:") ?? false, `${age} s, queued ${queued}`);
    });
  }
});

test("a bot created for a session cancelled during dispatch is removed, and that is logged", async (t) => {
  const logs = captureLogs(t);
  const job: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
  await withDatabase((sql) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching", external_bot_id: null }];
    if (sql.includes("select ui_locale from app.users")) return [{ announce: true, ui_locale: "en" }];
    // The cancel won: the guarded dispatching -> joining transition matches nothing.
    return undefined;
  }, async () => {
    await withFetch([
      { method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 201, json: { bot_id: BOT_ID, meeting_url: row.join_url } } },
      inLobbyDetail,
      removed,
    ], async (mock) => {
      assert.deepEqual(await captureHandlers[QUEUES.captureDispatch].run(job.payload, job), { skipped: "cancelled_during_dispatch" });
      assert.equal(mock.calls.filter(call => call.url.endsWith("/remove_bot")).length, 1);
    });
  });
  const leave = logs.find(line => line.msg === "bot leave requested");
  assert.deepEqual([leave?.session_id, leave?.reason], [SESSION, "cancelled_during_dispatch"]);
});

const dispatchJob: JobRow = { id: 1, queue: QUEUES.captureDispatch, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 6 };

test("a permanent dispatch refusal is logged with its code and detail before the session fails", async (t) => {
  const logs = captureLogs(t);
  const refusals = () => logs.filter(line => line.msg === "bot dispatch refused");
  for (const [joinUrl, routes, code, detail] of [
    // Refused credentials: no retry can help.
    [row.join_url, [{ method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot", response: { status: 401, json: { detail: "Invalid token test-meetstream-key" } } }], "internal_error", "provider refused the credentials (401)"],
    // Not a meeting link: refused before any request.
    ["https://example.com/not-a-meeting", [], "platform_unsupported", "invalid meeting URL"],
    [null, [], "invalid_join_url", "bot session without a join url"],
  ] as const) {
    const before = refusals().length;
    let loggedFirst: boolean | null = null;
    await withDatabase((sql) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching", external_bot_id: null, join_url: joinUrl }];
      if (sql.includes("select ui_locale from app.users")) return [{ announce: true, ui_locale: "en" }];
      if (sql.startsWith("with prior as")) {
        loggedFirst = refusals().length > before;
        return [{ ...row, status: "failed", prior_status: "dispatching", external_bot_id: null }];
      }
      return undefined;
    }, async (statements) => {
      await withFetch([...routes], async () => {
        assert.deepEqual(await captureHandlers[QUEUES.captureDispatch].run(dispatchJob.payload, dispatchJob), { failed: code });
      });
      assert.equal(failed(statements), true);
    });
    assert.equal(loggedFirst, true, `${code}: logged before the session is failed`);
    const line = refusals().at(-1);
    assert.deepEqual([line?.level, line?.session_id, line?.failure_code, line?.detail], ["error", SESSION, code, detail]);
  }
  assert.equal(JSON.stringify(logs).includes("test-meetstream-key"), false);
});

const LARGE = 900 * 1024 * 1024;
const largeAudio: Route[] = [
  { method: "GET", url: `${BOT_URL}/get_audio`, response: { json: { audio_url: "https://media.example.test/long.wav" } } },
  { method: "GET", url: "https://media.example.test/long.wav", response: { body: Buffer.from("RIFF"), headers: { "content-type": "audio/wav", "content-length": String(LARGE) } } },
];

test("a recording over RECORDING_MAX_BYTES is left with the provider and its transcript stands in, at once", async (t) => {
  const logs = captureLogs(t);
  // Ended a minute ago, well inside the grace window: a size refusal does not wait it out.
  const session = { ...row, status: "capturing" as const, provider_completed_at: new Date(Date.now() - 60_000) };
  let patch: readonly unknown[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("update app.sessions set status")) {
      patch = params;
      return [{ ...session, status: "captured" }];
    }
    return undefined;
  }, async (statements) => {
    await withFetch([
      detail("Done"), ...largeAudio,
      { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [{ transcript_id: "tr-1", status: "Success", created_at: "2026-09-26T10:00:00Z" }] } } },
      { method: "GET", url: "https://api.meetstream.ai/api/v1/transcript/tr-1/get_transcript", response: { json: [{ transcript: "Confirm the launch date.", start_time: 1, end_time: 3.5, speaker: "Alex" }] } },
      { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
      { method: "POST", url: `https://storage.example.test/storage/v1/object/media-raw/${WORKSPACE}/${SESSION}/provider-transcript.json`, response: { json: {} } },
    ], async (mock) => {
      assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "captured:provider_transcript");
      assert.equal(mock.calls.some(call => call.url.includes("/capture.")), false, "no recording upload");
    });
    assert.equal(failed(statements), false);
    assert.ok(statements.some(sql => sql.startsWith("insert into jobs.queue")), "the transcript goes on to processing");
  });
  assert.match(JSON.stringify(patch), /recording_too_large/);
  assert.deepEqual(patch[3], session.provider_completed_at, "transcript fallback preserves the observed departure time");
  const warning = logs.find(line => line.msg === "recording too large to download");
  assert.deepEqual([warning?.level, warning?.kind, warning?.bytes], ["warn", "audio", LARGE]);
});

test("a recording over RECORDING_MAX_BYTES and no provider transcript fails as too large, naming the limit", async () => {
  const session = { ...row, status: "capturing" as const, provider_completed_at: new Date(Date.now() - 60_000) };
  let failure: readonly unknown[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("with prior as")) {
      failure = params;
      return [{ ...session, status: "failed", prior_status: "capturing" }];
    }
    return undefined;
  }, async () => {
    await withFetch([
      detail("Done"), ...largeAudio,
      { method: "GET", url: `${BOT_URL}/transcriptions`, response: { json: { transcriptions: [] } } },
      { method: "GET", url: `${BOT_URL}/get_participants`, response: { json: [] } },
      removed,
    ], async () => {
      assert.equal(await applyBotState(session, await bot().status(session.external_bot_id!)), "failed:media_too_large");
    });
  });
  assert.deepEqual(failure.slice(0, 3), [SESSION, "media_too_large", `recording of ${LARGE} bytes exceeds RECORDING_MAX_BYTES, and no provider transcript`]);
});

const CALLBACK_URL = `https://wiss.example.com/api/v1/webhooks/bots?provider=meetstream&session_id=${SESSION}&token=${hmacHex("test-callback-secret", SESSION)}`;
const webhook = (body: Record<string, unknown>) => new Request(CALLBACK_URL, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ bot_id: BOT_ID, timestamp: new Date().toISOString(), custom_attributes: { session_id: SESSION }, ...body }),
});

test("MeetStream's leave and failure webhooks are logged with their reason, which is stored scrubbed", async (t) => {
  const logs = captureLogs(t);
  const stored: Record<string, unknown>[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("insert into app.webhook_events")) {
      stored.push(JSON.parse(String(params[4])));
      return [{ id: `evt-${stored.length}` }];
    }
    return undefined;
  }, async () => {
    for (const body of [
      { bot_event: "bot.stopped", bot_status: "Stopped", status_code: 200, message: "Bot removed: voice inactivity at https://zoom.us/j/1?pwd=secret-passcode" },
      { bot_event: "bot.error", bot_status: "Error", status_code: 500, message: "Bot crashed" },
      { bot_event: "bot.inmeeting", bot_status: "InMeeting", status_code: 200, message: "Bot joined" },
    ]) {
      assert.equal((await POST_botEvents(webhook(body))).status, 200);
    }
  });
  const exits = logs.filter(line => line.msg === "meetstream bot exit");
  assert.deepEqual(exits.map(line => [line.level, line.event, line.bot_id, line.session_id, line.bot_status, line.status_code, line.provider_message]), [
    ["info", "bot.stopped", BOT_ID, SESSION, "Stopped", 200, "Bot removed: voice inactivity at [link]"],
    ["warn", "bot.error", BOT_ID, SESSION, "Error", 500, "Bot crashed"],
  ]);
  assert.deepEqual(stored.map(payload => payload.data), [
    { bot_id: BOT_ID, bot_status: "Stopped", status_code: 200, message: "Bot removed: voice inactivity at [link]" },
    { bot_id: BOT_ID, bot_status: "Error", status_code: 500, message: "Bot crashed" },
    { bot_id: BOT_ID },
  ]);
  const everything = JSON.stringify([logs, stored]);
  assert.equal(everything.includes("secret-passcode"), false);
  assert.equal(everything.includes(hmacHex("test-callback-secret", SESSION)), false);
});
