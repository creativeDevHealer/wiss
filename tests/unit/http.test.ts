import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyBucket,
  decide,
  RATE_BUCKETS,
  requestFingerprint,
  slidingEstimate,
  type HitRow,
} from "../../src/lib/server/http";

test("the sliding estimate weights the previous window by its remaining overlap", () => {
  const start = 1_000_000;
  assert.equal(slidingEstimate(5, 10, start, 60, start), 15); // window just turned: all of the previous counts
  assert.equal(slidingEstimate(5, 10, start, 60, start + 30_000), 10); // half way: half of it
  assert.equal(slidingEstimate(5, 10, start, 60, start + 60_000), 5); // window over: none of it
});

function row(subject: string, current: number, previous: number, start: number): HitRow {
  return { subject, current_hits: current, previous_hits: previous, window_start: new Date(start) };
}

test("under the limit: allowed, with honest remaining and reset", () => {
  const now = 1_000_000 + 20_000;
  const state = decide([row("u:A", 10, 0, 1_000_000)], new Map([["u:A", 30]]), 60, now);
  assert.equal(state.blocked, false);
  assert.equal(state.limit, 30);
  assert.equal(state.remaining, 20);
  assert.equal(state.resetSeconds, 40);
});

test("over the limit: refused, with a retry-after inside the window", () => {
  const now = 1_000_000 + 20_000;
  const state = decide([row("u:A", 31, 0, 1_000_000)], new Map([["u:A", 30]]), 60, now);
  assert.equal(state.blocked, true);
  assert.equal(state.remaining, 0);
  assert.ok(state.retryAfterSeconds >= 1 && state.retryAfterSeconds <= 40);
});

test("the previous window's tail can refuse, and the wait is until it slides out", () => {
  const start = 1_000_000;
  const now = start + 6_000; // 10% into the window
  const state = decide([row("u:A", 5, 30, start)], new Map([["u:A", 30]]), 60, now);
  // 30 × 0.9 + 5 = 32 > 30
  assert.equal(state.blocked, true);
  assert.ok(state.retryAfterSeconds < 60);
});

test("the subject with least headroom is reported — the workspace can refuse a quiet user", () => {
  const now = 1_000_000;
  const state = decide(
    [row("u:A", 1, 0, now), row("w:W", 1501, 0, now)],
    new Map([
      ["u:A", 300],
      ["w:W", 1500],
    ]),
    60,
    now,
  );
  assert.equal(state.blocked, true);
  assert.equal(state.limit, 1500);
});

test("requests fall in the buckets §20.2 names", () => {
  assert.equal(classifyBucket("POST", "/api/v1/auth/login", false), "auth");
  assert.equal(classifyBucket("POST", "/api/v1/password", true), "auth");
  assert.equal(classifyBucket("POST", "/api/v1/public/phone-deletion", false), "auth");
  assert.equal(classifyBucket("POST", "/api/v1/sessions/dispatch", true), "dispatch");
  assert.equal(classifyBucket("POST", "/api/v1/sessions/01J0000000000000000000000A/retry", true), "dispatch");
  assert.equal(classifyBucket("POST", "/api/v1/ask", true), "ai");
  assert.equal(classifyBucket("POST", "/api/v1/sessions/01J0000000000000000000000A/chat", true), "ai");
  assert.equal(classifyBucket("GET", "/api/v1/chat", true), "default");
  assert.equal(classifyBucket("GET", "/api/v1/sessions", true), "default");
  assert.equal(classifyBucket("GET", "/api/v1/plans", false), "public");
  // Streams hold a connection (and for chat a model call): the AI bucket, even as GETs.
  assert.equal(classifyBucket("GET", "/api/v1/sessions/01J0000000000000000000000A/events", true), "ai");
  assert.equal(classifyBucket("GET", "/api/v1/sessions/01J0000000000000000000000A/assistant/stream", true), "ai");
  assert.equal(classifyBucket("GET", "/api/v1/assistant/events", true), "ai");
  // Signed provider webhooks: their own, high ceiling.
  assert.equal(classifyBucket("POST", "/api/v1/webhooks/email", false), "webhook");
  assert.equal(classifyBucket("POST", "/api/v1/webhooks/psp", false), "webhook");
  assert.equal(classifyBucket("POST", "/api/v1/unsubscribe", false), "public");
});

test("the AI and dispatch buckets are tighter than the default", () => {
  assert.ok(RATE_BUCKETS.ai.user! < RATE_BUCKETS.default.user!);
  assert.ok(RATE_BUCKETS.dispatch.user! / RATE_BUCKETS.dispatch.windowSeconds < RATE_BUCKETS.default.user! / RATE_BUCKETS.default.windowSeconds);
  assert.ok(RATE_BUCKETS.auth.email! < RATE_BUCKETS.auth.ip!);
});

test("the idempotency fingerprint covers method, path, query and body", async () => {
  const req = (method: string, url: string, body?: string) =>
    new Request(url, { method, body, headers: body ? { "content-type": "application/json" } : {} });
  const base = await requestFingerprint(req("POST", "https://x.test/api/v1/sessions/upload", '{"bytes":1}'));
  assert.equal(await requestFingerprint(req("POST", "https://x.test/api/v1/sessions/upload", '{"bytes":1}')), base);
  assert.notEqual(await requestFingerprint(req("POST", "https://x.test/api/v1/sessions/upload", '{"bytes":2}')), base);
  assert.notEqual(await requestFingerprint(req("PUT", "https://x.test/api/v1/sessions/upload", '{"bytes":1}')), base);
  assert.notEqual(await requestFingerprint(req("POST", "https://x.test/api/v1/sessions/record", '{"bytes":1}')), base);
  assert.notEqual(await requestFingerprint(req("POST", "https://x.test/api/v1/sessions/upload?a=1", '{"bytes":1}')), base);
});

test("fingerprinting reads a clone: the handler still gets the body", async () => {
  const request = new Request("https://x.test/a", { method: "POST", body: '{"ok":true}', headers: { "content-type": "application/json" } });
  await requestFingerprint(request);
  assert.deepEqual(await request.json(), { ok: true });
});
