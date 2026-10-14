import "server-only";
import { createHash } from "node:crypto";
import { after } from "next/server";
import { withService } from "../db";
import { isUlid } from "../crypto";
import { BUCKETS, getObject, putObject, removeObjects } from "../storage";
import { errorFields, log } from "../log";
import type { CapturedSnapshot } from "./snapshots";

/**
 * Raw live-snapshot capture, for operators. docs/runbooks.md
 *
 * An operator arms capture for one meeting or for the next meetings of one
 * owner (POST /ops/live-capture). While armed, every Skribby live snapshot
 * Wiss reads anyway — the live view's poll, capture_scan's presence check —
 * is also kept as it arrived: the raw `transcripts` array, its arrival time,
 * de-duplicated by content, up to the arm's cap. Nothing extra is asked of
 * Skribby, and the poll never waits: the write runs after the response, and a
 * failure is logged and dropped.
 *
 * Snapshots are meeting content. They are objects in the private exports
 * bucket under the session's own prefix ({workspace}/{session}/diag-live-…),
 * so deleting the meeting or the account removes them (§21.2), indexed by
 * app.ops_live_snapshots, which only the service pool can read, and deleted
 * after the arm's retention (default 14 days) by maintenance.diagnostics_purge.
 */

export interface LiveCaptureArm {
  id: string;
  max_snapshots: number;
  retention_days: number;
  workspace_id: string;
}

/** Whether anything is armed at all, rechecked this often per instance. */
const ANY_TTL_MS = 30_000;
/** Per session, the arm that applies (or none), rechecked this often. */
const SESSION_TTL_MS = 30_000;

const holder = globalThis as {
  __wissLiveCapture?: {
    any: { at: number; armed: boolean };
    sessions: Map<string, { at: number; arm: LiveCaptureArm | null }>;
    lastHash: Map<string, string>;
  };
};
const state = (holder.__wissLiveCapture ??= { any: { at: 0, armed: false }, sessions: new Map(), lastHash: new Map() });

/** Forgets the cached arm state, so an arm or disarm on this instance applies at once. */
export function resetLiveCaptureCache(): void {
  state.any = { at: 0, armed: false };
  state.sessions.clear();
}

async function anyArmed(): Promise<boolean> {
  const now = Date.now();
  if (now - state.any.at < ANY_TTL_MS) return state.any.armed;
  // Cached before the read, so concurrent polls ask once; a failed read (the
  // database down, migration 0054 not applied yet) is not asked again for five
  // minutes, so the live poll never pays for it and the log says it once.
  state.any = { at: now, armed: false };
  let row: { armed: boolean };
  try {
    // tenancy: exempt — whether any operator capture is armed; reads no tenant data.
    row = await withService((db) =>
      db.one<{ armed: boolean }>(
        "select exists (select 1 from app.ops_live_captures where disarmed_at is null and expires_at > now()) as armed",
      ),
    );
  } catch (err) {
    state.any = { at: now + 5 * 60_000 - ANY_TTL_MS, armed: false };
    throw err;
  }
  state.any = { at: now, armed: row.armed };
  return row.armed;
}

/** The arm covering a session: one naming it, else one naming its owner. */
export async function armFor(sessionId: string): Promise<LiveCaptureArm | null> {
  if (!(await anyArmed())) return null;
  const now = Date.now();
  const cached = state.sessions.get(sessionId);
  if (cached && now - cached.at < SESSION_TTL_MS) return cached.arm;
  state.sessions.set(sessionId, { at: now, arm: null });
  if (state.sessions.size > 500) {
    for (const [key, entry] of state.sessions) if (now - entry.at > SESSION_TTL_MS) state.sessions.delete(key);
  }
  // Tenant predicate: the one session by primary key; the arm names it or its owner.
  const arm = await withService((db) =>
    db.maybe<LiveCaptureArm>(
      `select c.id, c.max_snapshots, c.retention_days, s.workspace_id
         from app.sessions s
         join app.ops_live_captures c
           on c.session_id = s.id or (c.session_id is null and c.owner_user_id = s.owner_user_id)
        where s.id = $1 and s.deleted_at is null
          and c.disarmed_at is null and c.expires_at > now()
        order by (c.session_id is not null) desc, c.armed_at desc
        limit 1`,
      [sessionId],
    ),
  );
  state.sessions.set(sessionId, { at: now, arm });
  return arm;
}

/**
 * Keeps one live snapshot if its session is armed. Returns at once: the work
 * runs after the response (or detached, outside a request) and never throws.
 */
export function tapLiveSnapshot(sessionId: unknown, transcripts: unknown[], botStatus: string | null): void {
  if (!isUlid(sessionId)) return;
  const receivedAt = new Date();
  const work = recordSnapshot(sessionId, transcripts, botStatus, receivedAt).catch((err: unknown) =>
    log.warn("live capture write failed", { session_id: sessionId, err: errorFields(err) }),
  );
  try {
    after(() => work);
  } catch {
    // Outside a request scope the promise simply runs on.
  }
}

