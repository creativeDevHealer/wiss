import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesTrialDisclosure, isTrialDisclosure, type TrialDisclosure } from "../../src/lib/trial-disclosure";

const shown: TrialDisclosure = {
  plan_code: "pro", interval: "annual", mode: "new", blocked: null,
  per_month_agorot: 7900, period_charge_agorot: 94800, first_charge_agorot: 94800,
  charge_today_agorot: 0, trial_days: 7, trial_end: "2026-10-31T09:00:00Z",
  first_charge_at: "2026-10-31T09:00:00Z",
};

test("recognises trial terms already shown on the offer page", () => {
  assert.ok(isTrialDisclosure(shown));
  assert.ok(matchesTrialDisclosure(shown, { ...shown, first_charge_at: "2026-10-31T09:02:00Z" }));
});

test("deep links, changed terms and paid subscriptions do not match an earlier trial disclosure", () => {
  assert.equal(matchesTrialDisclosure(undefined, shown), false);
  const changes: Partial<TrialDisclosure>[] = [
    { plan_code: "team" }, { interval: "monthly" }, { mode: "change" },
    { blocked: "current_plan" }, { per_month_agorot: 8900 },
    { period_charge_agorot: 106800 }, { first_charge_agorot: 106800 },
    { charge_today_agorot: 94800 }, { trial_days: 14 }, { trial_end: null },
    { first_charge_at: "2026-11-01T09:00:00Z" }, { first_charge_at: "invalid" },
  ];
  for (const change of changes) assert.equal(matchesTrialDisclosure(shown, { ...shown, ...change }), false, JSON.stringify(change));
});

test("dates are compared in the billing timezone, including midnight", () => {
  assert.equal(matchesTrialDisclosure(shown, { ...shown, first_charge_at: "2026-10-31T23:30:00Z" }), false);
});

test("missing or invalid quote amounts never count as a valid disclosure", () => {
  for (const change of [{ per_month_agorot: null }, { first_charge_agorot: null }, { charge_today_agorot: null }, { trial_days: 0 }]) {
    const q = { ...shown, ...change };
    assert.equal(isTrialDisclosure(q), false);
    assert.equal(matchesTrialDisclosure(q, shown), false);
  }
});
