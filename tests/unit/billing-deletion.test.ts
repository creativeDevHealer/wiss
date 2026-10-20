import { test } from "node:test";
import assert from "node:assert/strict";
import { cancelDeletedWorkspaceSubscription } from "../../src/lib/server/billingDeletion";
import type { Db } from "../../src/lib/server/db";
import type { PspSubscription } from "../../src/lib/server/adapters/psp";

function setup(eligible = true, remoteStatus: string | null = "trialing") {
  const calls: string[] = [];
  const writes: readonly unknown[][] = [];
  const db = {
    async maybe(sql: string, args: readonly unknown[]) {
      assert.match(sql, /w\.deleted_at is not null/);
      assert.match(sql, /s\.workspace_id = \$1/);
      assert.deepEqual(args, ["workspace"]);
      return eligible ? { psp_subscription_id: "sub_expected" } : null;
    },
    async query(sql: string, args: readonly unknown[]) {
      calls.push("persist");
      assert.match(sql, /psp_subscription_id = \$2/);
      (writes as unknown[][]).push([...args]);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Db;
  const provider = {
    async getSubscription(id: string) {
      assert.equal(id, "sub_expected");
      calls.push("get");
      return remoteStatus ? { id, status: remoteStatus } as PspSubscription : null;
    },
    async cancelSubscriptionNow(id: string, key: string) {
      assert.equal(id, "sub_expected");
      assert.equal(key, "workspace-deleted:workspace:sub_expected");
      calls.push("cancel");
      return { id, status: "canceled" } as PspSubscription;
    },
  };
  return { db, provider, calls, writes };
}

test("a live/transferred workspace never reaches the payment provider", async () => {
  const h = setup(false);
  assert.equal(await cancelDeletedWorkspaceSubscription(h.db, h.provider, "workspace"), false);
  assert.deepEqual(h.calls, []);
});

test("deleted trial is canceled remotely before local state is marked", async () => {
  const h = setup();
  assert.equal(await cancelDeletedWorkspaceSubscription(h.db, h.provider, "workspace"), true);
  assert.deepEqual(h.calls, ["get", "cancel", "persist"]);
  assert.deepEqual(h.writes, [["workspace", "sub_expected"]]);
});

for (const status of ["canceled", "incomplete_expired", null]) {
  test(`retry reconciles an already ended subscription (${status}) without canceling again`, async () => {
    const h = setup(true, status);
    await cancelDeletedWorkspaceSubscription(h.db, h.provider, "workspace");
    assert.deepEqual(h.calls, ["get", "persist"]);
  });
}

test("provider failure leaves local billing live for retry, never falsely marks canceled", async () => {
  const h = setup();
  h.provider.cancelSubscriptionNow = async () => { throw new Error("provider unavailable"); };
  await assert.rejects(cancelDeletedWorkspaceSubscription(h.db, h.provider, "workspace"), /provider unavailable/);
  assert.deepEqual(h.writes, []);
});

test("unexpected provider response does not confirm cancellation", async () => {
  const h = setup();
  h.provider.cancelSubscriptionNow = async () => ({ id: "sub_expected", status: "trialing" } as PspSubscription);
  await assert.rejects(cancelDeletedWorkspaceSubscription(h.db, h.provider, "workspace"), /not confirmed/);
  assert.deepEqual(h.writes, []);
});
