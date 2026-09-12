import "server-only";
import { requireAdmin, requireWriter } from "../auth";
import { audit } from "../audit";
import { withServiceTx, withUser } from "../db";
import { clientIp, field, readJson, route } from "../http";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { notify } from "../notify";
import { problem } from "../problem";
import { readSession } from "../sessions";

/**
 * Organising the archive. FR-MTG-005 (comments), FR-MTG-006 (folder, tag,
 * favourite), FR-MTG-022 (bulk actions), FR-TEA-005 (shared folders).
 *
 * Reads and ordinary writes run under RLS (0016 extends §5.1 to each new
 * table); the service pool is used only where 0009's reasoning applies — a
 * lifecycle write the caller's own policy cannot express — and always behind a
 * read that authorised it first, with an explicit tenant predicate.
 */

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function idList(body: Record<string, unknown>, name: string, max: number): string[] {
  const value = body[name];
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw problem.validation(`${name} must be a list of 1–${max} ids.`, { field: name });
  }
  const ids = [...new Set(value)];
  if (!ids.every((v) => typeof v === "string" && ID.test(v))) {
    throw problem.validation(`${name} contains an invalid id.`, { field: name });
  }
  return ids as string[];
}

const MAX_TAGS = 20;
const MAX_TAG_LEN = 40;

/** One spelling per tag: "#Sales ", "sales" and "SALES" are the same tag. */
export function normaliseTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.normalize("NFC").replace(/^#+/, "").replace(/\s+/g, " ").trim().toLocaleLowerCase("en");
  return t && t.length <= MAX_TAG_LEN ? t : null;
}

function tagList(body: Record<string, unknown>): string[] {
  const value = body.tags;
  if (!Array.isArray(value)) throw problem.validation("tags must be a list.", { field: "tags" });
  const tags = [...new Set(value.map(normaliseTag))];
  if (tags.some((t) => t === null)) {
    throw problem.validation(`Each tag is 1–${MAX_TAG_LEN} characters.`, { field: "tags" });
  }
  if (tags.length > MAX_TAGS) {
    throw problem.validation(`At most ${MAX_TAGS} tags per meeting.`, { field: "tags" });
  }
  return tags as string[];
}

const FOLDER_NAME_MAX = 80;

type Db = Parameters<Parameters<typeof withUser>[1]>[0];

/** A live folder of the caller's workspace, or a 404. */
async function readFolder(db: Db, folderId: string, workspaceId: string) {
  const folder = await db.maybe<{ id: string; name: string; workspace_id: string; created_by: string }>(
    `select id, name, workspace_id, created_by from app.folders
      where id = $1 and workspace_id = $2 and deleted_at is null`,
    [folderId, workspaceId],
  );
  if (!folder) throw problem.notFound("folder");
  return folder;
}

/** The session, if the caller may write it (A1 or A2); 404 otherwise. */
async function readWritableSession(db: Db, sessionId: string) {
  const row = await db.maybe<{ id: string; workspace_id: string; owner_user_id: string }>(
    `select id, workspace_id, owner_user_id from app.sessions
      where id = $1 and id in (select app.writable_session_ids())`,
    [sessionId],
  );
  if (!row) throw problem.notFound("session");
  return row;
}

// ---------------------------------------------------------------------------
// Folders — FR-MTG-006, FR-TEA-005
// ---------------------------------------------------------------------------

