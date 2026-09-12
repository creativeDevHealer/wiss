import { test } from "node:test";
import assert from "node:assert/strict";
import { canTransition, STATUSES, type SessionStatus } from "../../src/lib/server/sessions";

test("the happy path is allowed, one step at a time", () => {
  const path: SessionStatus[] = [
    "scheduled",
    "dispatching",
    "joining",
    "waiting_room",
    "capturing",
    "captured",
    "transcribing",
    "transcribed",
    "summarising",
    "ready",
  ];
  for (let i = 0; i < path.length - 1; i++) {
    assert.equal(canTransition(path[i], path[i + 1]), true, `${path[i]} → ${path[i + 1]}`);
  }
});

test("there is no way back from ready except deletion (§7.1 monotonic)", () => {
  for (const to of STATUSES) {
    assert.equal(canTransition("ready", to), to === "deleted", `ready → ${to}`);
  }
});

test("cancelled is reachable only before capture starts", () => {
  for (const from of STATUSES) {
    const expected = ["scheduled", "dispatching", "joining", "waiting_room"].includes(from);
    assert.equal(canTransition(from, "cancelled"), expected, `${from} → cancelled`);
  }
});

test("failed is the only backward edge, and only to a durable step", () => {
  assert.equal(canTransition("failed", "transcribing"), true);
  assert.equal(canTransition("failed", "ready"), false);
  assert.equal(canTransition("transcribed", "captured"), false);
});

test("deleted is terminal", () => {
  for (const to of STATUSES) assert.equal(canTransition("deleted", to), false);
});
