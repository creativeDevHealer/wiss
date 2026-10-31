import {dispatchReservationFixture} from "./dispatch-reservation-fixture";
import "./env/meetstream-bot";
import { RECORDING_CONSENT_VERSION } from "../../src/lib/recording-consent";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Db } from "../../src/lib/server/db";
import { retrySession, type SessionRow } from "../../src/lib/server/sessions";
import { captureHandlers } from "../../src/lib/server/workers/capture";
import { scanDispatchDue, type DispatchScan } from "../../src/lib/server/workers/calendar";
import { runOnce } from "../../src/lib/server/workers";
import { findLiveBotSession } from "../../src/lib/server/api/capture";
import { parseMeetingUrl } from "../../src/lib/server/meetingLinks";
import { policyFor, QUEUES, type JobRow } from "../../src/lib/server/jobs";
import { jsonBody, withFetch, type Route } from "./harness";

/**
 * The bot joins on time: the calendar's bot is sent in the tick that finds it
 * due, an event takes over only a session whose bot can still record it, a
 * pasted link is matched as a meeting rather than as text, and a user's retry
 * gets a bot of its own.
 */

const OWNER = "01H00000000000000000000001";
const SESSION = "01H00000000000000000000003";
const WORKSPACE = "01H00000000000000000000004";
const EARLIER = "01H00000000000000000000005";
const EVENT = "01H00000000000000000000006";
const BOT_ID = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const MEET = "https://meet.google.com/abc-defg-hij";
type Row = SessionRow & { plan_cap: number; features: Record<string, boolean> | null 
  recording_consent_accepted_at: Date | null; recording_consent_version: string | null };
const row: Row = {
  id: SESSION, owner_user_id: OWNER, workspace_id: WORKSPACE, status: "scheduled",
  source: "bot", language: "en", title: "Weekly", assistant_enabled: true,
  live_transcript_enabled: false, external_bot_id: null,
  plan_cap: 3600, features: { assistant: true, auto_join: true },
  // The owner accepted the current recording consent; dispatch refuses without it.
  recording_consent_accepted_at: new Date(), recording_consent_version: RECORDING_CONSENT_VERSION,
  platform: "meet", failure_code: null, failure_detail: null, scheduled_at: null,
  started_at: null, ended_at: null, duration_seconds: null, billable_seconds: null,
  has_video: false, media_key: null, media_bytes: null, media_sha256: null,
  canonical_key: null, playback_key: null, join_url: MEET,
  folder_id: null, calendar_event_id: null, summary_stale: false,
  status_changed_at: new Date(), created_at: new Date(), assistant_override: null,
  sweep_count: 0, diarized: null, transcript_provenance: null, provider_transcript_key: null,
  delayed_at: null, chunk_mime: null, chunks_signed: 0, chunk_count: null,
  last_chunk_at: null, provider_last_segment_at: null, provider_last_segment_end_ms: null,
  leave_requested_at: null, provider_completed_at: null,
};
const startsAt = new Date(Date.now() + 120_000);
const dueEvent = {
  id: EVENT, user_id: OWNER, workspace_id: WORKSPACE, title: "Weekly", conference_url: MEET,
  meeting_key: "meet:abc-defg-hij", starts_at: startsAt, ends_at: new Date(startsAt.getTime() + 1800_000),
  features: { auto_join: true, assistant: true }, max_session_seconds: 3600, language: "en",
};

/**
 * Both pg pools replaced. Every statement goes on `timeline` (as do the
 * provider calls the test adds), so the order of work can be asserted. A
 * statement `answer` does not name gets no rows.
 */