/** GET /folders — the active workspace's folders, with what the caller can do. */
export const GET_folders = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const rows = await db.query<{
      id: string;
      name: string;
      created_by: string;
      created_at: string;
      can_manage: boolean;
      session_count: number;
      grant_ids: string[];
    }>(
      `select f.id, f.name, f.created_by, f.created_at,
              (f.created_by = $2 or f.workspace_id in (select app.admin_workspaces())) as can_manage,
              -- Counts what the caller can read, which is what the folder shows them.
              (select count(*)::int from app.sessions s where s.folder_id = f.id) as session_count,
              (select coalesce(array_agg(g.membership_id), '{}') from app.folder_grants g
                where g.folder_id = f.id) as grant_ids
         from app.folders f
        where f.workspace_id = $1 and f.deleted_at is null
        order by lower(f.name)`,
      [principal.workspaceId, principal.userId],
    );
    const admin = principal.role === "admin";
    return {
      data: rows.rows.map(({ grant_ids, ...f }) => ({
        ...f,
        // Who a folder is shared with is an admin's concern (FR-TEA-005).
        ...(admin ? { granted_membership_ids: grant_ids } : {}),
        shared: grant_ids.length > 0,
      })),
    };
  }),
);

/** POST /folders — any member with write access files their own meetings. */
export const POST_folder = route(
  async ({ principal, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const name = field.string(body, "name", { max: FOLDER_NAME_MAX }).trim();

    return withUser(principal.userId, async (db) => {
      const clash = await db.maybe(
        `select 1 from app.folders
          where workspace_id = $1 and lower(name) = lower($2) and deleted_at is null`,
        [principal.workspaceId, name],
      );
      if (clash) throw problem.conflict("A folder with this name already exists.", { code: "folder_exists" });
      return db.one(
        `insert into app.folders (workspace_id, name, created_by) values ($1,$2,$3)
         returning id, name, created_by, created_at`,
        [principal.workspaceId, name, principal.userId],
      );
    });
  },
  { status: 201 },
);

/** PATCH /folders/:id — rename. The creator or an admin (0016). */
export const PATCH_folder = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);
  const name = field.string(body, "name", { max: FOLDER_NAME_MAX }).trim();

  return withUser(principal.userId, async (db) => {
    await readFolder(db, params.id, principal.workspaceId);
    const clash = await db.maybe(
      `select 1 from app.folders
        where workspace_id = $1 and lower(name) = lower($2) and id <> $3 and deleted_at is null`,
      [principal.workspaceId, name, params.id],
    );
    if (clash) throw problem.conflict("A folder with this name already exists.", { code: "folder_exists" });
    const row = await db.maybe(
      "update app.folders set name = $2 where id = $1 and deleted_at is null returning id, name",
      [params.id, name],
    );
    // Visible but not updatable: a member who did not create it.
    if (!row) throw problem.forbidden();
    return row;
  });
});

/**
 * DELETE /folders/:id — the folder goes; its meetings stay, unfiled.
 *
 * Unfiling touches other members' sessions, which the caller's policy cannot
 * update — so the write is a service-pool lifecycle operation behind the RLS
 * read that authorised it, as in DELETE /sessions/:id.
 */
export const DELETE_folder = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const folder = await withUser(principal.userId, async (db) => {
    const f = await readFolder(db, params.id, principal.workspaceId);
    if (f.created_by !== principal.userId && principal.role !== "admin") throw problem.forbidden();
    return f;
  });

  const moved = await withServiceTx(async (db) => {
    // Tenant predicate on every statement: the folder's own workspace. §5.3
    const res = await db.query(
      "update app.sessions set folder_id = null where folder_id = $1 and workspace_id = $2",
      [folder.id, folder.workspace_id],
    );
    await db.query("delete from app.folder_grants where folder_id = $1", [folder.id]);
    await db.query("update app.folders set deleted_at = now() where id = $1 and workspace_id = $2", [
      folder.id,
      folder.workspace_id,
    ]);
    return res.rowCount ?? 0;
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "folder.deleted",
    targetType: "folder",
    targetId: folder.id,
    ip: clientIp(request),
    metadata: { name: folder.name, sessions_unfiled: moved },
  });
  return { ok: true, sessions_unfiled: moved };
});

/**
 * PUT /folders/:id/access — FR-TEA-005. The full set of members the folder is
 * shared with; every meeting in it becomes readable by them (clause A3).
 * Admins only: this widens who can read other people's meetings.
 */