export async function recordSnapshot(
  sessionId: string,
  transcripts: unknown[],
  botStatus: string | null,
  receivedAt: Date,
): Promise<{ seq: number } | null> {
  const arm = await armFor(sessionId);
  if (!arm) return null;
  const content = JSON.stringify(transcripts);
  const sha256 = createHash("sha256").update(content).digest("hex");
  if (state.lastHash.get(sessionId) === sha256) return null;
  state.lastHash.set(sessionId, sha256);
  if (state.lastHash.size > 500) state.lastHash.delete(state.lastHash.keys().next().value!);

  // The row claims the next number and the content hash first; a duplicate
  // (another instance read the same snapshot) or a full cap inserts nothing.
  // Tenant predicate: the session and its workspace, from the arm lookup above.
  const row = await withService((db) =>
    db.maybe<{ seq: number; object_key: string }>(
      `with next as (
         select coalesce(max(seq), 0) + 1 as seq from app.ops_live_snapshots where session_id = $1::char(26)
       )
       insert into app.ops_live_snapshots
         (session_id, seq, capture_id, workspace_id, sha256, received_at, object_key, bytes, segments, expires_at)
       select $1::char(26), next.seq, $2::char(26), $3::char(26), $4::text, $5::timestamptz,
              $3::text || '/' || $1::text || '/diag-live-' || lpad(next.seq::text, 5, '0') || '.json',
              $6::int, $7::int, $5::timestamptz + make_interval(days => $8::int)
         from next
        where next.seq <= $9::int
       on conflict do nothing
       returning seq, object_key`,
      [sessionId, arm.id, arm.workspace_id, sha256, receivedAt.toISOString(), Buffer.byteLength(content), transcripts.length,
        arm.retention_days, arm.max_snapshots],
    ),
  );
  if (!row) return null;
  const body = JSON.stringify({ received_at: receivedAt.toISOString(), bot_status: botStatus, transcripts });
  try {
    await putObject(BUCKETS.exports, row.object_key, Buffer.from(body, "utf8"), "application/json");
  } catch (err) {
    // Tenant predicate: the row just inserted, by session and number.
    await withService((db) =>
      db.query("delete from app.ops_live_snapshots where session_id = $1 and seq = $2", [sessionId, row.seq]),
    ).catch(() => {});
    throw err;
  }
  return { seq: row.seq };
}

export interface SnapshotIndexRow {
  seq: number;
  received_at: string;
  sha256: string;
  bytes: number;
  segments: number;
  object_key: string;
  workspace_id: string;
}

export async function listSnapshots(sessionId: string): Promise<SnapshotIndexRow[]> {
  // Tenant predicate: one session's capture index, by session id (operator endpoint).
  const rows = await withService((db) =>
    db.query<SnapshotIndexRow>(
      `select seq, received_at, sha256, bytes, segments, object_key, workspace_id
         from app.ops_live_snapshots where session_id = $1 and expires_at > now() order by seq`,
      [sessionId],
    ),
  );
  return rows.rows;
}

/** One stored snapshot, as written: {received_at, bot_status, transcripts}. */
export async function readSnapshot(row: Pick<SnapshotIndexRow, "object_key">): Promise<{ received_at: string; bot_status: string | null; transcripts: unknown[] }> {
  return JSON.parse((await getObject(BUCKETS.exports, row.object_key)).toString("utf8"));
}

/** Up to `limit` snapshots of a session, read eight at a time, for the analysis. */
export async function loadSnapshots(sessionId: string, limit = 2000): Promise<CapturedSnapshot[]> {
  const index = (await listSnapshots(sessionId)).slice(0, limit);
  const out: CapturedSnapshot[] = [];
  for (let i = 0; i < index.length; i += 8) {
    const batch = await Promise.all(index.slice(i, i + 8).map(async (row) => {
      const stored = await readSnapshot(row);
      return {
        seq: row.seq,
        received_at: Date.parse(stored.received_at ?? row.received_at),
        transcripts: Array.isArray(stored.transcripts) ? stored.transcripts : [],
      };
    }));
    out.push(...batch);
  }
  return out;
}

/** Deletes expired snapshots, objects first, then spent arms. For maintenance.diagnostics_purge. */
export async function purgeLiveCaptures(): Promise<{ snapshots: number; arms: number }> {
  // tenancy: exempt — retention sweep over operator diagnostics; rows expire by time alone.
  const due = await withService((db) =>
    db.query<{ session_id: string; seq: number; object_key: string }>(
      "select session_id, seq, object_key from app.ops_live_snapshots where expires_at <= now() order by expires_at limit 1000",
    ),
  );
  let snapshots = 0;
  for (let i = 0; i < due.rows.length; i += 100) {
    const batch = due.rows.slice(i, i + 100);
    await removeObjects(BUCKETS.exports, batch.map((r) => r.object_key));
    // tenancy: exempt — the expired rows just listed, by session and number.
    const res = await withService((db) =>
      db.query(
        `delete from app.ops_live_snapshots o
          using unnest($1::char(26)[], $2::int[]) as d(session_id, seq)
          where o.session_id = d.session_id and o.seq = d.seq`,
        [batch.map((r) => r.session_id), batch.map((r) => r.seq)],
      ),
    );
    snapshots += res.rowCount;
  }
  // tenancy: exempt — operator arms past their window and retention with nothing left under them.
  const arms = await withService((db) =>
    db.query(
      `delete from app.ops_live_captures c
        where coalesce(c.disarmed_at, c.expires_at) < now() - make_interval(days => c.retention_days)
          and not exists (select 1 from app.ops_live_snapshots o where o.capture_id = c.id)`,
    ),
  );
  return { snapshots, arms: arms.rowCount };
}
