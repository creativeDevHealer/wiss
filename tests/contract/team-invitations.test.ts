import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Principal } from "../../src/lib/server/auth";
import { inviteWorkspaceMember } from "../../src/lib/server/api/account";
import { acceptWorkspaceInvitation } from "../../src/lib/server/api/team";
import { ProblemError } from "../../src/lib/server/problem";

const ADMIN = "01M35E3HG60SF00ZGATDHT82YQ";
const INVITEE = "01M35E3HG60SF00ZGATDHT82YR";
const WORKSPACE = "01M35E3HG60SF00ZGATDHT82YS";
const MEMBERSHIP = "01M35E3HG60SF00ZGATDHT82YT";
const principal = (role: Principal["role"] = "admin"): Principal => ({
  userId: ADMIN, workspaceId: WORKSPACE, role, email: "admin@example.com",
  planCode: "business", aal: "aal1", mfaEnabled: false,
});

interface Answer {
  rows?: unknown[];
  rowCount?: number;
}

async function withPools(
  apiAnswer: (sql: string, params: readonly unknown[]) => Answer,
  serviceAnswer: (sql: string, params: readonly unknown[]) => Answer,
  run: () => Promise<void>,
) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const unexpected: string[] = [];
  const pool = (answer: typeof apiAnswer) => ({
    async connect() {
      return {
        release() {},
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|begin;|commit|rollback)/i.test(sql)) return { rows: [], rowCount: 0 };
          try {
            const result = answer(sql, params);
            return { rows: result.rows ?? [], rowCount: result.rowCount ?? result.rows?.length ?? 0 };
          } catch (err) {
            unexpected.push(sql);
            throw err;
          }
        },
      };
    },
  }) as unknown as Pool;
  pools.api = pool(apiAnswer);
  pools.service = pool(serviceAnswer);
  try { await run(); }
  finally {
    Object.assign(pools, before);
    assert.deepEqual(unexpected, [], "unexpected database operations");
  }
}

function sideEffects(accountId: string | null, jobs: unknown[]) {
  return (sql: string, params: readonly unknown[]): Answer => {
    if (sql.startsWith("select id from app.users where email")) return { rows: accountId ? [{ id: accountId }] : [] };
    if (sql.includes("insert into jobs.queue")) { jobs.push(JSON.parse(String(params[1]))); return { rowCount: 1 }; }
    if (sql.includes("insert into app.audit_log")) return { rowCount: 1 };
    throw new Error(`Unexpected service query: ${sql}`);
  };
}

test("admins can invite a new address with a role and an email delivery job", async () => {
  const jobs: unknown[] = [];
  let insert: readonly unknown[] = [];
  await withPools((sql, params) => {
    if (sql.includes("select w.name, w.seat_limit")) return { rows: [{ name: "Wiss Team", seat_limit: 10, used: 3, inviter: "Admin" }] };
    if (sql.includes("from app.memberships") && sql.includes("order by revoked_at")) return { rows: [] };
    if (sql.includes("insert into app.memberships")) { insert = params; return { rows: [{ id: MEMBERSHIP }] }; }
    throw new Error(`Unexpected API query: ${sql}`);
  }, sideEffects(null, jobs), async () => {
    assert.deepEqual(await inviteWorkspaceMember(principal(), { email: " Person@Example.com ", role: "viewer" }), {
      membership_id: MEMBERSHIP, email: "person@example.com", role: "viewer", status: "pending", has_account: false,
    });
  });
  assert.deepEqual(insert, [WORKSPACE, null, "viewer", ADMIN, "person@example.com"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], {
    kind: "workspace_invite", membership_id: MEMBERSHIP, workspace_id: WORKSPACE,
    workspace_name: "Wiss Team", inviter_name: "Admin", email: "person@example.com",
    sent_at: (jobs[0] as { sent_at: string }).sent_at,
  });
  assert.ok(Number.isFinite(Date.parse((jobs[0] as { sent_at: string }).sent_at)));
});

