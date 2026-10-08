import "server-only";
import { withService, withServiceTx, type Db } from "../db";
import { QUEUES } from "../jobs";
import { BUCKETS, removeObjects, removeSessionPrefix, type Bucket } from "../storage";
import { audit } from "../audit";
import { isFlagEnabled } from "../flags";
import { rotateSecret } from "../crypto";
import { kmsReady, kmsStatus } from "../kms";
import { errorFields, log } from "../log";
import type { Handler, HandlerMap } from "./types";

/**
 * Data lifecycle: media retention, the soft-delete purge, housekeeping, key
 * rotation, and the monthly partitions the purge and audit trail depend on.
 * §21, §16.1, §4.3, §4.5
 */

const logger = log.child({ module: "retention" });

/**
 * The artefacts NFR-047 retires. Transcripts and summaries are rows, not
 * objects, and stay. Objects under a session's prefix are removed with
 * storage.removeSessionPrefix: these buckets for the media sweep, every bucket
 * for the purge.
 */
const MEDIA_BUCKETS: Bucket[] = [BUCKETS.raw, BUCKETS.canonical, BUCKETS.playback];

// ---------------------------------------------------------------------------
// Media retention. NFR-047, §21.1
// ---------------------------------------------------------------------------

/**
 * Deletes the media — and only the media — of meetings older than their
 * workspace's `media_retention_days`, keeping the transcript, summary, action
 * items and every other row. The previous sweep soft-deleted whole sessions,
 * which destroyed exactly what §21.1 says must survive ("delete the recording,
 * keep the notes").
 *
 * Only terminal sessions are touched: a meeting still in the pipeline needs its
 * media. Objects go first and keys are nulled only after they are gone, so a
 * failed delete is retried on the next run rather than leaving an object no row
 * points at.
 */
const sweepRetention: Handler = async () => {
  // tenancy: exempt — retention sweep across workspaces; each workspace's own period is applied by join, and every write below is keyed by session and workspace id.
  const due = await withService((db) =>
    db.query<{
      id: string;
      workspace_id: string;
      media_key: string | null;
      canonical_key: string | null;
      playback_key: string | null;
    }>(
      `select s.id, s.workspace_id, s.media_key, s.canonical_key, s.playback_key
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
        where w.media_retention_days is not null
          and s.deleted_at is null
          and s.media_expired_at is null
          and s.status in ('ready', 'failed', 'cancelled')
          and (s.media_key is not null or s.canonical_key is not null or s.playback_key is not null)
          and coalesce(s.ended_at, s.created_at) < now() - make_interval(days => w.media_retention_days)
        order by s.created_at
        limit 200`,
    ),
  );

  let expired = 0;
  let paused = 0;
  let failed = 0;
  for (const session of due.rows) {
    // tenancy: exempt — feature-flag read for the workspace of the row above (a legal hold pauses the sweep).
    const enabled = await withService((db) => isFlagEnabled(db, session.workspace_id, "retention.media_sweep"));
    if (!enabled) {
      paused++;
      continue;
    }
    try {
      for (const [bucket, key] of [
        [BUCKETS.raw, session.media_key],
        [BUCKETS.canonical, session.canonical_key],
        [BUCKETS.playback, session.playback_key],
      ] as const) {
        if (key) await removeObjects(bucket, [key]);
      }
      await removeSessionPrefix(session.workspace_id, session.id, MEDIA_BUCKETS);
    } catch (err) {
      failed++;
      logger.warn("media retention: object delete failed; will retry", {
        session_id: session.id,
        workspace_id: session.workspace_id,
        err: errorFields(err),
      });
      continue;
    }

    // Tenant predicate: session id and workspace id from the sweep row.
    await withService((db) =>
      db.query(
        `update app.sessions
            set media_key = null, canonical_key = null, playback_key = null,
                media_sha256 = null, media_expired_at = now()
          where id = $1 and workspace_id = $2 and media_expired_at is null`,
        [session.id, session.workspace_id],
      ),
    );
    await audit({
      workspaceId: session.workspace_id,
      action: "media.expired",
      targetType: "session",
      targetId: session.id,
      metadata: { buckets: MEDIA_BUCKETS },
    });
    expired++;
  }
  return { examined: due.rows.length, media_expired: expired, paused_by_flag: paused, failed };
};

// ---------------------------------------------------------------------------
// The purge. §21.2, NFR-046, contract C16
// ---------------------------------------------------------------------------

/** Kept by design (§21.2): financial and legal records that carry no content. */
const KEEP = new Set(["deliveries", "quota_ledger"]);

