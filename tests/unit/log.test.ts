import { test } from "node:test";
import assert from "node:assert/strict";
import { errorFields, log, redact, redactString } from "../../src/lib/server/log";

test("credential keys are dropped whatever they hold", () => {
  const out = redact({
    authorization: "Bearer abc.def",
    password: "hunter2",
    refresh_token: "r",
    access_token_enc: Buffer.from("x"),
    cookie: "sb=1",
    api_key: "k",
    queue: "asr.batch",
  }) as Record<string, unknown>;
  for (const key of ["authorization", "password", "refresh_token", "access_token_enc", "cookie", "api_key"]) {
    assert.equal(out[key], "[redacted]", key);
  }
  assert.equal(out.queue, "asr.batch");
});

test("transcript and message content become a length (§19.1)", () => {
  const out = redact({ text: "נאמר משהו סודי בפגישה", summary: { overview: "x" }, answer: "y", seq: 3 }) as Record<string, unknown>;
  assert.match(String(out.text), /^\[content \d+ chars\]$/);
  assert.equal(out.summary, "[content]");
  assert.equal(out.answer, "[content 1 chars]");
  assert.equal(out.seq, 3);
});

test("personal data and secrets inside free strings are masked", () => {
  const s = redactString(
    "call 050-123-4567 or +972 50 123 4567, mail dana.levi@example.co.il, " +
      "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123, key sk_live_abcdefghijkl, " +
      "url https://x.test/media/a?exp=1&sig=deadbeef, Authorization: Bearer abc123",
  );
  assert.doesNotMatch(s, /050-123-4567|\+972 50/);
  assert.doesNotMatch(s, /dana\.levi@/);
  assert.doesNotMatch(s, /eyJhbGci/);
  assert.doesNotMatch(s, /sk_live_/);
  assert.doesNotMatch(s, /deadbeef/);
  assert.doesNotMatch(s, /abc123/);
  assert.match(s, /\[phone\]/);
  assert.match(s, /\[email\]/);
});

test("a long string is truncated — long strings in logs are content", () => {
  const s = redactString("א".repeat(5000));
  assert.ok(s.length < 400);
  assert.match(s, /truncated/);
});

test("errors keep their shape, not their secrets", () => {
  const err = Object.assign(new Error("failed for dana@example.com"), { code: "E_X" });
  const f = errorFields(err);
  assert.equal(f.name, "Error");
  assert.equal(f.code, "E_X");
  assert.doesNotMatch(String(f.message), /dana@/);
});

test("depth and breadth are bounded", () => {
  let deep: Record<string, unknown> = { v: 1 };
  for (let i = 0; i < 20; i++) deep = { next: deep };
  assert.ok(JSON.stringify(redact(deep)).includes("[depth]"));
  const wide = redact(Array.from({ length: 200 }, (_, i) => i)) as unknown[];
  assert.ok(wide.length <= 51);
});

test("the logger writes one redacted JSON object per line", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    log.info("delivered to 050-123-4567", { recipient_count: 2, text: "secret words" });
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.level, "info");
  assert.match(parsed.msg, /\[phone\]/);
  assert.equal(parsed.recipient_count, 2);
  assert.match(parsed.text, /^\[content/);
  assert.ok(parsed.ts);
});
