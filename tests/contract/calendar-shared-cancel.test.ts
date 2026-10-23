import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { applyCancellations } from "../../src/lib/server/workers/calendar";
import { recallBot } from "../../src/lib/server/api/integrations";

/**
 * The shared-bot cancel guard, behaviourally, through the real handlers over
 * stubbed pools (the meetstream-lifecycle pattern): one member's decline,
 * delete or move must never cancel a session another member's event still
 * rides; the check must be fail-CLOSED and must run inside the cancel's own
 * transaction under the dispatch scan's workspace lock.
 */

const WS = "01H00000000000000000000004";
const SESSION = "01H00000000000000000000003";
const EVENT_B = "01H00000000000000000000007";
const USER_B = "01H00000000000000000000002";

const integration = {
  id: "01H00000000000000000000009",
  user_id: USER_B,
  workspace_id: WS,
  kind: "google_calendar",
  external_account: null,
  sync_cursor: null,
  sync_window: null,
  // applyCancellations only reads user_id; the rest rides along.
} as Parameters<typeof applyCancellations>[0];

const cancelledRow = {
  id: SESSION,
  workspace_id: WS,
  external_bot_id: null, // no provider call to stub
  status: "cancelled",
};

async function withDatabase(
  answer: (sql: string, params: readonly unknown[]) => unknown[] | undefined,
  run: (statements: string[]) => Promise<void>,
) {
  const pools = (globalThis as typeof globalThis & { __wissPools?: { api: Pool | null; service: Pool | null } }).__wissPools ?? {
    api: null,
    service: null,
  };
  (globalThis as typeof globalThis & { __wissPools: typeof pools }).__wissPools = pools;
  const before = { ...pools };
  const statements: string[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          statements.push(sql);
          const rows = answer(sql, params) ?? [];
          return { rows, rowCount: rows.length };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try {
    await run(statements);
  } finally {
    pools.api = before.api;
    pools.service = before.service;
  }
}

const isRiderCount = (sql: string) => sql.includes("count(*)") && sql.includes("dispatched_session_id = $1");
const isCancelTransition = (sql: string) => /update app\.sessions/.test(sql) && sql.includes("status");
const isUnbind = (sql: string) => sql.includes("set dispatched_session_id = null");

test("member B's decline leaves member A's bot: blocked cancel only unbinds B's event", async () => {
  await withDatabase(
    (sql) => {
      if (sql.includes("select workspace_id from app.sessions")) return [{ workspace_id: WS }];
      if (isRiderCount(sql)) return [{ n: 1 }]; // A still rides
      if (isCancelTransition(sql)) assert.fail("the session must not be cancelled while another event rides it");
      return undefined;
    },
    async (statements) => {
      const n = await applyCancellations(integration, [{ sessionId: SESSION, eventId: EVENT_B, reason: "declined" }]);
      assert.equal(n, 0);
      assert.ok(statements.some(isUnbind), "B's own event is unbound so it cannot stay pointed at A's session");
      // The guard runs under the dispatch scan's workspace lock, before the count.
      const lockAt = statements.findIndex((s) => s.includes("pg_advisory_xact_lock"));
      const countAt = statements.findIndex(isRiderCount);
      assert.ok(lockAt !== -1 && countAt !== -1 && lockAt < countAt, "lock must be taken before the riders count");
    },
  );
});

test("the last rider's cancel goes through in the same guarded transaction", async () => {
  await withDatabase(
    (sql) => {
      if (sql.includes("select workspace_id from app.sessions")) return [{ workspace_id: WS }];
      if (isRiderCount(sql)) return [{ n: 0 }];
      if (isCancelTransition(sql)) return [cancelledRow];
      return undefined;
    },
    async (statements) => {
      const n = await applyCancellations(integration, [{ sessionId: SESSION, eventId: EVENT_B, reason: "removed" }]);
      assert.equal(n, 1);
      assert.ok(statements.some(isCancelTransition));
    },
  );
});

test("fail CLOSED: a database error while verifying cancels nothing and unbinds nothing", async () => {
  await withDatabase(
    (sql) => {
      if (sql.includes("select workspace_id from app.sessions")) return [{ workspace_id: WS }];
      if (isRiderCount(sql)) throw new Error("connection reset");
      if (isCancelTransition(sql)) assert.fail("verification that cannot run must keep the bot");
      return undefined;
    },
    async (statements) => {
      const n = await applyCancellations(integration, [{ sessionId: SESSION, eventId: EVENT_B, reason: "declined" }]);
      assert.equal(n, 0);
      assert.ok(!statements.some(isUnbind), "an unverified cancel changes nothing at all");
    },
  );
});

test("a mover blocked by riders is still unbound, so their meeting redispatches at the new time", async () => {
  await withDatabase(
    (sql) => {
      if (sql.includes("select workspace_id from app.sessions")) return [{ workspace_id: WS }];
      if (isRiderCount(sql)) return [{ n: 2 }];
      if (isCancelTransition(sql)) assert.fail("blocked recall must not cancel");
      return undefined;
    },
    async (statements) => {
      const out = await recallBot(SESSION, "scheduled", "reschedule", USER_B, EVENT_B);
      assert.deepEqual(out, { cancelled: false, freed: true });
      assert.ok(statements.some(isUnbind), "the mover's own event must be freed for the new time");
    },
  );
});

test("recall fails closed too: an error cancels and unbinds nothing", async () => {
  await withDatabase(
    (sql) => {
      if (sql.includes("select workspace_id from app.sessions")) throw new Error("db down");
      return undefined;
    },
    async (statements) => {
      const out = await recallBot(SESSION, "scheduled", "user", USER_B, EVENT_B);
      assert.deepEqual(out, { cancelled: false, freed: false });
      assert.ok(!statements.some(isUnbind));
      assert.ok(!statements.some(isCancelTransition));
    },
  );
});
