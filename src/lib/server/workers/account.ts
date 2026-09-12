import "server-only";
import JSZip from "jszip";
import { withService, withServiceTx, type Db } from "../db";
import { BUCKETS, getObject, objectKey, putObject, removeObjects, removeWorkspacePrefix } from "../storage";
import { decryptSecret, isUlid } from "../crypto";
import { deleteSupabaseUser } from "../auth";
import { notify } from "../notify";
import { audit } from "../audit";
import { QUEUES, type JobRow } from "../jobs";
import { ConfigError } from "../env";
import { purgeSession } from "./retention";
import type { Handler, HandlerMap, Payload } from "./types";

/**
 * [account] The account archive and the account purge. §21.2, §21.3
 *
 *   export.account                   FR-SET-005: one zip per request —
 *                                    sessions as JSON with transcripts and
 *                                    summaries, action items as CSV, original
 *                                    media, a manifest. Stored in the exports
 *                                    bucket, downloadable for 24 hours.
 *   maintenance.account_lifecycle    FR-AUTH-008, NFR-042: accounts past their
 *                                    30-day grace are destroyed; archives past
 *                                    their 24 hours are removed. Hourly, and
 *                                    also enqueued per account (delayed 30
 *                                    days) when deletion is requested.
 *
 * Both handlers are idempotent — at-least-once delivery is the contract
 * (./index.ts) — and every service-pool statement is scoped to the one account
 * in the payload.
 */

// ---------------------------------------------------------------------------
// export.account
// ---------------------------------------------------------------------------

/**
 * Media above this, in total, is listed in the manifest as skipped rather than
 * packed: the archive is built in memory, and one worker holding gigabytes is
 * the failure that takes every other queue down with it. The transcripts,
 * summaries and action items — the portability right's substance — are always
 * complete; the manifest says exactly which recordings were left out and why.
 */
const MAX_ARCHIVE_MEDIA_BYTES = 1536 * 1024 * 1024;

