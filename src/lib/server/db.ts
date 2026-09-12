import "server-only";
import pg, { type Pool, type PoolClient, type QueryResultRow } from "pg";
import { env } from "./env";
import { errorFields, log } from "./log";

/**
 * Database access. §5.2, §5.3
 *
 * Two pools, and the difference between them is the whole authorization model:
 *
 *   withUser(userId, fn)   Opens a transaction, assumes the `wiss_api` role and
 *                          sets `app.user_id`. That role cannot bypass RLS, so
 *                          every policy in 0007_rls.sql binds. This is the only
 *                          way a request handler may reach the database.
 *
 *   withService(fn)        Connects as the owner and bypasses RLS, because
 *                          workers legitimately act across tenants. §5.3 makes
 *                          this the privileged surface of the system and
 *                          governs it with three rules; `assertTenantScoped`
 *                          below is the enforcement of the third.
 *
 * Neither pool is created at import time. A module-level connection would make
 * a build-time import of a route file open a socket, and in serverless it would
 * do so on a runtime that is about to be frozen.
 */

// pg returns bigint (int8) as a string to avoid precision loss. Every int8 in
// this schema — quota seconds, media bytes — is comfortably inside Number's
// safe range, and a silent string where a number is expected causes arithmetic
// bugs that survive code review. Parse them.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));
// numeric stays a string: it is arbitrary-precision by definition.

/**
 * The pools live on globalThis, not in module scope, so they survive hot
 * reload. In development every edit to a server file re-evaluates this module;
 * module-level pools were then orphaned — never used again, but each still
 * holding its idle connections until they timed out. Supabase's session pooler
 * admits 15 clients in total, so a few reloads exhausted it (EMAXCONNSESSION)
 * and every new connection — the app's, the tests', psql's — was refused.
 */
const pools = ((globalThis as { __wissPools?: { api: Pool | null; service: Pool | null } })
  .__wissPools ??= { api: null, service: null });

function ssl(url: string) {
  if (env.databaseCaCert) {
    // Production: pin the provider's CA. `DATABASE_CA_CERT` holds the PEM.
    return { ca: env.databaseCaCert, rejectUnauthorized: true };
  }
  // Supabase's pooler presents a self-signed chain. Accepting it keeps the
  // channel encrypted but unauthenticated, which is acceptable for development
  // and is called out in supabase/README.md as something to fix before launch.
  return url.includes("supabase.") ? { rejectUnauthorized: false } : undefined;
}

function createPool(url: string, max: number): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    ssl: ssl(url),
    max,
    // Five minutes, not thirty seconds. A new connection is TCP, TLS and SCRAM
    // through the pooler — 2.5–3.8s measured from a client far from the
    // database — and at 30s every page load after a short pause paid it again,
    // once per connection it needed. Not longer: in session mode each idle
    // connection holds one of the pooler's 15 client slots, so idle time is a
    // budget, not free. keepAlive stops a NAT or the pooler from silently
    // dropping a socket that is idle but still wanted.
    idleTimeoutMillis: 5 * 60_000,
    keepAlive: true,
    connectionTimeoutMillis: 10_000,
    // A request that has not produced a row in 20s is not going to.
    statement_timeout: 20_000,
    application_name: "wiss-app",
  });
  // An error on an idle client must not take the process down. Through the
  // redacting logger: a driver error can quote the connection string.
  pool.on("error", (err) => log.error("idle database client error", { err: errorFields(err) }));
  return pool;
}

function getApiPool(): Pool {
  pools.api ??= createPool(env.databaseUrl, env.databasePoolMax);
  return pools.api;
}

function getServicePool(): Pool {
  // In a split deployment these are different clusters *and* different
  // credentials. In single-process development they are the same string; the
  // role assumed per transaction is what still separates them.
  //
  // Sized against the session pooler's 15-client cap: 5 API + 3 service is 8
  // per process, leaving room for the worker, the test suites and psql. Three,
  // not two: every request resolves its principal here, and the dashboard
  // fires five at once.
  pools.service ??= createPool(env.workerDatabaseUrl, Math.max(3, env.databasePoolMax >> 1));
  return pools.service;
}

