import "server-only";
import { withUser } from "../db";
import { clientIp, publicRoute, readJson, route } from "../http";
import { requireAdmin } from "../auth";
import { audit } from "../audit";
import { problem } from "../problem";

/**
 * Privacy controls. NFR-044, NFR-047
 *
 *   GET  /privacy/retention[?preview_days=30|90|365|never]
 *   PUT  /privacy/retention   {media_retention_days: 30|90|365|null}   admin only
 *   POST /privacy/consent     {preferences: boolean}
 */

/** NFR-047 / §21.1: the four retention periods on offer. null = keep media while the account is active. */
export const MEDIA_RETENTION_OPTIONS = [30, 90, 365, null] as const;
export type MediaRetention = (typeof MEDIA_RETENTION_OPTIONS)[number];

function readRetention(value: unknown): MediaRetention {
  if (value === null || value === "never") return null;
  const n = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (n === 30 || n === 90 || n === 365) return n;
  throw problem.validation("media_retention_days must be 30, 90, 365 or null.", {
    field: "media_retention_days",
    allowed: MEDIA_RETENTION_OPTIONS,
  });
}

/**
 * The workspace's media-retention setting, and what it means in numbers: how
 * many meetings still hold media, and how many the next nightly sweep would
 * clear under the current setting — or under `preview_days`, so the settings
 * screen can say what a change will do before it is made.
 *
 * Counts run under RLS: an admin sees the whole workspace (A2); anyone else
 * sees the meetings they can read, and cannot change the setting anyway.
 */
export const GET_retention = route(async ({ principal, url }) => {
  const preview = url.searchParams.get("preview_days");
  const previewDays = preview === null ? undefined : readRetention(preview);

  return withUser(principal.userId, async (db) => {
    const workspace = await db.maybe<{ id: string; media_retention_days: number | null }>(
      "select id, media_retention_days from app.workspaces where id = $1",
      [principal.workspaceId],
    );
    if (!workspace) throw problem.notFound("workspace");
    const days = previewDays !== undefined ? previewDays : workspace.media_retention_days;

    const counts = await db.one<{ with_media: number; expiring: number }>(
      `select count(*) filter (where media_key is not null or canonical_key is not null or playback_key is not null)::int
                as with_media,
              count(*) filter (where $2::int is not null
                                 and status in ('ready','failed','cancelled')
                                 and (media_key is not null or canonical_key is not null or playback_key is not null)
                                 and coalesce(ended_at, created_at) < now() - make_interval(days => coalesce($2::int, 0)))::int
                as expiring
         from app.sessions
        where workspace_id = $1 and deleted_at is null`,
      [workspace.id, days],
    );

    return {
      workspace_id: workspace.id,
      media_retention_days: workspace.media_retention_days,
      options: MEDIA_RETENTION_OPTIONS,
      can_edit: principal.role === "admin",
      sessions_with_media: counts.with_media,
      // Under the current setting, or the previewed one when asked.
      sessions_expiring: counts.expiring,
      preview_days: previewDays === undefined ? undefined : previewDays,
      // What survives, stated by the server so the UI cannot overstate it.
      keeps: ["transcript", "summary", "action_items", "comments"],
      deletes: ["media_raw", "media_canonical", "media_playback"],
    };
  });
});

/** Sets the workspace's media retention. Admin only; audited as settings.changed. */
export const PUT_retention = route(async ({ principal, request }) => {
  requireAdmin(principal);
  const body = await readJson(request);
  if (!("media_retention_days" in body)) {
    throw problem.validation("media_retention_days is required (30, 90, 365 or null).", {
      field: "media_retention_days",
    });
  }
  const next = readRetention(body.media_retention_days);

  const change = await withUser(principal.userId, async (db) => {
    const before = await db.maybe<{ media_retention_days: number | null }>(
      "select media_retention_days from app.workspaces where id = $1",
      [principal.workspaceId],
    );
    // workspaces_write (0007) admits admins only: RLS is the check that
    // counts; requireAdmin above is the one that explains itself.
    const row = await db.maybe<{ media_retention_days: number | null }>(
      "update app.workspaces set media_retention_days = $2 where id = $1 returning media_retention_days",
      [principal.workspaceId, next],
    );
    if (!row) throw problem.forbidden("Only a workspace admin can change retention.");
    return { from: before?.media_retention_days ?? null, to: row.media_retention_days };
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    targetType: "workspace",
    targetId: principal.workspaceId,
    ip: clientIp(request),
    metadata: { surface: "media_retention", from: change.from, to: change.to },
  });
  return { media_retention_days: change.to };
});

/**
 * Records a browser-storage consent choice (NFR-044, Amendment 13). The choice
 * itself lives in the browser (the `wiss_consent` cookie, lib/consent.ts); this
 * adds it to the audit trail for a signed-in user, so "when did I agree to
 * that" has an answer. An anonymous visitor's choice is not recorded anywhere
 * but their own browser.
 */
export const POST_consent = publicRoute(async ({ principal, request }) => {
  const body = await readJson(request);
  if (typeof body.preferences !== "boolean") {
    throw problem.validation("preferences must be true or false.", { field: "preferences" });
  }
  if (!principal) return { recorded: false };
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "consent.changed",
    targetType: "browser_storage",
    ip: clientIp(request),
    userAgent: request.headers.get("user-agent"),
    metadata: { category: "preferences", granted: body.preferences, mechanism: "cookie:wiss_consent" },
  });
  return { recorded: true };
});
