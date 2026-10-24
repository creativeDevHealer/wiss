import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { requirePlatformAdmin } from "../../src/lib/server/api/admin";
import { env } from "../../src/lib/server/env";
import type { Principal } from "../../src/lib/server/auth";

test("typed admin address cannot grant platform access without mailbox proof", async () => {
  const pools = (globalThis as unknown as { __wissPools: { service: Pool | null } }).__wissPools;
  const previousPool = pools.service;
  const previousAllowlist = env.adminEmails;
  let verified = false;
  let queries = 0;
  pools.service = { connect: async () => ({
    query: async (sql: string, params?: unknown[]) => {
      if (!sql.includes("email_verified_at")) return { rows: [], rowCount: 0 };
      queries++;
      assert.deepEqual(params, ["test-user", "admin@example.test"]);
      return { rows: [{ verified }], rowCount: 1 };
    }, release() {},
  }) } as unknown as Pool;
  Object.defineProperty(env, "adminEmails", { value: "admin@example.test", configurable: true });
  const principal = { userId: "test-user", email: "admin@example.test" } as Principal;
  try {
    await assert.rejects(requirePlatformAdmin(principal), /proof/);
    verified = true;
    await requirePlatformAdmin(principal);
    await assert.rejects(requirePlatformAdmin({ ...principal, email: "other@example.test" }), /platform-admin/);
    assert.equal(queries, 2);
  } finally {
    pools.service = previousPool;
    Object.defineProperty(env, "adminEmails", { value: previousAllowlist, configurable: true });
  }
});
