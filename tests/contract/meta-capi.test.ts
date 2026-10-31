import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Db } from "../../src/lib/server/db";

/**
 * The server-side Meta Conversions API against a stubbed database and a
 * stubbed Meta endpoint: off unless switched on with a token; queued only at
 * the conversion; sent only with the user's explicit consent as it stands at
 * send time; the pixel's event id and the original time; the token in the
 * body, never the URL; retried on outages, final on rejections; a
 * revocation cancels.
 */

process.env.META_CAPI_ACCESS_TOKEN = "stub-token-not-a-secret";
let capi: typeof import("../../src/lib/server/metaCapi");
let mutableEnv: Record<string, unknown>;
before(async () => {
  mutableEnv = (await import("../../src/lib/server/env")).env as unknown as Record<string, unknown>;
  capi = await import("../../src/lib/server/metaCapi");
});

const now = Date.parse("2026-11-01T12:00:00Z");
const USER = "01H00000000000000000000001";
const ROW = "01H0000000000000000000CAPI";
const TRIAL = "01H0000000000000000000TRIA";

interface State {
  row: Record<string, unknown> | null;
  consent: Record<string, unknown> | null;
  /** Runs right after the job's unlocked owner read: a revocation committing in between. */
  afterOwnerRead: (() => void) | null;
  updates: { sql: string; params: unknown[] }[];
  statements: string[];
  sqls: string[];
}
const state: State = { row: null, consent: null, afterOwnerRead: null, updates: [], statements: [], sqls: [] };

