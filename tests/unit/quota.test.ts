import { test } from "node:test";
import assert from "node:assert/strict";
import { quotaCrossing } from "../../src/lib/server/quota";

const HOUR = 3600;

test("crossing 80% warns once", () => {
  assert.equal(quotaCrossing(10 * HOUR, 8.5 * HOUR, 1.5 * HOUR), "warning");
  // Already past 80% before this session: no second warning.
  assert.equal(quotaCrossing(10 * HOUR, 9 * HOUR, 0.5 * HOUR), null);
});

test("crossing 100% is exhaustion, and outranks the warning", () => {
  assert.equal(quotaCrossing(10 * HOUR, 10 * HOUR, 0.25 * HOUR), "exhausted");
  // One long session from 70% straight past 100%.
  assert.equal(quotaCrossing(10 * HOUR, 11 * HOUR, 4 * HOUR), "exhausted");
});

test("no crossing, no event", () => {
  assert.equal(quotaCrossing(10 * HOUR, 5 * HOUR, 1 * HOUR), null);
});

test("degenerate inputs never alert", () => {
  assert.equal(quotaCrossing(0, 100, 100), null);
  assert.equal(quotaCrossing(10 * HOUR, 9 * HOUR, 0), null);
});