interface SessionRow {
  id: string;
  workspace_id: string;
  title: string;
  source: string;
  platform: string | null;
  language: string;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  has_video: boolean;
  media_key: string | null;
  media_bytes: number | null;
  created_at: string;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function buildArchive(userId: string): Promise<{ buffer: Buffer; manifest: Record<string, unknown> }> {
  const zip = new JSZip();

  // Tenant predicate: every statement reads rows this account owns
  // (users.id / user_id / owner_user_id = $1).
  const base = await withService(async (db) => {
    const user = await db.one<Record<string, unknown>>(
      `select id, email, display_name, ui_locale, theme, role_tag, company_name,
              company_description, recurring_topics, attribution, created_at,
              email_verified_at, onboarding_done_at, mfa_enabled
         from app.users where id = $1`,
      [userId],
    );
    const preferences = await db.maybe<Record<string, unknown>>(
      "select * from app.user_preferences where user_id = $1",
      [userId],
    );
    const memberships = await db.query(
      `select m.workspace_id, w.name as workspace_name, m.role, m.invited_at, m.accepted_at, m.revoked_at
         from app.memberships m join app.workspaces w on w.id = m.workspace_id
        where m.user_id = $1 order by m.invited_at`,
      [userId],
    );
    // Credentials are never exported, and never selected: kinds and accounts only.
    const integrations = await db.query(
      `select kind, external_account, scopes, status, created_at, last_sync_at
         from app.integrations where user_id = $1`,
      [userId],
    );
    const consents = await db.query(
      `select channel, granted, evidence, consented_at, revoked_at
         from app.consents where user_id = $1 order by consented_at`,
      [userId],
    );
    const assistant = await db.maybe(
      `select meeting_type, business_context, context_is_draft, objective, objective_is_draft,
              style, max_suggestions_per_5min
         from app.assistant_profiles where user_id = $1`,
      [userId],
    );
    const chat = await db.query("select * from app.chat_turns where user_id = $1 order by created_at", [userId]);
    const sessions = await db.query<SessionRow>(
      `select id, workspace_id, title, source, platform, language, status, started_at, ended_at,
              duration_seconds, has_video, media_key, media_bytes, created_at
         from app.sessions
        where owner_user_id = $1 and deleted_at is null
        order by created_at`,
      [userId],
    );
    return {
      user,
      preferences,
      memberships: memberships.rows,
      integrations: integrations.rows,
      consents: consents.rows,
      assistant,
      chat: chat.rows,
      sessions: sessions.rows,
    };
  });

  // The subject's own phone number is theirs to receive; it is decrypted for
  // this archive and nowhere else.
  const prefs = base.preferences ? { ...base.preferences } : null;
  if (prefs) {
    const enc = prefs.phone_e164_enc as Buffer | null | undefined;
    delete prefs.phone_e164_enc;
    if (enc) {
      try {
        prefs.phone_e164 = decryptSecret(enc);
      } catch {
        prefs.phone_e164 = null;
      }
    }
  }
  const consents = base.consents.map((c) => {
    const copy = { ...c } as Record<string, unknown>;
    delete copy.phone_e164_enc;
    return copy;
  });

  zip.file(
    "account.json",
    JSON.stringify(
      {
        profile: base.user,
        preferences: prefs,
        memberships: base.memberships,
        integrations: base.integrations,
        consents,
        assistant_profile: base.assistant,
        questions: base.chat,
      },
      null,
      2,
    ),
  );

  const actionRows: string[] = [
    ["session_id", "session_title", "text", "owner", "due_date", "status", "created_at"].join(","),
  ];
  const skipped: { session_id: string; file: string; reason: string }[] = [];
  const mediaFiles: string[] = [];
  let mediaBytes = 0;
  let utteranceCount = 0;
  let summaryCount = 0;

  for (const s of base.sessions) {
    // Tenant predicate: a session this account owns (selected above).
    const detail = await withService(async (db) => ({
      participants: (
        await db.query(
          `select display_name, email, is_organiser, speaker_label
             from app.participants where session_id = $1 order by created_at`,
          [s.id],
        )
      ).rows,
      utterances: (
        await db.query(
          `select seq, speaker_label, start_ms, end_ms, text, text_original, confidence, edited_at
             from app.utterances where session_id = $1 and workspace_id = $2 order by seq`,
          [s.id, s.workspace_id],
        )
      ).rows,
      summaries: (
        await db.query(
          `select version, template, overview, key_points, decisions, open_questions,
                  model, prompt_version, generated_at, edited_at
             from app.summaries where session_id = $1 order by version`,
          [s.id],
        )
      ).rows,
      actions: (
        await db.query<{
          text: string;
          owner_name: string | null;
          due_date: string | null;
          status: string;
          created_at: string;
        }>(
          `select a.text, p.display_name as owner_name, a.due_date, a.status, a.created_at
             from app.action_items a
             left join app.participants p on p.id = a.owner_participant_id
            where a.session_id = $1 order by a.created_at`,
          [s.id],
        )
      ).rows,
    }));
    utteranceCount += detail.utterances.length;
    summaryCount += detail.summaries.length;

    let mediaFile: string | null = null;
    if (s.media_key) {
      const ext = (s.media_key.split(".").pop() ?? "bin").replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
      const file = `media/${s.id}.${ext}`;
      const size = Number(s.media_bytes ?? 0);
      if (mediaBytes + size > MAX_ARCHIVE_MEDIA_BYTES) {
        skipped.push({ session_id: s.id, file, reason: "archive_size_limit" });
      } else {
        try {
          const body = await getObject(BUCKETS.raw, s.media_key);
          mediaBytes += body.length;
          // Media is already compressed; storing it as-is keeps the build fast.
          zip.file(file, body, { binary: true, compression: "STORE" });
          mediaFiles.push(file);
          mediaFile = file;
        } catch {
          skipped.push({ session_id: s.id, file, reason: "media_unreadable" });
        }
      }
    }

    const { media_key: _key, media_bytes: _bytes, ...session } = s;
    void _key;
    void _bytes;
    zip.file(
      `sessions/${s.id}.json`,
      JSON.stringify(
        {
          session,
          media_file: mediaFile,
          participants: detail.participants,
          transcript: detail.utterances,
          summaries: detail.summaries,
          action_items: detail.actions,
        },
        null,
        2,
      ),
    );
    for (const a of detail.actions) {
      actionRows.push(
        [s.id, s.title, a.text, a.owner_name, a.due_date, a.status, a.created_at].map(csvCell).join(","),
      );
    }
  }

  // A byte-order mark so spreadsheet software reads the Hebrew as UTF-8.
  zip.file("action_items.csv", `﻿${actionRows.join("\r\n")}\r\n`);

  const manifest = {
    format: "wiss-account-archive",
    version: 1,
    generated_at: new Date().toISOString(),
    user_id: userId,
    counts: {
      sessions: base.sessions.length,
      utterances: utteranceCount,
      summaries: summaryCount,
      action_items: actionRows.length - 1,
      media_files: mediaFiles.length,
    },
    files: ["account.json", "action_items.csv", ...base.sessions.map((s) => `sessions/${s.id}.json`), ...mediaFiles],
    skipped,
  };
  zip.file("manifest.json", JSON.stringify(manifest, null, 2));

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  return { buffer, manifest };
}

function errorCode(err: unknown): string {
  if (err instanceof ConfigError) return "not_configured";
  const message = err instanceof Error ? err.message : String(err);
  if (/storage/i.test(message)) return "storage_failed";
  return "archive_failed";
}

const runAccountExport: Handler = async (payload: Payload, job: JobRow) => {
  const exportId = payload.export_id;
  const userId = payload.user_id;
  const workspaceId = payload.workspace_id;
  if (!isUlid(exportId) || !isUlid(userId) || !isUlid(workspaceId)) return { skipped: "bad_payload" };

  const claimed = await withService((db) =>
    // Tenant predicate: the export row by id and its requesting account.
    db.maybe<{ id: string }>(
      `update app.account_exports set status = 'running', error_code = null
        where id = $1 and user_id = $2 and status in ('queued', 'running', 'failed')
        returning id`,
      [exportId, userId],
    ),
  );
  if (!claimed) return { skipped: "not_pending" };

  try {
    const archive = await buildArchive(userId);
    const key = objectKey(workspaceId, exportId, "account-archive", "zip");
    const stored = await putObject(BUCKETS.exports, key, archive.buffer, "application/zip");
    await withService((db) =>
      // Tenant predicate: the export row by id and its requesting account.
      db.query(
        `update app.account_exports
            set status = 'ready', storage_key = $3, bytes = $4, manifest = $5,
                completed_at = now(), expires_at = now() + interval '24 hours', error_code = null
          where id = $1 and user_id = $2`,
        [exportId, userId, key, stored.bytes, JSON.stringify(archive.manifest)],
      ),
    );
    // C8: export.ready — in-app, and by email when that event's switch is on.
    await notify(userId, { kind: "ready", title: "export.ready", body: "", workspaceId });
    await audit({
      actorUserId: userId,
      workspaceId,
      action: "data.exported",
      targetType: "account_export",
      targetId: exportId,
      metadata: { ...(archive.manifest.counts as Record<string, unknown>), bytes: stored.bytes },
    });
    return { export_id: exportId, bytes: stored.bytes };
  } catch (err) {
    // claim() counts this attempt already; the last one leaves the row failed
    // with a code the settings screen can explain, not "running" forever.
    const final = job.attempts >= job.max_attempts;
    await withService((db) =>
      // Tenant predicate: the export row by id and its requesting account.
      db.query("update app.account_exports set status = $3, error_code = $4 where id = $1 and user_id = $2", [
        exportId,
        userId,
        final ? "failed" : "queued",
        errorCode(err),
      ]),
    ).catch(() => {});
    throw err;
  }
};

// ---------------------------------------------------------------------------
// maintenance.account_lifecycle — the purge
// ---------------------------------------------------------------------------

interface ForeignRef {
  tbl: string;
  col: string;
  not_null: boolean;
  has_workspace: boolean;
}

/**
 * Every single-column foreign key into `target` that would block a delete
 * (no action / restrict), read from the catalogue — so a table another area
 * adds next month is covered without this file knowing its name.
 */
async function blockingRefs(db: Db, target: "app.users"): Promise<ForeignRef[]> {
  const res = await db.query<ForeignRef>(
    `select c.conrelid::regclass::text as tbl,
            quote_ident(a.attname) as col,
            a.attnotnull as not_null,
            exists (select 1 from pg_attribute w
                     where w.attrelid = c.conrelid and w.attname = 'workspace_id'
                       and not w.attisdropped) as has_workspace
       from pg_constraint c
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f'
        and c.confrelid = $1::regclass
        and c.confdeltype in ('a', 'r')
        and c.conparentid = 0
        and array_length(c.conkey, 1) = 1`,
    [target],
  );
  return res.rows;
}

interface SessionElsewhere {
  id: string;
  workspace_id: string;
  successor: string | null;
}

/**
 * Sessions the account owns outside the workspaces it alone owned ($2), each
 * with who would receive it: the workspace's owner, else its longest-standing
 * admin; null when there is nobody.
 */
const SESSIONS_ELSEWHERE = `
  select s.id, s.workspace_id,
         coalesce(
           case when w.owner_user_id <> $1 then w.owner_user_id end,
           (select m.user_id from app.memberships m
             where m.workspace_id = s.workspace_id and m.role = 'admin'
               and m.accepted_at is not null and m.revoked_at is null
               and m.user_id is not null and m.user_id <> $1
             order by m.accepted_at limit 1)
         ) as successor
    from app.sessions s join app.workspaces w on w.id = s.workspace_id
   where s.owner_user_id = $1 and s.workspace_id <> all($2::char(26)[])`;

/**
 * Destroys one account whose grace window has passed. FR-AUTH-008, §21.2
 *
 * Content is destroyed; the record that something happened is kept. The
 * personal workspace's row survives as a tombstone with its quota ledger,
 * subscription and audit rows (financial and access records, no content), its
 * owner reference nulled by the 0033 foreign key.
 *
 * Order matters for retries. The Supabase account goes first: if that call
 * fails nothing else has run and the retry starts clean; if a later step
 * fails, the retry finds the Supabase account already gone (404, success) and
 * carries on. The whole database part is one transaction.
 */
async function purgeAccount(userId: string): Promise<string> {
  if (!isUlid(userId)) return "bad_id";
  const user = await withService((db) =>
    // Tenant predicate: the one account being purged, by id.
    db.maybe<{ auth_user_id: string | null; due: boolean }>(
      `select auth_user_id,
              (deleted_at is not null and purge_after is not null and purge_after <= now()) as due
         from app.users where id = $1`,
      [userId],
    ),
  );
  if (!user) return "gone";
  if (!user.due) return "not_due";

  if (user.auth_user_id) await deleteSupabaseUser(user.auth_user_id);

  // Tenant predicate: workspaces this account owns that were deleted with it,
  // the account's own archives, the sessions in those workspaces, and the
  // sessions the account owns in others (owner_user_id = $1).
  const owned = await withService(async (db) => {
    const personal = (
      await db.query<{ id: string }>(
        "select id from app.workspaces where owner_user_id = $1 and deleted_at is not null",
        [userId],
      )
    ).rows.map((r) => r.id);
    return {
      personal,
      archives: (
        await db.query<{ storage_key: string }>(
          "select storage_key from app.account_exports where user_id = $1 and storage_key is not null",
          [userId],
        )
      ).rows.map((r) => r.storage_key),
      sessions: (
        await db.query<{ id: string; workspace_id: string }>(
          "select id, workspace_id from app.sessions where workspace_id = any($1::char(26)[])",
          [personal],
        )
      ).rows,
      elsewhere: (await db.query<SessionElsewhere>(SESSIONS_ELSEWHERE, [userId, personal])).rows,
    };
  });

  // Every session that goes with the account is destroyed by the one purge
  // (workers/retention.ts, C16): its objects in every bucket, then every row
  // keyed by it, with audit, ledger and delivery records detached and kept.
  // That is each session in the workspaces it alone owned, and each it owns
  // elsewhere that nobody there can receive; the rest are handed over below.
  // purgeSession is idempotent, so a retry after a failure resumes.
  const doomed = [...owned.sessions, ...owned.elsewhere.filter((s) => !s.successor)];
  for (const s of doomed) await purgeSession(s.id, s.workspace_id, { requireDeleted: false });

  // Then the objects that belong to no session — knowledge-base documents and
  // anything else under the workspaces' prefixes, the avatar, the archives.
  // Objects before rows: a row deleted first leaves an object nothing points
  // at, which nothing can then find. Workspace-first paths (§6.1) make each of
  // these a prefix delete.
  for (const ws of owned.personal) {
    for (const bucket of Object.values(BUCKETS)) await removeWorkspacePrefix(bucket, ws);
  }
  // Avatar keys start with the user id (api/account.ts).
  await removeWorkspacePrefix(BUCKETS.avatars, userId);
  if (owned.archives.length) await removeObjects(BUCKETS.exports, owned.archives);

  // Tenant predicate: every statement is keyed by this account's id or by the
  // workspaces it alone owned (owned.personal).
  await withServiceTx(async (db) => {
    const ids = owned.personal;
    if (ids.length) {
      // A session created in a race after the purge above is not deleted
      // piecemeal here: failing sends the job round again, and the retry
      // destroys it through purgeSession like the rest.
      const straggler = await db.maybe(
        "select 1 from app.sessions where workspace_id = any($1::char(26)[]) limit 1",
        [ids],
      );
      if (straggler) throw new Error("account purge: a session appeared in a deleted workspace; retrying");
      // What is left is workspace-level: knowledge-base chunks and documents, folders.
      await db.query("delete from app.embeddings where workspace_id = any($1::char(26)[])", [ids]);
      await db.query("delete from app.kb_documents where workspace_id = any($1::char(26)[])", [ids]);
      await db.query("delete from app.folders where workspace_id = any($1::char(26)[])", [ids]);
      await db.query(
        "update app.workspaces set name = 'deleted', domain_autojoin = null where id = any($1::char(26)[])",
        [ids],
      );
    }

    // Sessions this account still owns in other workspaces — transferred or
    // soft-deleted when deletion was requested, but a straggler created in a
    // race must not block the delete. Each goes to the workspace's owner or
    // longest-standing admin; a deleted one keeps its purge (§21.2, C16) and is
    // made due now. One with nobody to receive it was purged above; one that
    // has appeared since sends the job round again, to be purged the same way.
    const remaining = await db.query<SessionElsewhere>(SESSIONS_ELSEWHERE, [userId, ids]);
    for (const s of remaining.rows) {
      if (!s.successor) throw new Error("account purge: a session with nobody to receive it appeared; retrying");
      await db.query(
        `update app.sessions
            set owner_user_id = $2,
                purge_after = case when deleted_at is not null then least(coalesce(purge_after, now()), now())
                                   else purge_after end
          where id = $1`,
        [s.id, s.successor],
      );
    }

    // Every other reference that would block the delete. Nullable ones are
    // cleared; required ones in a workspace-scoped table pass to that
    // workspace's owner (shared folders, shares, knowledge-base documents stay
    // with the team); what is left is this person's own and is deleted.
    for (const ref of await blockingRefs(db, "app.users")) {
      if (ref.tbl === "app.sessions") continue; // handled above
      if (!ref.not_null) {
        await db.query(`update ${ref.tbl} set ${ref.col} = null where ${ref.col} = $1`, [userId]);
        continue;
      }
      if (ref.has_workspace) {
        await db.query(
          `update ${ref.tbl} t set ${ref.col} = w.owner_user_id
             from app.workspaces w
            where w.id = t.workspace_id and t.${ref.col} = $1
              and w.owner_user_id is not null and w.owner_user_id <> $1`,
          [userId],
        );
      }
      await db.query(`delete from ${ref.tbl} where ${ref.col} = $1`, [userId]);
    }

    // Cascades take preferences, consents, integrations, memberships,
    // notifications, recovery codes, archives rows, chat and the rest.
    await db.query("delete from app.users where id = $1", [userId]);
  });

  await audit({
    action: "account.purged",
    targetType: "user",
    targetId: userId,
    metadata: { personal_workspaces: owned.personal.length },
  });
  return "purged";
}

/** Archives past their 24 hours: the object goes, the row says so. */
async function expireArchives(): Promise<number> {
  const due = await withService((db) =>
    // tenancy: exempt — lifecycle sweep over expired archives; each row names its own object.
    db.query<{ id: string; storage_key: string | null }>(
      `select id, storage_key from app.account_exports
        where status = 'ready' and expires_at < now() limit 200`,
    ),
  );
  let expired = 0;
  for (const row of due.rows) {
    if (row.storage_key) await removeObjects(BUCKETS.exports, [row.storage_key]).catch(() => {});
    // Tenant predicate: the archive row by id.
    await withService((db) =>
      db.query("update app.account_exports set status = 'expired', storage_key = null where id = $1", [row.id]),
    );
    expired++;
  }
  return expired;
}

const accountLifecycle: Handler = async (payload: Payload) => {
  if (typeof payload.user_id === "string") {
    return { account: payload.user_id, outcome: await purgeAccount(payload.user_id) };
  }

  const due = await withService((db) =>
    // tenancy: exempt — lifecycle sweep over accounts past their grace window.
    db.query<{ id: string }>(
      `select id from app.users
        where deleted_at is not null and purge_after is not null and purge_after <= now()
        order by purge_after limit 20`,
    ),
  );
  const outcomes: Record<string, string> = {};
  const failures: string[] = [];
  for (const row of due.rows) {
    try {
      outcomes[row.id] = await purgeAccount(row.id);
    } catch (err) {
      failures.push(`${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const expired = await expireArchives();
  // A purge that failed is retried with the job (every step is idempotent), and
  // a persistent failure dead-letters visibly rather than being swallowed here.
  if (failures.length) throw new Error(`account purge failed for ${failures.length}: ${failures.join("; ")}`);
  return { purged: outcomes, archives_expired: expired };
};

export const accountHandlers: HandlerMap = {
  [QUEUES.accountExport]: { run: runAccountExport },
  [QUEUES.accountLifecycle]: { run: accountLifecycle },
};