function client() {
  return {
    async query(sql: string, params: unknown[] = []) {
      const head = sql.trim().split(/\s+/).slice(0, 3).join(" ");
      state.statements.push(head);
      state.sqls.push(sql);
      if (/^select user_id from app\.meta_capi_events/.test(sql.trim())) {
        const r = state.row ? [{ user_id: state.row.user_id }] : [];
        state.afterOwnerRead?.();
        return { rows: r, rowCount: r.length };
      }
      if (/from app\.marketing_consents where user_id = \$1\s+for share/.test(sql)) {
        return { rows: state.consent ? [state.consent] : [], rowCount: state.consent ? 1 : 0 };
      }
      if (/from app\.meta_capi_events e/.test(sql)) return { rows: state.row ? [state.row] : [], rowCount: state.row ? 1 : 0 };
      if (/^update app\.meta_capi_events/.test(sql.trim())) {
        state.updates.push({ sql, params });
        const m = /set status = \$2/.test(sql);
        if (m && state.row) state.row = { ...state.row, status: params[1] };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
}
const pool = { connect: async () => client() } as unknown as Pool;
const g = globalThis as typeof globalThis & { __wissPools?: { api: Pool | null; service: Pool | null } };
g.__wissPools ??= { api: null, service: null };
const saved = { ...g.__wissPools };
g.__wissPools.api = pool;
g.__wissPools.service = pool;
after(() => {
  g.__wissPools!.api = saved.api;
  g.__wissPools!.service = saved.service;
});

const queuedRow = (over: Record<string, unknown> = {}) => ({
  id: ROW,
  event_id: TRIAL,
  event_name: "StartTrial",
  user_id: USER,
  event_time: new Date(now - 20 * 60_000),
  livemode: true,
  status: "queued",
  email: "customer@example.com",
  deleted: false,
  ...over,
});
const granted = (over: Record<string, unknown> = {}) => ({
  granted: true,
  decided_at: new Date(now - 2 * 3_600_000),
  fbp: "fb.1.1761900000000.1234567890",
  fbc: null,
  user_agent: "Mozilla/5.0 Test",
  ...over,
});
const revoked = () => ({ granted: false, decided_at: new Date(now - 60_000), fbp: null, fbc: null, user_agent: null });

function meta(status: number, body: unknown) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

beforeEach(() => {
  state.row = null;
  state.consent = granted();
  state.afterOwnerRead = null;
  state.updates = [];
  state.statements = [];
  state.sqls = [];
  mutableEnv.metaCapiEnabled = true;
  mutableEnv.metaCapiTestEventCode = null;
  mutableEnv.metaCapiAllowPriorEvents = false;
  mutableEnv.adminEmails = "";
  mutableEnv.testAccountEmails = "qa@example.com";
});

const lastStatus = () => {
  const u = [...state.updates].reverse().find((x) => /set status = \$2/.test(x.sql));
  return u ? { status: u.params[1], reason: u.params[2], response: u.params[3] } : null;
};

test("switched off (the default), nothing is queued and the database is not touched", async () => {
  mutableEnv.metaCapiEnabled = false;
  const db = { query: async () => assert.fail("no query while off") } as unknown as Db;
  assert.equal(capi.capiEnabled(), false);
  assert.equal(
    await capi.queueMetaConversionInTx(db, { eventName: "StartTrial", eventId: TRIAL, userId: USER, eventTime: new Date(now) }),
    false,
  );
});

test("switched on but with no token configured, it stays off", async () => {
  const token = process.env.META_CAPI_ACCESS_TOKEN;
  delete process.env.META_CAPI_ACCESS_TOKEN;
  try {
    assert.equal(capi.capiEnabled(), false);
  } finally {
    process.env.META_CAPI_ACCESS_TOKEN = token;
  }
});

test("queued inside the caller's transaction with its job, behind a savepoint; a missing table never breaks the caller", async () => {
  const calls: string[] = [];
  const ok = {
    async query(sql: string) {
      calls.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (/insert into jobs\.queue/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    maybe: async () => ({ id: ROW }),
  } as unknown as Db;
  assert.equal(await capi.queueMetaConversionInTx(ok, { eventName: "StartTrial", eventId: TRIAL, userId: USER, eventTime: new Date(now) }), true);
  assert.deepEqual(calls, ["savepoint meta_capi", "insert into jobs.queue", "release savepoint meta_capi"]);

  const missing: string[] = [];
  const broken = {
    async query(sql: string) {
      missing.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      return { rows: [], rowCount: 0 };
    },
    maybe: async () => {
      throw Object.assign(new Error("missing"), { code: "42P01" });
    },
  } as unknown as Db;
  assert.equal(await capi.queueMetaConversionInTx(broken, { eventName: "StartTrial", eventId: TRIAL, userId: USER, eventTime: new Date(now) }), false);
  assert.deepEqual(missing, ["savepoint meta_capi", "rollback to savepoint"]);
});

test("with explicit consent: sent once, with the pixel's event id, the original time, the token only in the body", async () => {
  state.row = queuedRow();
  const m = meta(200, { events_received: 1, fbtrace_id: "TRACE1" });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now }), "sent");
  assert.equal(m.calls.length, 1);
  const { url, body } = m.calls[0];
  assert.match(url, /^https:\/\/graph\.facebook\.com\/v[0-9.]+\/3473514812844970\/events$/);
  assert.ok(!url.includes("stub-token"), "the token never rides in the URL");
  assert.equal(body.access_token, "stub-token-not-a-secret");
  const data = (body.data as Record<string, unknown>[])[0];
  assert.equal(data.event_id, TRIAL);
  assert.equal(data.event_name, "StartTrial");
  assert.equal(data.event_time, Math.floor((now - 20 * 60_000) / 1000), "the conversion's own time, not the send time");
  assert.deepEqual(data.user_data, { fbp: "fb.1.1761900000000.1234567890", client_user_agent: "Mozilla/5.0 Test" });
  assert.ok(!JSON.stringify(body).includes("customer@example.com"), "no email leaves Wiss");
  assert.ok(!("test_event_code" in body));
  const s = lastStatus()!;
  assert.equal(s.status, "sent");
  assert.deepEqual(JSON.parse(String(s.response)), { events_received: 1, fbtrace_id: "TRACE1" });

  // At-least-once delivery: a second run of the same job sends nothing.
  const again = meta(200, { events_received: 1 });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: again.f, now: () => now }), "sent");
  assert.equal(again.calls.length, 0);
});

test("consent withdrawn after the conversion was queued: cancelled, never sent", async () => {
  state.row = queuedRow();
  state.consent = revoked();
  const m = meta(200, { events_received: 1 });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now }), "cancelled");
  assert.equal(m.calls.length, 0);
  assert.equal(lastStatus()!.reason, "consent_revoked");
});

test("no consent record at all: skipped, never sent", async () => {
  state.row = queuedRow();
  state.consent = null;
  const m = meta(200, { events_received: 1 });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now }), "skipped");
  assert.equal(m.calls.length, 0);
  assert.equal(lastStatus()!.reason, "no_consent");
});

test("switched off after queueing, a deleted account, or a test account without a test code: nothing is sent", async () => {
  for (const [over, envOver, reason] of [
    [{}, { metaCapiEnabled: false }, "disabled"],
    [{ deleted: true }, {}, "account_deleted"],
    [{ email: "QA@example.com" }, {}, "test_account"],
  ] as const) {
    state.row = queuedRow(over);
    Object.assign(mutableEnv, { metaCapiEnabled: true, ...envOver });
    const m = meta(200, { events_received: 1 });
    await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now });
    assert.equal(m.calls.length, 0, reason);
    assert.equal(lastStatus()!.reason, reason);
  }
});

