import "./env/billing-consent";
import { test } from "node:test";
import assert from "node:assert/strict";
import { refundQuote, recordRefund, cancellationFee } from "../../src/lib/server/api/subscription";
import { requireAdmin, type Principal } from "../../src/lib/server/auth";
import type { Db } from "../../src/lib/server/db";

const DAY = 86_400_000;
const PAID = new Date("2026-10-27T10:00:00Z");
const first = {
  id: "01FIRST0000000000000000001", workspace_id: "01WORK00000000000000000001",
  kind: "subscription" as const, psp_payment_ref: "pi_first", description: "Pro",
  amount_agorot: 94800, currency: "ILS", hours: null, topup_period: null,
  paid_at: PAID, refunded_agorot: 0,
};

function database(firstId: string | null = first.id, balance = 0) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const db = {
    async maybe(sql: string, params: readonly unknown[]) {
      calls.push({ sql, params });
      return firstId ? { id: firstId } : null;
    },
    async one(sql: string, params: readonly unknown[]) {
      calls.push({ sql, params });
      return { balance };
    },
    async query(sql: string, params: readonly unknown[]) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  } as unknown as Db;
  return { db, calls };
}

test("first paid subscription charge is refunded in full, even with all usage consumed", async () => {
  const { db, calls } = database(first.id, 0);
  const quote = await refundQuote(db, first, PAID.getTime() + 13 * DAY);
  assert.equal(quote.refundable, true);
  assert.equal(quote.refund_agorot, 94800);
  assert.equal(quote.fee_agorot, 0);
  assert.equal(quote.unused_seconds, null);
  assert.equal(calls.length, 1, "subscription guarantee never queries or deducts usage");
  assert.deepEqual(calls[0].params, [first.workspace_id]);
  assert.match(calls[0].sql, /where workspace_id = \$1 and kind = 'subscription' and amount_agorot > 0/);
  assert.match(calls[0].sql, /order by paid_at asc, id asc limit 1/);
  assert.doesNotMatch(calls[0].sql, /refunded_agorot\s*=/, "a prior refund does not reset first-payment eligibility");
});

test("the 14-day window starts at the actual payment and includes its exact boundary", async () => {
  const { db } = database();
  const atBoundary = await refundQuote(db, first, PAID.getTime() + 14 * DAY);
  assert.equal(atBoundary.refund_agorot, first.amount_agorot);
  const after = await refundQuote(db, first, PAID.getTime() + 14 * DAY + 1);
  assert.equal(after.refundable, false);
  assert.equal(after.reason, "window_closed");
  assert.equal(after.refund_agorot, 0);
});

test("a renewal or a new subscription after an earlier refunded charge keeps the regular fee", async () => {
  const { db } = database("01OLDER0000000000000000001");
  const quote = await refundQuote(db, first, PAID.getTime() + DAY);
  assert.equal(quote.refund_agorot, first.amount_agorot - cancellationFee(first.amount_agorot));
  assert.equal(quote.fee_agorot, cancellationFee(first.amount_agorot));
});

test("missing first-payment evidence never grants a fee waiver", async () => {
  const { db } = database(null);
  const quote = await refundQuote(db, first, PAID.getTime() + DAY);
  assert.equal(quote.fee_agorot, cancellationFee(first.amount_agorot));
});

test("top-ups and auto-recharges retain the unused-hours refund and fee", async () => {
  for (const kind of ["topup", "auto_recharge"] as const) {
    const { db, calls } = database(first.id, 3600);
    const quote = await refundQuote(db, { ...first, kind, amount_agorot: 10000, hours: 2, topup_period: "2026-10" }, PAID.getTime() + DAY);
    assert.equal(quote.refund_agorot, 4500);
    assert.equal(quote.fee_agorot, 500);
    assert.equal(quote.unused_seconds, 3600);
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /quota_ledger/);
  }
});

test("a refunded payment cannot be refunded again", async () => {
  const { db, calls } = database();
  const quote = await refundQuote(db, { ...first, refunded_agorot: first.amount_agorot }, PAID.getTime() + DAY);
  assert.equal(quote.refundable, false);
  assert.equal(quote.reason, "already_refunded");
  assert.equal(quote.refund_agorot, 0);
  assert.equal(calls.length, 0);
});

test("recording a repeated provider refund stays capped and never adds the amount twice", async () => {
  const { db, calls } = database();
  await recordRefund(db, first.id, first.amount_agorot, "re_first");
  await recordRefund(db, first.id, first.amount_agorot, "re_first");
  const writes = calls.filter(({ sql }) => /update app.billing_charges/.test(sql));
  assert.equal(writes.length, 2);
  for (const call of writes) {
    assert.match(call.sql, /least\(amount_agorot, greatest\(refunded_agorot, \$2\)\)/);
    assert.deepEqual(call.params, [first.id, first.amount_agorot]);
  }
});

test("billing refunds retain admin-only authorization", () => {
  const principal = { role: "admin" } as Principal;
  assert.doesNotThrow(() => requireAdmin(principal));
  for (const role of ["member", "viewer"] as const) {
    assert.throws(() => requireAdmin({ ...principal, role }), (error: unknown) => (error as { status?: number }).status === 403);
  }
});
