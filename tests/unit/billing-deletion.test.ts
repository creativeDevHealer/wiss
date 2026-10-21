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

import { scheduleAccountDeletion } from "../../src/lib/server/accountDeletion";
import { QUEUES } from "../../src/lib/server/jobs";

test("new deletion queues only its personal workspace, preserving transferred and historical accounts", async () => {
  const jobs: { queue: unknown; payload: Record<string, unknown> }[] = [];
  const db = { async query(sql: string, args: readonly unknown[] = []) {
    if (sql.includes("insert into jobs.queue")) jobs.push({ queue: args[0], payload: JSON.parse(String(args[1])) });
    return { rows: [], rowCount: 1 };
  }} as unknown as Db;
  await scheduleAccountDeletion(db, "new-deleting-user", {
    personal: ["new-personal-workspace"], sharedSessions: [],
    ownedTeams: [{ id: "transferred-team", name: "Team", members: 1, successor: "successor", successor_name: "Owner" }],
  }, { sharedSessions: "transfer", purgeAfter: new Date("2026-11-20T00:00:00Z"), purgeDelaySeconds: 2592000 });
  assert.deepEqual(jobs.filter(j => j.queue === QUEUES.billingDeletedWorkspace).map(j => j.payload), [{ workspace_id: "new-personal-workspace" }]);
  assert.ok(!jobs.some(j => j.queue === QUEUES.billingReconcile));
});

test("deletion without a personal workspace never requests billing cancellation", async () => {
  const queues: unknown[] = [];
  const db = { async query(sql: string, args: readonly unknown[] = []) {
    if (sql.includes("insert into jobs.queue")) queues.push(args[0]);
    return { rows: [], rowCount: 1 };
  }} as unknown as Db;
  await scheduleAccountDeletion(db, "member", { personal: [], sharedSessions: [], ownedTeams: [] }, {
    sharedSessions: "delete", purgeAfter: new Date("2026-11-20T00:00:00Z"), purgeDelaySeconds: 2592000,
  });
  assert.ok(!queues.includes(QUEUES.billingDeletedWorkspace));
  assert.ok(!queues.includes(QUEUES.billingReconcile));
});
