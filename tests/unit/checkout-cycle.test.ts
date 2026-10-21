import { test } from "node:test";
import assert from "node:assert/strict";
import { checkoutTarget } from "../../src/lib/checkout";
import { billingCycleFromQuery } from "../../src/lib/billing-cycle";

test("onboarding and direct checkout links default to annual", () => {
  assert.deepEqual(checkoutTarget("/checkout?plan=pro"), { plan: "pro", interval: "annual" });
  assert.equal(billingCycleFromQuery(null), "annual");
});

test("an explicit monthly selection survives the checkout handoff", () => {
  assert.deepEqual(checkoutTarget("/checkout?plan=business&interval=monthly"), {
    plan: "business", interval: "monthly",
  });
  assert.equal(billingCycleFromQuery("monthly"), "monthly");
  assert.deepEqual(checkoutTarget("/checkout?plan=pro&interval=annual"), {
    plan: "pro", interval: "annual",
  });
});

test("non-checkout destinations and links without a plan do not start checkout", () => {
  assert.equal(checkoutTarget("/pricing"), null);
  assert.equal(checkoutTarget("/checkout?interval=annual"), null);
});