async function withDatabase(
  answer: (sql: string, params: readonly unknown[]) => unknown[] | undefined,
  run: (timeline: string[]) => Promise<void>,
) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const timeline: string[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          timeline.push(sql.startsWith("select * from jobs.claim") ? `claim ${params[0]}` : sql);
          const rows = answer(sql, params) ?? dispatchReservationFixture(sql) ?? [];
          return { rows, rowCount: rows.length };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try { await run(timeline); } finally { Object.assign(pools, before); }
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

/** What creating a session needs: the quota hold's reads, with plenty left. */
function quotaRows(sql: string): unknown[] | undefined {
  if (sql.startsWith("select app.ensure_period_grant")) return [{ granted: 0 }];
  if (sql.startsWith("select app.quota_period() as period,")) {
    return [{ period: "2026-09", entitled: 360_000, topup: 0, consumed: 0, held: 0, balance: 360_000, resets_at: new Date() }];
  }
  return undefined;
}

const created = (timeline: string[]): Route => ({
  method: "POST", url: "https://api.meetstream.ai/api/v1/bots/create_bot",
  response: () => {
    timeline.push("fetch create_bot");
    return { status: 201, json: { bot_id: BOT_ID, meeting_url: MEET } };
  },
});

test("a tick sends the calendar's bot before any other work, instead of queueing it for the next tick", async (t) => {
  const logs = captureLogs(t);
  let claimed = false;
  const dispatchJob: JobRow = {
    id: 7, queue: QUEUES.captureDispatch, payload: { session_id: SESSION, workspace_id: WORKSPACE },
    idempotency_key: `capture.dispatch|${SESSION}`, attempts: 1, max_attempts: 6,
  };
  await withDatabase((sql, params) => {
    if (sql.startsWith("select e.id, e.user_id")) return [dueEvent];
    if (sql.startsWith("select id from app.calendar_events")) return [{ id: EVENT }];
    if (sql.startsWith("insert into app.sessions")) return [{ id: SESSION }];
    if (sql.startsWith("select * from jobs.claim") && params[0] === QUEUES.captureDispatch && !claimed) {
      claimed = true;
      return [dispatchJob];
    }
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [row];
    if (sql.startsWith("update app.sessions set status")) return [{ ...row, status: params[2], external_bot_id: params[3] ?? null }];
    if (sql.includes("select ui_locale from app.users")) return [{ announce: true, ui_locale: "en" }];
    return quotaRows(sql);
  }, async (timeline) => {
    await withFetch([created(timeline)], async () => {
      const reports = await runOnce(25, { deadline: Date.now() + 60_000 });
      assert.deepEqual(reports.map(r => [r.queue, r.job_id, r.outcome]), [[QUEUES.captureDispatch, 7, "ok"]]);
    });
    const scanned = timeline.findIndex(sql => sql.startsWith("select e.id, e.user_id"));
    const queued = timeline.findIndex(sql => sql.startsWith("insert into jobs.queue"));
    const sent = timeline.indexOf("fetch create_bot");
    const firstClaim = timeline.findIndex(sql => sql.startsWith("claim "));
    const otherWork = timeline.findIndex(sql => sql.startsWith("claim ") && sql !== `claim ${QUEUES.captureDispatch}`);
    assert.ok(scanned === 0, "the scan is the tick's first statement");
    assert.ok(scanned < queued && queued < firstClaim, "the dispatch is queued before anything is claimed");
    assert.equal(timeline[firstClaim], `claim ${QUEUES.captureDispatch}`);
    assert.ok(sent > 0 && sent < otherWork, "create_bot goes out before any other queue is looked at");
  });
  const scan = logs.find(line => line.msg === "calendar dispatch scan");
  assert.deepEqual([scan?.level, scan?.due, scan?.missed, scan?.outcomes], ["info", 1, 0, { dispatched: 1 }]);
});

test("a tick with nothing due neither drains dispatch separately nor logs the scan", async (t) => {
  const logs = captureLogs(t);
  await withDatabase(() => undefined, async (timeline) => {
    await withFetch([], async () => assert.deepEqual(await runOnce(25, { deadline: Date.now() + 60_000 }), []));
    // One claim per queue, once: the ordinary round-robin, not a second pass over dispatch.
    assert.equal(timeline.filter(sql => sql === `claim ${QUEUES.captureDispatch}`).length, 1);
  });
  assert.equal(logs.some(line => line.msg === "calendar dispatch scan"), false);
});

/** The calendar scan with one due event and the given sessions as the owner's live candidates. */
async function scanWith(candidates: Record<string, unknown>[]) {
  const seen = {
    scan: null as DispatchScan | null,
    candidates: null as null | { sql: string; params: readonly unknown[] },
    linked: null as readonly unknown[] | null,
    inserted: false,
    queued: false,
  };
  await withDatabase((sql, params) => {
    if (sql.startsWith("select e.id, e.user_id")) return [dueEvent];
    if (sql.startsWith("select id from app.calendar_events")) return [{ id: EVENT }];
    if (sql.startsWith("select s.id, s.status, s.join_url")) {
      seen.candidates = { sql, params };
      return candidates;
    }
    if (sql.startsWith("update app.calendar_events set dispatched_session_id")) seen.linked = params;
    if (sql.startsWith("insert into app.sessions")) {
      seen.inserted = true;
      return [{ id: SESSION }];
    }
    if (sql.startsWith("insert into jobs.queue") && params[0] === QUEUES.captureDispatch) seen.queued = true;
    return quotaRows(sql);
  }, async () => {
    seen.scan = await scanDispatchDue();
  });
  return { ...seen, result: seen.scan! };
}

test("a calendar event takes over only a live session for the same occurrence, matched as a meeting", async (t) => {
  const logs = captureLogs(t);
  // Joined by hand minutes ago; the link was pasted without dashes.
  const linked = await scanWith([{ id: EARLIER, status: "waiting_room", join_url: "https://meet.google.com/abcdefghij", listed_key: null }]);
  assert.deepEqual(linked.result.outcomes, { linked: 1 });
  assert.deepEqual(linked.linked, [EVENT, EARLIER, OWNER]);
  assert.equal(linked.inserted, false);

  // The candidates are this owner's sessions whose bot can still record, scheduled within 15 minutes of the start.
  const { sql, params } = linked.candidates!;
  assert.deepEqual(params, [OWNER, WORKSPACE, startsAt, 900]);
  assert.match(sql, /s\.status in \('scheduled','dispatching','joining','waiting_room','capturing'\)/);
  assert.match(sql, /s\.provider_completed_at is null and s\.leave_requested_at is null/);
  assert.match(sql, /s\.scheduled_at between \$3::timestamptz - make_interval\(secs => \$4\)\s+and \$3::timestamptz \+ make_interval\(secs => \$4\)/);
  // ...unless its bot is already recording in the room: sent by link long
  // before the start, or still there from the meeting before on the same link.
  // A second bot would record alongside it and post the link again.
  assert.match(sql, /and \(s\.status = 'capturing'\s+or s\.scheduled_at between /);

  const line = logs.find(l => l.msg === "calendar event linked to an existing session");
  assert.deepEqual([line?.level, line?.event_id, line?.session_id, line?.session_status], ["info", EVENT, EARLIER, "waiting_room"]);

  const recording = await scanWith([{ id: EARLIER, status: "capturing", join_url: MEET, listed_key: null }]);
  assert.deepEqual(recording.result.outcomes, { linked: 1 });
  assert.equal(recording.inserted, false);
  assert.equal(recording.queued, false, "no second bot for a meeting one is already recording");
});

test("a calendar event whose meeting has no live session gets its own session and bot", async () => {
  // Another meeting is live for the owner; this one is not.
  const own = await scanWith([{ id: EARLIER, status: "capturing", join_url: "https://meet.google.com/xyz-abcd-efg", listed_key: "meet:xyz-abcd-efg" }]);
  assert.deepEqual(own.result.outcomes, { dispatched: 1 });
  assert.equal(own.linked?.[1], SESSION);
  assert.equal(own.inserted, true);
  assert.equal(own.queued, true);
  // A session listed from another calendar under this meeting's key still links.
  const listed = await scanWith([{ id: EARLIER, status: "scheduled", join_url: "https://example.com/unparseable", listed_key: "meet:abc-defg-hij" }]);
  assert.deepEqual(listed.result.outcomes, { linked: 1 });
});

/** A Db that answers the reuse query with `rows` and records it. */
function fakeDb(rows: Record<string, unknown>[], seen: { sql: string; params: readonly unknown[] }[]): Db {
  return {
    async query(sql: string, params: readonly unknown[] = []) {
      seen.push({ sql, params });
      return { rows: rows as never[], rowCount: rows.length };
    },
    async one() { throw new Error("unexpected"); },
    async maybe() { throw new Error("unexpected"); },
  };
}

test("sending a bot by link reuses the owner's live session for the same meeting, however the link was written", async () => {
  const parsed = parseMeetingUrl("https://us05web.zoom.us/j/81234567890?pwd=AbCdEf12");
  assert.ok(parsed.ok);
  const seen: { sql: string; params: readonly unknown[] }[] = [];
  const rows = [
    { id: EARLIER, status: "capturing", join_url: "https://zoom.us/j/99999999999" },
    { id: SESSION, status: "joining", assistant_enabled: true, join_url: "https://zoom.us/j/81234567890" },
  ];
  assert.deepEqual(await findLiveBotSession(fakeDb(rows, seen), OWNER, parsed.target), { id: SESSION, status: "joining", assistant_enabled: true });
  // Only this owner's sessions are read: another account may send its own bot.
  assert.deepEqual(seen[0].params, [OWNER, null]);
  assert.match(seen[0].sql, /where owner_user_id = \$1 and source = 'bot'/);
  // A bot that has finished or been asked to leave is not reused: a second send must send one.
  assert.match(seen[0].sql, /provider_completed_at is null and leave_requested_at is null/);
  assert.equal(await findLiveBotSession(fakeDb(rows.slice(0, 1), []), OWNER, parsed.target), null);
});

test("dispatch retries last about five minutes", () => {
  const policy = policyFor(QUEUES.captureDispatch);
  assert.equal(policy.maxAttempts, 6);
  assert.deepEqual([1, 3, 6].map(policy.backoff), [15, 15, 15]);
});

test("a user's retry sends a bot with its own deduplication key, never the finished one's", async () => {
  let queued: readonly unknown[] = [];
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, (select count(*)")) {
      return [{ ...row, status: "failed", failure_code: "not_admitted", external_bot_id: `meetstream:${BOT_ID}:meet:abc-defg-hij`, utterance_count: 0 }];
    }
    if (sql.startsWith("update app.sessions set status")) return [{ ...row, status: params[2] }];
    if (sql.startsWith("insert into jobs.queue")) {
      queued = params;
      return [{}];
    }
    return undefined;
  }, async () => {
    assert.equal(await retrySession(SESSION), "dispatching");
  });
  const [queue, payloadText, key, , maxAttempts] = queued as [string, string, string, number, number];
  const payload = JSON.parse(payloadText) as { session_id: string; dispatch_attempt: number };
  assert.equal(queue, QUEUES.captureDispatch);
  assert.equal(payload.session_id, SESSION);
  assert.ok(Number.isSafeInteger(payload.dispatch_attempt) && payload.dispatch_attempt > 0);
  // The job key and the provider key name the same retry.
  assert.equal(key, `${QUEUES.captureDispatch}|${SESSION}|retry-${payload.dispatch_attempt}`);
  assert.equal(maxAttempts, 6);

  const job: JobRow = { id: 9, queue: QUEUES.captureDispatch, payload, idempotency_key: key, attempts: 1, max_attempts: 6 };
  await withDatabase((sql, params) => {
    if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching" }];
    if (sql.includes("select ui_locale from app.users")) return [{ announce: true, ui_locale: "en" }];
    if (sql.startsWith("update app.sessions set status")) return [{ ...row, status: params[2] }];
    return undefined;
  }, async (timeline) => {
    await withFetch([created(timeline)], async (mock) => {
      await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
      assert.equal(jsonBody(mock.calls[0]).deduplication_key, `wiss:${SESSION}:${payload.dispatch_attempt}`);
    });
  });
});

