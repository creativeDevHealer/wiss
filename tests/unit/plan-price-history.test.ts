import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyItems, subscribedTotal } from "../../src/lib/server/plan-price-items";
import { resolveMirroredPlan } from "../../src/lib/server/plan-resolution";
import type { Db } from "../../src/lib/server/db";

test("an old subscribed price wins over stale Business metadata after the catalogue changes", async () => {
  const db = { async query(sql: string, args: unknown[]) {
    assert.match(sql, /app\.plan_price_history/);
    assert.deepEqual(args, [["old_pro", "old_seat"]]);
    return { rows: [
      { code: "pro", psp_price_monthly: "old_pro", psp_price_annual: null, psp_price_seat_monthly: null, psp_price_seat_annual: null },
      { code: "pro", psp_price_monthly: null, psp_price_annual: null, psp_price_seat_monthly: "old_seat", psp_price_seat_annual: null },
    ] };
  } } as unknown as Db;
  const result = await classifyItems(db, [
    { id: "base", priceId: "old_pro", quantity: 1 },
    { id: "seat", priceId: "old_seat", quantity: 2 },
  ]);
  assert.deepEqual(resolveMirroredPlan({ billed: result.base, metadata: { plan_code: "business" }, existing: null }), { planCode: "pro", interval: "monthly" });
  assert.equal(result.base?.id, "base");
  assert.equal(result.seat?.quantity, 2);
});

test("annual reminders use the grandfathered yearly amount once, including seat quantity", () => {
  assert.equal(subscribedTotal([
    { id: "base", priceId: "old_annual", quantity: 1, unitAmount: 34800, currency: "ils" },
    { id: "seat", priceId: "seat_annual", quantity: 2, unitAmount: 22800, currency: "ils" },
  ]), 80400);
});

test("unknown or mismatched billing amounts cannot become a misleading reminder", () => {
  assert.equal(subscribedTotal([]), null);
  assert.equal(subscribedTotal([{ id: "base", priceId: "old", quantity: 1 }]), null);
  assert.equal(subscribedTotal([{ id: "base", priceId: "old", quantity: 1, unitAmount: 5900, currency: "usd" }]), null);
  assert.equal(subscribedTotal([{ id: "base", priceId: "old", quantity: 1, unitAmount: 5900, currency: "ils" }]), 5900);
});