test("a test account with META_CAPI_TEST_EVENT_CODE reaches Meta's Test Events only", async () => {
  state.row = queuedRow({ email: "qa@example.com" });
  mutableEnv.metaCapiTestEventCode = "TEST4242";
  const m = meta(200, { events_received: 1 });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now }), "sent");
  assert.equal(m.calls[0].body.test_event_code, "TEST4242");
});

test("a Meta outage is retried (the job throws, the row stays queued); a rejection is final", async () => {
  state.row = queuedRow();
  const down = meta(503, { error: { code: 1 } });
  await assert.rejects(capi.sendMetaConversion(ROW, { fetch: down.f, now: () => now }), /retry \(http_503_code_1\)/);
  assert.equal(state.row!.status, "queued");

  const net = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await assert.rejects(capi.sendMetaConversion(ROW, { fetch: net, now: () => now }), /retry \(network\)/);
  assert.equal(state.row!.status, "queued");

  const bad = meta(400, { error: { code: 190, message: "Invalid OAuth access token stub-token", fbtrace_id: "T9" } });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: bad.f, now: () => now }), "failed");
  const s = lastStatus()!;
  assert.equal(s.reason, "http_400_code_190");
  assert.ok(!String(s.response).includes("stub-token"), "Meta's free text (which may echo the token) is not stored");
});

test("a revocation cancels everything still queued for that user, and only that user's", async () => {
  const seen: { sql: string; params: unknown[] }[] = [];
  const db = {
    async query(sql: string, params: unknown[]) {
      seen.push({ sql, params });
      return { rows: [], rowCount: 2 };
    },
  } as unknown as Db;
  assert.equal(await capi.cancelQueuedMetaConversions(db, USER), 2);
  assert.match(seen[0].sql, /set status = 'cancelled', reason = 'consent_revoked'/);
  assert.match(seen[0].sql, /where user_id = \$1 and status = 'queued'/);
  assert.deepEqual(seen[0].params, [USER]);
});

test("a revocation committed after the job looked up the row but before the lock is honoured: cancelled, never sent", async () => {
  state.row = queuedRow();
  state.consent = granted();
  // The job's first, unlocked read happens while consent is still granted;
  // the revocation commits right after it.
  state.afterOwnerRead = () => {
    state.consent = revoked();
  };
  const m = meta(200, { events_received: 1 });
  assert.equal(await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now }), "cancelled");
  assert.equal(m.calls.length, 0, "the stale granted value is never used");
  assert.equal(lastStatus()!.reason, "consent_revoked");
});

test("lock order matches the revocation's (consent row, then conversion row), and nothing about consent is read unlocked", async () => {
  state.row = queuedRow();
  const m = meta(200, { events_received: 1 });
  await capi.sendMetaConversion(ROW, { fetch: m.f, now: () => now });
  const consentLock = state.statements.findIndex((x) => x === "select granted, decided_at,");
  const rowLock = state.statements.findIndex((x) => x === "select e.id, e.event_id,");
  const firstWrite = state.statements.findIndex((x) => x.startsWith("update app.meta_capi_events"));
  assert.ok(consentLock > 0 && rowLock > consentLock, "consent locked before the conversion row");
  assert.ok(firstWrite > rowLock, "both held before anything is written or sent");
  const consentReads = state.sqls.filter((x) => /marketing_consents/.test(x));
  assert.equal(consentReads.length, 1, "consent is read once");
  assert.match(consentReads[0], /for share/, "and only under the lock");

  // The revocation side: consent row first (upsert), then the queued conversions.
  const src = await (await import("node:fs/promises")).readFile("src/lib/server/api/privacy.ts", "utf8");
  const handler = src.slice(src.indexOf("export const POST_marketingConsent"));
  assert.ok(handler.indexOf("insert into app.marketing_consents") < handler.indexOf("cancelQueuedMetaConversions(db"));
});

test("after an explicit grant, earlier skipped conversions are reconsidered only when allowed, and only within seven days", async () => {
  const seen: string[] = [];
  const db = {
    async query(sql: string) {
      seen.push(sql);
      if (/^\s*update app\.meta_capi_events/.test(sql)) return { rows: [{ id: ROW, event_id: TRIAL }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Db;
  assert.equal(await capi.requeueAfterGrant(db, USER), 0, "default: nothing from before the grant");
  assert.equal(seen.length, 0);

  mutableEnv.metaCapiAllowPriorEvents = true;
  assert.equal(await capi.requeueAfterGrant(db, USER), 1);
  assert.match(seen[0], /reason in \('no_consent', 'no_browser_ids'\)/);
  assert.match(seen[0], /event_time > now\(\) - interval '7 days'/);
  assert.ok(!/'(cancelled|failed|sent)'/.test(seen[0].split("where")[1]), "a revoked, failed or sent conversion is never revived");
  assert.match(seen[1], /insert into jobs\.queue/);
});
