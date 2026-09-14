import { test } from "node:test";
import assert from "node:assert/strict";
import { meetingAllowed, meetingsState, quotaCrossing } from "../../src/lib/server/quota";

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

// The trial's meeting count (0043): 5 meetings a month, refused at the sixth.

test("a meeting-metered plan allows meetings up to its limit, then refuses", () => {
  assert.equal(meetingAllowed(0, 5), true);
  assert.equal(meetingAllowed(4, 5), true);
  assert.equal(meetingAllowed(5, 5), false);
  // Past the limit (a plan change mid-month lowered it): still refused, never negative.
  assert.equal(meetingAllowed(7, 5), false);
});

test("a plan metered in hours is never refused by the meeting count", () => {
  assert.equal(meetingAllowed(0, null), true);
  assert.equal(meetingAllowed(1000, null), true);
});

test("meeting figures: remaining never negative, warning from 80%, exhausted at the limit", () => {
  assert.deepEqual(meetingsState(0, 5), { used: 0, limit: 5, remaining: 5, warning: "none" });
  assert.equal(meetingsState(3, 5).warning, "none");
  assert.deepEqual(meetingsState(4, 5), { used: 4, limit: 5, remaining: 1, warning: "warning" });
  assert.deepEqual(meetingsState(5, 5), { used: 5, limit: 5, remaining: 0, warning: "exhausted" });
  assert.deepEqual(meetingsState(6, 5), { used: 6, limit: 5, remaining: 0, warning: "exhausted" });
});