export const PUT_folderAccess = route(async ({ principal, params, request }) => {
  requireAdmin(principal);
  const body = await readJson(request);
  const raw = body.membership_ids;
  const wanted = Array.isArray(raw) && raw.length === 0 ? [] : idList(body, "membership_ids", 500);

  const { folder, added } = await withUser(principal.userId, async (db) => {
    const folder = await readFolder(db, params.id, principal.workspaceId);
    const valid = await db.query<{ id: string; user_id: string }>(
      `select id, user_id from app.memberships
        where workspace_id = $1 and id = any($2::char(26)[])
          and accepted_at is not null and revoked_at is null`,
      [principal.workspaceId, wanted],
    );
    if (valid.rows.length !== wanted.length) {
      throw problem.validation("Folders can be shared only with active members of this workspace.", {
        field: "membership_ids",
      });
    }
    const before = await db.query<{ membership_id: string }>(
      "select membership_id from app.folder_grants where folder_id = $1",
      [folder.id],
    );
    const had = new Set(before.rows.map((r) => r.membership_id));
    await db.query(
      "delete from app.folder_grants where folder_id = $1 and not (membership_id = any($2::char(26)[]))",
      [folder.id, wanted],
    );
    await db.query(
      `insert into app.folder_grants (folder_id, membership_id)
       select $1, unnest($2::char(26)[]) on conflict do nothing`,
      [folder.id, wanted],
    );
    return { folder, added: valid.rows.filter((m) => !had.has(m.id)) };
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "folder.access_changed",
    targetType: "folder",
    targetId: folder.id,
    ip: clientIp(request),
    metadata: { membership_ids: wanted },
  });
  for (const m of added) {
    if (m.user_id === principal.userId) continue;
    await notify(m.user_id, {
      kind: "shared",
      title: "folder.shared",
      body: folder.name,
      workspaceId: principal.workspaceId,
    });
  }
  return { membership_ids: wanted };
});

// ---------------------------------------------------------------------------
// Tags and favourites — FR-MTG-006
// ---------------------------------------------------------------------------

/** GET /tags — the workspace's tags, most used first, for suggestions and filters. */
export const GET_tags = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const rows = await db.query(
      `select t.tag, count(*)::int as sessions
         from app.session_tags t
         join app.sessions s on s.id = t.session_id
        where s.workspace_id = $1
        group by t.tag
        order by count(*) desc, t.tag
        limit 200`,
      [principal.workspaceId],
    );
    return { data: rows.rows };
  }),
);

/** PUT /sessions/:id/tags — replaces the meeting's tag set. */
export const PUT_tags = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);
  const tags = tagList(body);

  return withUser(principal.userId, async (db) => {
    await readWritableSession(db, params.id);
    await db.query("delete from app.session_tags where session_id = $1 and not (tag = any($2::text[]))", [
      params.id,
      tags,
    ]);
    await db.query(
      `insert into app.session_tags (session_id, tag, created_by)
       select $1, unnest($2::text[]), $3 on conflict do nothing`,
      [params.id, tags, principal.userId],
    );
    return { tags: [...tags].sort() };
  });
});

/** PUT /sessions/:id/favorite — idempotent; favourites are per person. */
export const PUT_favorite = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    await readSession(db, params.id);
    await db.query(
      "insert into app.session_favorites (user_id, session_id) values ($1,$2) on conflict do nothing",
      [principal.userId, params.id],
    );
    return { favorite: true };
  }),
);

/** DELETE /sessions/:id/favorite */
export const DELETE_favorite = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    await db.query("delete from app.session_favorites where user_id = $1 and session_id = $2", [
      principal.userId,
      params.id,
    ]);
    return { favorite: false };
  }),
);

// ---------------------------------------------------------------------------
// Comments anchored to a timestamp — FR-MTG-005
// ---------------------------------------------------------------------------

const COMMENT_MAX = 2000;