test("a pending invitation can be refreshed without consuming another full seat", async () => {
  const jobs: unknown[] = [];
  let update: readonly unknown[] = [];
  await withPools((sql, params) => {
    if (sql.includes("select w.name, w.seat_limit")) return { rows: [{ name: "Wiss Team", seat_limit: 3, used: 3, inviter: "Admin" }] };
    if (sql.includes("from app.memberships") && sql.includes("order by revoked_at")) {
      return { rows: [{ id: MEMBERSHIP, accepted_at: null, revoked_at: null, live: true }] };
    }
    if (sql.includes("update app.memberships")) { update = params; return { rows: [{ id: MEMBERSHIP }] }; }
    throw new Error(`Unexpected API query: ${sql}`);
  }, sideEffects(null, jobs), async () => {
    const result = await inviteWorkspaceMember(principal(), { email: "person@example.com" });
    assert.equal(result.membership_id, MEMBERSHIP);
    assert.equal(result.role, "member");
  });
  assert.deepEqual(update, [MEMBERSHIP, "member", ADMIN, "person@example.com"]);
  assert.equal(jobs.length, 1);
});

test("seat limits and existing memberships fail before email delivery", async () => {
  for (const scenario of ["seat", "member"] as const) {
    const jobs: unknown[] = [];
    await withPools((sql) => {
      if (sql.includes("select w.name, w.seat_limit")) return { rows: [{ name: "Wiss Team", seat_limit: 3, used: 3, inviter: "Admin" }] };
      if (sql.includes("from app.memberships") && sql.includes("order by revoked_at")) {
        return { rows: scenario === "member" ? [{ id: MEMBERSHIP, accepted_at: "2026-09-01", revoked_at: null, live: true }] : [] };
      }
      throw new Error(`Unexpected API query: ${sql}`);
    }, sideEffects(scenario === "member" ? INVITEE : null, jobs), async () => {
      await assert.rejects(
        inviteWorkspaceMember(principal(), { email: "person@example.com" }),
        (err: unknown) => err instanceof ProblemError && err.code === "conflict" &&
          (err.meta.code === (scenario === "member" ? "already_member" : "seat_limit_reached")),
      );
    });
    assert.equal(jobs.length, 0);
  }
});

test("non-admins and malformed addresses are rejected before database access", async () => {
  await withPools(() => { throw new Error("API should not be called"); }, () => { throw new Error("service should not be called"); }, async () => {
    await assert.rejects(inviteWorkspaceMember(principal("member"), { email: "person@example.com" }), (err: unknown) => err instanceof ProblemError && err.status === 403);
    await assert.rejects(inviteWorkspaceMember(principal(), { email: "not-an-email" }), (err: unknown) => err instanceof ProblemError && err.status === 422);
  });
});

test("the addressed account can accept an invitation and activate its workspace", async () => {
  const writes: { sql: string; params: readonly unknown[] }[] = [];
  await withPools(() => { throw new Error("API pool should not be called"); }, (sql, params) => {
    if (sql.startsWith("select id, workspace_id, role from app.memberships")) {
      assert.deepEqual(params, [MEMBERSHIP, ADMIN, "admin@example.com"]);
      return { rows: [{ id: MEMBERSHIP, workspace_id: WORKSPACE, role: "viewer" }] };
    }
    if (sql.startsWith("select id, (revoked_at is null) as active")) return { rows: [] };
    if (sql.startsWith("update app.memberships set user_id")) { writes.push({ sql, params }); return { rowCount: 1 }; }
    if (sql.startsWith("insert into app.user_preferences")) { writes.push({ sql, params }); return { rowCount: 1 }; }
    if (sql.includes("insert into app.audit_log")) return { rowCount: 1 };
    throw new Error(`Unexpected service query: ${sql}`);
  }, async () => {
    assert.deepEqual(await acceptWorkspaceInvitation(principal(), MEMBERSHIP), { workspace_id: WORKSPACE });
  });
  assert.deepEqual(writes.map(write => write.params), [
    [MEMBERSHIP, ADMIN],
    [ADMIN, WORKSPACE],
  ]);
});
