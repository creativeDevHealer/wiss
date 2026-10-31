import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { trialActivation } from "../../src/lib/server/api/billing";
import { recordFunnel, recordFunnelInTx } from "../../src/lib/server/funnel";
import type { Db } from "../../src/lib/server/db";
import type { PspEvent, PspSubscription } from "../../src/lib/server/adapters/psp";

/**
 * trial_activated comes only from the provider's own subscription event, is
 * written inside the webhook transaction behind a savepoint, and can never
 * break the webhook — not before the migration, not on a duplicate.
 */

const WS = "01H00000000000000000000004";

const sub = (over: Partial<PspSubscription> = {}): PspSubscription => ({
  id: "sub_123",
  customerId: "cus_1",
  status: "trialing",
  currentPeriodEnd: 1_800_000_000,
  cancelAtPeriodEnd: false,
  trialEnd: 1_800_604_800,
  metadata: { workspace_id: WS, plan_code: "pro", interval: "monthly" },
  items: [],
  ...over,
});
const payload = (over: Record<string, unknown> = {}) => ({ data: { object: { livemode: true, trial_start: 1_800_000_000, ...over } } });

test("a provider subscription event that is trialing is a trial activation, with its livemode and length", () => {
  const t = trialActivation({ type: "subscription.changed", subscription: sub() }, payload());
  assert.ok(t);
  assert.equal(t.livemode, true);
  assert.equal(t.meta.trial_days, 7);
  assert.equal(t.meta.interval, "monthly");
  assert.equal(t.meta.plan_code, "pro");
});

test("a test-mode event is recorded as such, never as live", () => {
  const t = trialActivation({ type: "subscription.changed", subscription: sub() }, payload({ livemode: false }));
  assert.equal(t?.livemode, false);
});

test("nothing else is a trial activation: active, cancelled, no trial end, checkout or invoice events", () => {
  assert.equal(trialActivation({ type: "subscription.changed", subscription: sub({ status: "active" }) }, payload()), null);
  assert.equal(trialActivation({ type: "subscription.changed", subscription: sub({ trialEnd: null }) }, payload()), null);
  assert.equal(trialActivation({ type: "subscription.deleted", subscription: sub() }, payload()), null);
  const checkout = {
    type: "checkout.completed",
    mode: "subscription",
    checkoutId: "cs_1",
    customerId: null,
    subscriptionId: "sub_123",
    paymentRef: null,
    amountTotal: 0,
    currency: "ils",
    clientReferenceId: WS,
    metadata: {},
  } as PspEvent;
  assert.equal(trialActivation(checkout, payload()), null);
});

/** A transaction handle that records statements and can fail the insert. */
function fakeTx(insert: () => { rows: unknown[]; rowCount: number }) {
  const calls: string[] = [];
  const db = {
    async query(sql: string) {
      calls.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (/insert into app\.funnel_events/.test(sql)) return insert();
      return { rows: [], rowCount: 0 };
    },
    one: async () => ({}),
    maybe: async () => null,
  } as unknown as Db;
  return { db, calls };
}

test("inside the webhook transaction: savepoint, insert, release — and the new row id only the first time", async () => {
  const first = fakeTx(() => ({ rows: [{ id: "x" }], rowCount: 1 }));
  assert.equal(await recordFunnelInTx(first.db, { event: "trial_activated", workspaceId: WS }), "x");
  assert.deepEqual(first.calls, ["savepoint funnel_event", "insert into app.funnel_events", "release savepoint funnel_event"]);

  const duplicate = fakeTx(() => ({ rows: [], rowCount: 0 })); // on conflict do nothing
  assert.equal(await recordFunnelInTx(duplicate.db, { event: "trial_activated", workspaceId: WS }), null);
});

test("before the migration (relation missing) the savepoint is rolled back and the webhook carries on", async () => {
  const missing = fakeTx(() => {
    throw Object.assign(new Error('relation "app.funnel_events" does not exist'), { code: "42P01" });
  });
  assert.equal(await recordFunnelInTx(missing.db, { event: "trial_activated", workspaceId: WS }), null);
  assert.deepEqual(missing.calls, ["savepoint funnel_event", "insert into app.funnel_events", "rollback to savepoint"]);
});

test("outside a transaction, a missing table or a database error is swallowed, never thrown", async () => {
  const g = globalThis as typeof globalThis & { __wissPools?: { api: Pool | null; service: Pool | null } };
  g.__wissPools ??= { api: null, service: null };
  const before = { ...g.__wissPools };
  const failing = {
    async connect() {
      return {
        async query(sql: string) {
          if (/insert into app\.funnel_events/.test(sql)) throw Object.assign(new Error("missing"), { code: "42P01" });
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  g.__wissPools.api = failing;
  g.__wissPools.service = failing;
  try {
    assert.equal(await recordFunnel({ event: "signup", userId: "01H00000000000000000000001", workspaceId: WS }), false);
  } finally {
    g.__wissPools.api = before.api;
    g.__wissPools.service = before.service;
  }
});

test("/me offers a trial for StartTrial only when the rule allows: never a backfilled or ended one", async () => {
  const { unreportedTrialEvent } = await import("../../src/lib/server/api/auth");
  const g = globalThis as typeof globalThis & { __wissPools?: { api: Pool | null; service: Pool | null } };
  g.__wissPools ??= { api: null, service: null };
  const before = { ...g.__wissPools };
  const now = Date.parse("2026-11-01T12:00:00Z");
  let row: Record<string, unknown> | null = null;
  const pool = {
    async connect() {
      return {
        async query(sql: string) {
          if (/from app\.funnel_events f/.test(sql)) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  g.__wissPools.api = pool;
  g.__wissPools.service = pool;
  const base = {
    id: "01H0000000000000000000000T",
    occurred_at: new Date(now - 60_000),
    livemode: true,
    meta_reported_at: null,
    backfilled: false,
    status: "trialing",
    trial_end: new Date(now + 6 * 86_400_000),
  };
  try {
    row = base;
    assert.equal(await unreportedTrialEvent(WS, now), base.id);
    row = { ...base, backfilled: true };
    assert.equal(await unreportedTrialEvent(WS, now), null, "migration backfill");
    row = { ...base, backfilled: true, occurred_at: new Date(now - 9 * 86_400_000), status: "canceled", trial_end: new Date(now - 2 * 86_400_000) };
    assert.equal(await unreportedTrialEvent(WS, now), null, "historical, ended and cancelled");
    row = { ...base, occurred_at: new Date(now - 2 * 86_400_000) };
    assert.equal(await unreportedTrialEvent(WS, now), null, "real webhook trial, but not new");
    row = null;
    assert.equal(await unreportedTrialEvent(WS, now), null);
  } finally {
    g.__wissPools.api = before.api;
    g.__wissPools.service = before.service;
  }
});