interface SessionTable {
  name: string;
  /** confdeltype of its foreign key to app.sessions: c cascade, n/d set null/default, a/r restrict, null none. */
  fk: string | null;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Every table in `app` with a session_id column, and how its key to sessions
 * behaves on delete. Discovered rather than listed, so a table another area
 * adds next month is purged with the rest instead of orphaned — the failure
 * the old purge had with app.utterances, which is partitioned and so has no
 * foreign key to cascade through.
 */
async function sessionTables(db: Db): Promise<SessionTable[]> {
  const res = await db.query<SessionTable>(
    `select c.relname as name,
            (select k.confdeltype::text
               from pg_constraint k
              where k.conrelid = c.oid and k.contype = 'f'
                and k.confrelid = 'app.sessions'::regclass
                and a.attnum = any(k.conkey)
              limit 1) as fk
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and a.attname = 'session_id' and not a.attisdropped
        and c.relkind in ('r', 'p') and not c.relispartition and c.relname <> 'sessions'`,
  );
  return res.rows.filter((t) => IDENT.test(t.name));
}

export interface PurgeResult {
  purged: boolean;
  rows: Record<string, number>;
  objects: number;
}

/**
 * Destroys one session: every object under its prefix in every bucket, then
 * every row that belongs to it — utterances, embeddings, summaries, action
 * items, participants, comments, shares, chat, suggestions, exports, tags,
 * favourites, notifications and anything else keyed by session_id — then the
 * session. Audit rows, quota-ledger entries and delivery records are kept and
 * detached (session_id set null). §21.2, C16.
 *
 * Objects before rows: a row deleted first leaves an object nothing points at,
 * which a later purge could then never find. The row deletes are one
 * transaction, so a failure leaves the session whole for the next run.
 *
 * `requireDeleted` (the default) refuses to purge a session that has not been
 * soft-deleted — the grace window of §21.2 is the only way in. The account
 * purge passes false: the whole account is going.
 *
 * Exported for the account area's purge worker, which must call this for each
 * of an account's sessions before deleting its workspaces.
 */
export async function purgeSession(
  sessionId: string,
  workspaceId: string,
  opts: { requireDeleted?: boolean } = {},
): Promise<PurgeResult> {
  const requireDeleted = opts.requireDeleted ?? true;
  // Tenant predicate: session id and workspace id supplied by the purge row.
  const session = await withService((db) =>
    db.maybe<{
      media_key: string | null;
      canonical_key: string | null;
      playback_key: string | null;
      deleted_at: string | null;
    }>(
      "select media_key, canonical_key, playback_key, deleted_at from app.sessions where id = $1 and workspace_id = $2",
      [sessionId, workspaceId],
    ),
  );
  if (!session || (requireDeleted && !session.deleted_at)) return { purged: false, rows: {}, objects: 0 };

  // Tenant predicate: session id and workspace id supplied by the purge row.
  const exportKeys = await withService((db) =>
    db.query<{ storage_key: string }>(
      "select storage_key from app.exports where session_id = $1 and workspace_id = $2 and storage_key is not null",
      [sessionId, workspaceId],
    ),
  );

  let objects = 0;
  const known: [Bucket, (string | null)[]][] = [
    [BUCKETS.raw, [session.media_key]],
    [BUCKETS.canonical, [session.canonical_key]],
    [BUCKETS.playback, [session.playback_key]],
    [BUCKETS.exports, exportKeys.rows.map((r) => r.storage_key)],
  ];
  for (const [bucket, keys] of known) {
    const list = keys.filter((k): k is string => !!k);
    if (list.length) {
      await removeObjects(bucket, list);
      objects += list.length;
    }
  }
  // Every bucket: media, ASR windows, exports, clips — whatever sits under the prefix.
  objects += await removeSessionPrefix(workspaceId, sessionId);

  // Tenant predicate: every statement is keyed by this session's id (and the session row by its workspace).
  const rows = await withServiceTx(async (db) => {
    const counts: Record<string, number> = {};
    const tables = await sessionTables(db);

    // Jobs still queued for this session would run against rows that are about to vanish.
    const jobs = await db.query("delete from jobs.queue where locked_by is null and payload->>'session_id' = $1", [
      sessionId,
    ]);
    if (jobs.rowCount) counts["jobs.queue"] = jobs.rowCount;

    // 1. Records that outlive the session: detach them.
    for (const t of tables) {
      if (KEEP.has(t.name) || t.fk === "n" || t.fk === "d") {
        await db.query(`update app."${t.name}" set session_id = null where session_id = $1`, [sessionId]);
      }
    }
    // 2. Keys that would block the delete (restrict / no action): delete first.
    for (const t of tables) {
      if (KEEP.has(t.name) || t.fk !== "a" && t.fk !== "r") continue;
      const res = await db.query(`delete from app."${t.name}" where session_id = $1`, [sessionId]);
      counts[t.name] = res.rowCount;
    }
    // 3. The session; cascading keys take their rows with it.
    const s = await db.query("delete from app.sessions where id = $1 and workspace_id = $2", [sessionId, workspaceId]);
    counts.sessions = s.rowCount;
    // 4. Tables with no key to cascade through — app.utterances above all,
    //    partitioned and so without one. Deleting through the parent reaches
    //    every monthly partition.
    for (const t of tables) {
      if (KEEP.has(t.name) || t.fk !== null) continue;
      const res = await db.query(`delete from app."${t.name}" where session_id = $1`, [sessionId]);
      counts[t.name] = res.rowCount;
    }
    return counts;
  });

  await audit({
    workspaceId,
    action: "session.purged",
    targetType: "session",
    targetId: sessionId,
    metadata: { rows, objects },
  });
  return { purged: (rows.sessions ?? 0) > 0, rows, objects };
}

/**
 * Destroys soft-deleted sessions past their grace window. §21.2
 *
 * Account purges are the account area's (workers/account.ts, queue
 * maintenance.account_lifecycle); they call `purgeSession` for each session.
 */
const purge: Handler = async () => {
  // tenancy: exempt — purge sweep over expired soft-deletes across workspaces; each purge is keyed by session and workspace id.
  const due = await withService((db) =>
    db.query<{ id: string; workspace_id: string }>(
      `select id, workspace_id from app.sessions
        where deleted_at is not null and purge_after is not null and purge_after < now()
        order by purge_after
        limit 100`,
    ),
  );

  let purged = 0;
  let failed = 0;
  for (const session of due.rows) {
    try {
      const result = await purgeSession(session.id, session.workspace_id);
      if (result.purged) purged++;
    } catch (err) {
      failed++;
      logger.error("purge failed; the session stays whole for the next run", {
        session_id: session.id,
        workspace_id: session.workspace_id,
        err: errorFields(err),
      });
    }
  }
  if (failed && !purged) throw new Error(`purge: all ${failed} due sessions failed`);
  return { purged, failed };
};

// ---------------------------------------------------------------------------
// Partitions. §4.3, NFR-034
// ---------------------------------------------------------------------------

/** Keeps the monthly partitions ahead of the clock, and ages out audit months past 13. */
const ensurePartitions: Handler = async () => {
  // tenancy: exempt — monthly partition DDL.
  return withService(async (db) => {
    for (const table of ["app.utterances", "app.audit_log"]) {
      for (const offset of [0, 1, 2]) {
        await db.query(
          `select app.ensure_month_partition($1, (now() + make_interval(months => $2))::date)`,
          [table, offset],
        );
      }
    }
    // Never younger than 13 months, whatever is passed: the function floors it.
    const dropped = await db.query<{ name: string }>("select app.drop_expired_audit_partitions(13) as name");
    return { ensured: true, audit_partitions_dropped: dropped.rows.map((r) => r.name) };
  });
};

// ---------------------------------------------------------------------------
// Housekeeping. §16.1, §21.1
// ---------------------------------------------------------------------------

/** Hourly: expired idempotency keys, spent rate-limit windows, 30-day-old webhook events, old SLI samples. */
const housekeeping: Handler = async () => {
  // tenancy: exempt — expiry sweep over the Idempotency-Key replay cache (§16.1); rows expire by time alone.
  const keys = await withService((db) => db.query("delete from app.idempotency_keys where expires_at <= now()"));
  // tenancy: exempt — spent rate-limit windows; platform counters with no tenant content.
  const windows = await withService((db) =>
    db.query("delete from app.rate_limits where window_start < now() - interval '1 day'"),
  );
  // tenancy: exempt — webhook events past the 30-day retention of §21.1.
  const webhooks = await withService((db) =>
    db.query("delete from app.webhook_events where received_at < now() - interval '30 days'"),
  );
  // tenancy: exempt — SLI samples past the 35 days any indicator looks back.
  const samples = await withService((db) =>
    db.query("delete from app.sli_samples where recorded_at < now() - interval '35 days'"),
  );
  // tenancy: exempt -- transient transcript cleanup; only settled/deleted sessions, joined by workspace and session.
  const live = await withService(db => db.query(
    `delete from app.live_transcript_segments l using app.sessions s
      where l.session_id = s.id and l.workspace_id = s.workspace_id
        and (s.status in ('ready','failed','cancelled') or s.deleted_at is not null)
        and l.updated_at < now() - interval '1 day'`,
  ));
  // A delivery still 'queued' hours later with no job left to send it lost
  // its job (a run cut off by the platform, buried by the claim cap) without
  // a word. Whether it reached the provider before that is unknown, so it is
  // never resent — only marked, so nothing shows it as on its way for ever.
  // tenancy: exempt — settles delivery rows of every workspace whose send job is gone; touches status columns only.
  const orphaned = await withService((db) =>
    db.query(
      `update app.deliveries d
          set status = 'failed', error_code = 'outcome_unknown', settled_at = now()
        where d.status = 'queued'
          and d.created_at < now() - interval '6 hours'
          and not exists (
            select 1 from jobs.queue q
             where q.queue in ('deliver.email', 'deliver.whatsapp')
               and q.payload->>'delivery_id' = d.id::text)`,
    ),
  );
  return {
    idempotency_keys: keys.rowCount,
    rate_limit_windows: windows.rowCount,
    webhook_events: webhooks.rowCount,
    sli_samples: samples.rowCount,
    live_transcript_segments: live.rowCount,
    orphaned_deliveries: orphaned.rowCount,
  };
};

// ---------------------------------------------------------------------------
// Key rotation. §4.5
// ---------------------------------------------------------------------------

/**
 * Re-encrypts every stored secret that is not sealed under the active key:
 * version-1 blobs from before envelope encryption, and blobs wrapped by a key
 * that has since been retired. Columns are discovered — every bytea column in
 * `app` whose name ends in `_enc` — so a new encrypted column is covered
 * without touching this file. Values never leave this function in clear.
 */
const rotateKeys: Handler = async () => {
  await kmsReady();
  const active = kmsStatus().active_key_id;
  if (!active) throw new Error("No active KMS key; nothing can be rotated onto it.");

  // tenancy: exempt — catalog read for encrypted columns; no tenant data.
  const columns = await withService((db) =>
    db.query<{ table_name: string; column_name: string }>(
      `select c.relname as table_name, a.attname as column_name
         from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind in ('r', 'p') and not c.relispartition
          and a.atttypid = 'bytea'::regtype and a.attname like '%\\_enc' and not a.attisdropped`,
    ),
  );

  const report: Record<string, { rotated: number; failed: number }> = {};
  for (const { table_name: table, column_name: column } of columns.rows) {
    if (!IDENT.test(table) || !IDENT.test(column)) continue;
    const tally = (report[`${table}.${column}`] = { rotated: 0, failed: 0 });
    const skip = new Set<string>();
    for (let round = 0; round < 500; round++) {
      // tenancy: exempt — rewrites one ciphertext column in place under the new key; values are opaque and row-local.
      const progressed = await withServiceTx(async (db) => {
        // Only blobs not already under the active key: version 1, or a
        // different key id in the v2 header (byte 1 is its length, then the id).
        const rows = await db.query<{ ctid: string; value: Buffer }>(
          `select ctid::text as ctid, "${column}" as value
             from app."${table}"
            where "${column}" is not null and length("${column}") > 1
              and (get_byte("${column}", 0) = 1
                   or substring("${column}" from 3 for get_byte("${column}", 1)) <> convert_to($1, 'UTF8'))
              and not (ctid::text = any($2::text[]))
            limit 200
            for update skip locked`,
          [active, [...skip]],
        );
        let changed = 0;
        for (const row of rows.rows) {
          let next: Buffer | null;
          try {
            next = rotateSecret(row.value);
          } catch (err) {
            tally.failed++;
            skip.add(row.ctid);
            logger.error("key rotation: a value could not be decrypted", {
              table,
              column,
              err: errorFields(err),
            });
            continue;
          }
          const res = await db.query(
            `update app."${table}" set "${column}" = $1 where ctid = $2::tid and "${column}" = $3`,
            [next, row.ctid, row.value],
          );
          changed += res.rowCount;
          tally.rotated += res.rowCount;
        }
        return rows.rows.length > 0 && changed > 0;
      });
      if (!progressed) break;
    }
  }

  const rotated = Object.values(report).reduce((n, r) => n + r.rotated, 0);
  const failed = Object.values(report).reduce((n, r) => n + r.failed, 0);
  await audit({ action: "keys.rotated", metadata: { active_key_id: active, rotated, failed, columns: report } });
  logger.info("key rotation finished", { active_key_id: active, rotated, failed });
  return { active_key_id: active, rotated, failed, columns: report };
};

export const retentionHandlers: HandlerMap = {
  [QUEUES.retentionSweep]: { run: sweepRetention },
  [QUEUES.purge]: { run: purge },
  [QUEUES.partitions]: { run: ensurePartitions },
  [QUEUES.housekeeping]: { run: housekeeping },
  [QUEUES.kmsRotate]: { run: rotateKeys },
};
