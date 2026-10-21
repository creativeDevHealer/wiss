import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAdminRange,
  todayIn,
  addDays,
  RangeError_,
  ADMIN_TZ,
  MAX_RANGE_DAYS,
} from "../../src/lib/server/admin/range";

// A fixed instant: 2026-03-15 01:30 UTC is 2026-03-15 03:30 in Jerusalem (IST, +02).
const NOW = new Date("2026-03-15T01:30:00Z");

describe("admin range: presets resolve against the Israeli day", () => {
  it("defaults to today", () => {
    const r = resolveAdminRange({}, NOW);
    assert.deepEqual([r.fromDay, r.toDay, r.preset, r.days], ["2026-03-15", "2026-03-15", "today", 1]);
  });

  it("the Israeli day can differ from the UTC day", () => {
    // 22:30 UTC on the 14th is already 00:30 on the 15th in Jerusalem.
    const r = resolveAdminRange({ preset: "today" }, new Date("2026-03-14T22:30:00Z"));
    assert.equal(r.fromDay, "2026-03-15");
  });

  it("7d and 30d include today", () => {
    const week = resolveAdminRange({ preset: "7d" }, NOW);
    assert.deepEqual([week.fromDay, week.toDay, week.days], ["2026-03-09", "2026-03-15", 7]);
    const month = resolveAdminRange({ preset: "30d" }, NOW);
    assert.deepEqual([month.fromDay, month.toDay, month.days], ["2026-02-14", "2026-03-15", 30]);
  });

  it("month starts on the 1st of the current Israeli month", () => {
    const r = resolveAdminRange({ preset: "month" }, NOW);
    assert.deepEqual([r.fromDay, r.toDay, r.days], ["2026-03-01", "2026-03-15", 15]);
  });

  it("an unknown preset is refused", () => {
    assert.throws(() => resolveAdminRange({ preset: "yesterday" }, NOW), RangeError_);
  });
});

describe("admin range: explicit dates", () => {
  it("accepts an inclusive from/to pair", () => {
    const r = resolveAdminRange({ from: "2026-01-01", to: "2026-01-31" }, NOW);
    assert.deepEqual([r.fromDay, r.toDay, r.preset, r.days], ["2026-01-01", "2026-01-31", null, 31]);
  });

  it("a single bound collapses to one day", () => {
    const r = resolveAdminRange({ from: "2026-01-05" }, NOW);
    assert.deepEqual([r.fromDay, r.toDay, r.days], ["2026-01-05", "2026-01-05", 1]);
  });

  it("refuses a reversed range, malformed dates, and impossible dates", () => {
    assert.throws(() => resolveAdminRange({ from: "2026-02-02", to: "2026-02-01" }, NOW), RangeError_);
    assert.throws(() => resolveAdminRange({ from: "01/02/2026", to: "2026-02-03" }, NOW), RangeError_);
    assert.throws(() => resolveAdminRange({ from: "2026-02-30", to: "2026-03-01" }, NOW), RangeError_);
  });

  it("caps the width", () => {
    assert.throws(() => resolveAdminRange({ from: "2020-01-01", to: "2026-01-01" }, NOW), RangeError_);
    const edge = resolveAdminRange({ from: "2026-01-01", to: addDays("2026-01-01", MAX_RANGE_DAYS - 1) }, NOW);
    assert.equal(edge.days, MAX_RANGE_DAYS);
  });
});

describe("admin range: helpers", () => {
  it("todayIn formats the civil date of the zone", () => {
    assert.equal(todayIn(ADMIN_TZ, new Date("2026-06-30T21:30:00Z")), "2026-07-01"); // IDT, +03
    assert.equal(todayIn("UTC", new Date("2026-06-30T21:30:00Z")), "2026-06-30");
  });

  it("addDays crosses months and years on the string alone", () => {
    assert.equal(addDays("2026-03-01", -1), "2026-02-28");
    assert.equal(addDays("2025-12-31", 1), "2026-01-01");
  });
});