const COMMENT_COLUMNS = `c.id, c.at_ms, c.body, c.author_user_id, c.author_name, c.created_at, c.edited_at`;

/** GET /sessions/:id/comments — in playback order. */
export const GET_comments = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    await readSession(db, params.id);
    const rows = await db.query<{ author_user_id: string | null }>(
      `select ${COMMENT_COLUMNS},
              (c.author_user_id = $2 or c.session_id in (select app.writable_session_ids())) as can_delete
         from app.session_comments c
        where c.session_id = $1 and c.deleted_at is null
        order by c.at_ms, c.created_at`,
      [params.id, principal.userId],
    );
    return {
      data: rows.rows.map((r) => ({ ...r, mine: r.author_user_id === principal.userId })),
    };
  }),
);

/** POST /sessions/:id/comments — anyone who can read the meeting may comment. */
export const POST_comment = route(
  async ({ principal, params, request }) => {
    const body = await readJson(request);
    const text = field.string(body, "body", { max: COMMENT_MAX }).trim();
    const atMs = field.int(body, "at_ms", { min: 0, max: 24 * 3600 * 1000 });

    const { comment, session } = await withUser(principal.userId, async (db) => {
      const session = await readSession(db, params.id);
      const comment = await db.one(
        `insert into app.session_comments (session_id, author_user_id, author_name, at_ms, body)
         values ($1, $2, coalesce((select display_name from app.users where id = $2), ''), $3, $4)
         returning id, at_ms, body, author_user_id, author_name, created_at, edited_at`,
        [params.id, principal.userId, atMs, text],
      );
      return { comment, session };
    });

    if (session.owner_user_id !== principal.userId) {
      await notify(session.owner_user_id, {
        kind: "shared",
        title: "comment.added",
        body: text.slice(0, 140),
        sessionId: session.id,
        workspaceId: session.workspace_id,
      });
    }
    return { ...comment, mine: true, can_delete: true };
  },
  { status: 201 },
);

/** PATCH /comments/:id — the author edits their own words, nobody else's. */
export const PATCH_comment = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  const text = field.string(body, "body", { max: COMMENT_MAX }).trim();
  return withUser(principal.userId, async (db) => {
    const row = await db.maybe(
      `update app.session_comments c set body = $3, edited_at = now()
        where c.id = $1 and c.author_user_id = $2 and c.deleted_at is null
        returning ${COMMENT_COLUMNS}`,
      [params.id, principal.userId, text],
    );
    if (!row) throw problem.notFound("comment");
    return row;
  });
});

/** DELETE /comments/:id — the author, or whoever can write the meeting. */
export const DELETE_comment = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    const res = await db.query(
      "update app.session_comments set deleted_at = now() where id = $1 and deleted_at is null",
      [params.id],
    );
    if (!res.rowCount) throw problem.notFound("comment");
    return { ok: true };
  }),
);

// ---------------------------------------------------------------------------
// Bulk actions — FR-MTG-022
// ---------------------------------------------------------------------------

const BULK_MAX = 100;
const BULK_ACTIONS = ["delete", "move", "tag", "untag", "favorite", "unfavorite"] as const;

/**
 * POST /sessions/bulk — one action over many meetings.
 *
 * Partial by design, and honest about it: each id the caller may not act on
 * (unreadable, not theirs to change, in another workspace than the target
 * folder) is returned in `skipped` rather than failing the batch or being
 * silently dropped. Bulk *export* is not here: the client queues the ordinary
 * per-meeting export for each, so a batch export is exactly N single ones.
 */