/** Minimal surface a repository needs. Both `withUser` and `withService` supply it. */
export interface Db {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number }>;
  /** Exactly one row, or a throw. For lookups whose absence is a bug, not a 404. */
  one<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T>;
  /** The first row or null. */
  maybe<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T | null>;
}

function wrap(client: PoolClient): Db {
  return {
    async query(text, params) {
      const res = await client.query(text, params as unknown[]);
      return { rows: res.rows, rowCount: res.rowCount ?? 0 };
    },
    async one(text, params) {
      const res = await client.query(text, params as unknown[]);
      if (res.rows.length !== 1) {
        throw new Error(`Expected exactly one row, got ${res.rows.length}`);
      }
      return res.rows[0];
    },
    async maybe(text, params) {
      const res = await client.query(text, params as unknown[]);
      return res.rows[0] ?? null;
    },
  };
}

/**
 * Runs `fn` inside a transaction scoped to one user, with RLS in force.
 *
 * `set local` ties both settings to the transaction, so a pooled connection
 * handed to the next request cannot inherit this user's identity — the failure
 * mode that makes connection pooling and row-level security dangerous together.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getApiPool().connect();
  try {
    // One round trip, not three. A multi-statement query cannot take bound
    // parameters, so the id is interpolated — and checked first: a ULID is 26
    // characters of [0-9A-Z], and nothing that passes can close the literal.
    if (!/^[0-9A-Z]{26}$/.test(userId)) {
      throw new Error("withUser: user id is not a ULID");
    }
    await client.query(
      `begin; set local role wiss_api; select set_config('app.user_id', '${userId}', true)`,
    );
    const result = await fn(wrap(client));
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs `fn` with RLS bypassed. Workers, authentication (which must read
 * credentials before any user identity exists) and webhook application.
 *
 * §5.3 rule 3: any query here without a tenant predicate must be justified in a
 * comment naming the reason.
 */
export async function withService<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getServicePool().connect();
  try {
    return await fn(wrap(client));
  } finally {
    client.release();
  }
}

/** As `withService`, but transactional. Used by the ledger and the state machine. */
export async function withServiceTx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getServicePool().connect();
  try {
    await client.query("begin");
    const result = await fn(wrap(client));
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * A worker transaction for one tenant's job. §5.3 rule 1.
 *
 * Be clear about what this does and does not do. It runs on the service pool,
 * which bypasses row-level security, and no policy reads `app.workspace_id` —
 * so the setting restricts nothing by itself. It records which tenant the
 * transaction is for (visible in pg_stat_activity and to any trigger that
 * wants it); the boundary is still the `workspace_id = $n` predicate that every
 * statement inside must carry, and scripts/check-tenancy.mjs requires each call
 * to say so.
 */
export async function withWorkspace<T>(
  workspaceId: string,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  // tenancy: exempt — the withWorkspace helper itself; each caller's statements carry the predicate.
  return withServiceTx(async (db) => {
    await db.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
    return fn(db);
  });
}

/**
 * Serialises the read-check-hold sequence for one workspace. §14.3
 *
 * Several bots can be dispatched simultaneously and each checks the balance
 * before holding; without this they can collectively overdraw. The lock is
 * transaction-scoped and per workspace, so it is released at commit and never
 * becomes a global bottleneck.
 */
export async function lockWorkspace(db: Db, workspaceId: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtext($1))", [`quota:${workspaceId}`]);
}

/** Closes both pools. For the worker's shutdown path and for tests. */
export async function closePools(): Promise<void> {
  await Promise.all([pools.api?.end(), pools.service?.end()]);
  pools.api = null;
  pools.service = null;
}