test("the first dispatch keeps the session's deduplication key, and a malformed attempt is ignored", async () => {
  for (const payload of [{ session_id: SESSION }, { session_id: SESSION, dispatch_attempt: "1" }, { session_id: SESSION, dispatch_attempt: -4 }]) {
    const job: JobRow = { id: 9, queue: QUEUES.captureDispatch, payload, idempotency_key: "test", attempts: 1, max_attempts: 6 };
    await withDatabase((sql, params) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, status: "dispatching" }];
      if (sql.includes("select ui_locale from app.users")) return [{ announce: true, ui_locale: "en" }];
      if (sql.startsWith("update app.sessions set status")) return [{ ...row, status: params[2] }];
      return undefined;
    }, async (timeline) => {
      await withFetch([created(timeline)], async (mock) => {
        await captureHandlers[QUEUES.captureDispatch].run(job.payload, job);
        assert.equal(jsonBody(mock.calls[0]).deduplication_key, `wiss:${SESSION}`, JSON.stringify(payload));
      });
    });
  }
});

test("an owner without the current recording consent gets no bot: the session fails as consent_required", async () => {
  const job: JobRow = { id: 10, queue: QUEUES.captureDispatch, payload: { session_id: SESSION, workspace_id: WORKSPACE }, idempotency_key: "test", attempts: 1, max_attempts: 6 };
  for (const consent of [
    { recording_consent_accepted_at: null, recording_consent_version: null },
    { recording_consent_accepted_at: new Date(), recording_consent_version: "2025-01-old" },
  ]) {
    let failure: unknown;
    await withDatabase((sql, params) => {
      if (sql.startsWith("select s.*, p.max_session_seconds")) return [{ ...row, ...consent, status: "dispatching" }];
      if (sql.startsWith("with prior as")) {
        failure = params[1];
        return [{ ...row, status: "failed", prior_status: "dispatching" }];
      }
      return undefined;
    }, async (timeline) => {
      await withFetch([created(timeline)], async (mock) => {
        assert.deepEqual(await captureHandlers[QUEUES.captureDispatch].run(job.payload, job), { failed: "consent_required" });
        assert.equal(mock.calls.length, 0);
      });
    });
    assert.equal(failure, "consent_required");
  }
});

test("a retry for a workspace that never activated is refused before any bot is queued", async () => {
  let queued = false;
  await withDatabase((sql) => {
    if (sql.startsWith("select s.*, (select count(*)")) {
      return [{ ...row, status: "failed", failure_code: "not_admitted", utterance_count: 0 }];
    }
    if (/\bas allowed\s+from app\.workspaces w\s/.test(sql)) return [{ allowed: false }];
    if (sql.startsWith("insert into jobs.queue")) queued = true;
    return undefined;
  }, async () => {
    await assert.rejects(retrySession(SESSION), (err: { code?: string }) => err.code === "payment_required");
  });
  assert.equal(queued, false);
});