export const POST_bulk = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const ids = idList(body, "ids", BULK_MAX);
  const action = field.enum(body, "action", BULK_ACTIONS);
  if (action !== "favorite" && action !== "unfavorite") requireWriter(principal);

  if (action === "favorite" || action === "unfavorite") {
    const done = await withUser(principal.userId, async (db) => {
      const readable = await db.query<{ id: string }>(
        "select id from app.sessions where id = any($1::char(26)[])",
        [ids],
      );
      const ok = readable.rows.map((r) => r.id);
      if (action === "favorite") {
        await db.query(
          `insert into app.session_favorites (user_id, session_id)
           select $1, unnest($2::char(26)[]) on conflict do nothing`,
          [principal.userId, ok],
        );
      } else {
        await db.query(
          "delete from app.session_favorites where user_id = $1 and session_id = any($2::char(26)[])",
          [principal.userId, ok],
        );
      }
      return ok;
    });
    return result(ids, done);
  }

  // Everything else writes the session: A1 or A2 only.
  const writable = await withUser(principal.userId, async (db) =>
    (
      await db.query<{ id: string; workspace_id: string }>(
        `select id, workspace_id from app.sessions
          where id = any($1::char(26)[]) and id in (select app.writable_session_ids())`,
        [ids],
      )
    ).rows,
  );

  if (action === "tag" || action === "untag") {
    const tag = normaliseTag(body.tag);
    if (!tag) throw problem.validation(`tag is 1–${MAX_TAG_LEN} characters.`, { field: "tag" });
    const done = writable.map((s) => s.id);
    await withUser(principal.userId, async (db) => {
      if (action === "tag") {
        await db.query(
          `insert into app.session_tags (session_id, tag, created_by)
           select unnest($1::char(26)[]), $2, $3 on conflict do nothing`,
          [done, tag, principal.userId],
        );
      } else {
        await db.query("delete from app.session_tags where session_id = any($1::char(26)[]) and tag = $2", [
          done,
          tag,
        ]);
      }
    });
    return result(ids, done);
  }

  if (action === "move") {
    const folderId = body.folder_id ?? null;
    if (folderId !== null && (typeof folderId !== "string" || !ID.test(folderId))) {
      throw problem.validation("folder_id is invalid.", { field: "folder_id" });
    }
    const done = await withUser(principal.userId, async (db) => {
      // A folder belongs to one workspace, and a meeting can only be filed in
      // its own workspace's folders (0016's guard). Others are skipped.
      const eligible = folderId
        ? writable.filter((s) => s.workspace_id === principal.workspaceId).map((s) => s.id)
        : writable.map((s) => s.id);
      if (folderId) await readFolder(db, folderId, principal.workspaceId);
      const res = await db.query<{ id: string }>(
        "update app.sessions set folder_id = $2 where id = any($1::char(26)[]) returning id",
        [eligible, folderId],
      );
      return res.rows.map((r) => r.id);
    });
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "session.moved",
      targetType: "folder",
      targetId: folderId,
      ip: clientIp(request),
      metadata: { session_ids: done },
    });
    return result(ids, done);
  }

  // delete — the same lifecycle write as DELETE /sessions/:id, per meeting.
  const done = writable.map((s) => s.id);
  if (done.length) {
    await withServiceTx(async (db) => {
      // Tenant predicate: ids already resolved through RLS above. §5.3
      await db.query(
        `update app.sessions
            set deleted_at = now(), status = 'deleted', status_changed_at = now(),
                purge_after = now() + make_interval(hours => 24)
          where id = any($1::char(26)[]) and deleted_at is null`,
        [done],
      );
      for (const s of writable) {
        await enqueue(
          db,
          QUEUES.purge,
          { session_id: s.id, workspace_id: s.workspace_id },
          { key: idempotencyKey(QUEUES.purge, [s.id]), delaySeconds: 24 * 3600 },
        );
      }
    });
    for (const id of done) {
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "session.deleted",
        targetType: "session",
        targetId: id,
        ip: clientIp(request),
        metadata: { bulk: true },
      });
    }
  }
  return { ...result(ids, done), purge_after_hours: 24 };
});

function result(requested: string[], done: string[]) {
  const ok = new Set(done);
  return { done, skipped: requested.filter((id) => !ok.has(id)) };
}
