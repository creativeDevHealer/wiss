import "server-only";
import { withService, withServiceTx, withUser } from "../db";
import { cancelQueuedMetaConversions, requeueAfterGrant } from "../metaCapi";
import { cleanFbc, cleanFbp, cleanUserAgent } from "../../meta-capi-rules";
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
 *   POST /privacy/marketing-consent      {granted: boolean, fbp?, fbc?}   signed in
 *   POST /privacy/marketing-attribution  {fbp?, fbc?}                     signed in, granted only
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

/**
 * [growth] The signed-in user's explicit Meta measurement choice, from the
 * privacy settings buttons and nowhere else (migration 20261101120000).
 * `granted` must be an explicit boolean: nothing is inferred from a cookie,
 * a default or silence. Allowing keeps the browser's own Meta ids (_fbp/_fbc,
 * which exist only after this same consent) and its user agent, so a
 * server-side conversion matches the pixel's. Withdrawing erases them and
 * cancels every queued server-side conversion; a send already in flight
 * finishes first (the send holds the consent row).
 */
export const POST_marketingConsent = route(async ({ principal, request }) => {
  const body = await readJson(request);
  if (typeof body.granted !== "boolean") {
    throw problem.validation("granted must be true or false.", { field: "granted" });
  }
  const granted = body.granted;
  const fbp = granted ? cleanFbp(body.fbp) : null;
  const fbc = granted ? cleanFbc(body.fbc) : null;
  const userAgent = granted ? cleanUserAgent(request.headers.get("user-agent")) : null;
  // Tenant predicate: the principal's own user row.
  const cancelled = await withServiceTx(async (db) => {
    await db.query(
      `insert into app.marketing_consents (user_id, granted, decided_at, fbp, fbc, user_agent, updated_at)
       values ($1, $2, now(), $3, $4, $5, now())
       on conflict (user_id) do update
         set granted = excluded.granted, decided_at = now(), fbp = excluded.fbp, fbc = excluded.fbc,
             user_agent = excluded.user_agent, updated_at = now()`,
      [principal.userId, granted, fbp, fbc, userAgent],
    );
    if (granted) {
      await requeueAfterGrant(db, principal.userId);
      return 0;
    }
    return cancelQueuedMetaConversions(db, principal.userId);
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "consent.changed",
    targetType: "user",
    targetId: principal.userId,
    ip: clientIp(request),
    metadata: { category: "meta_measurement", granted, mechanism: "settings", cancelled_queued: cancelled },
  });
  return { granted };
});

/**
 * [growth] Refreshes the browser's Meta ids (a new ad click brings a new
 * _fbc) for a user whose server record already says granted. It cannot
 * create or widen consent: no granted row, nothing changes.
 */
export const POST_marketingAttribution = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const fbp = cleanFbp(body.fbp);
  const fbc = cleanFbc(body.fbc);
  if (!fbp && !fbc) return { updated: false };
  // Tenant predicate: the principal's own user row.
  const r = await withService((db) =>
    db.query(
      `update app.marketing_consents
          set fbp = coalesce($2, fbp), fbc = coalesce($3, fbc), user_agent = coalesce($4, user_agent), updated_at = now()
        where user_id = $1 and granted`,
      [principal.userId, fbp, fbc, cleanUserAgent(request.headers.get("user-agent"))],
    ),
  );
  return { updated: r.rowCount > 0 };
});
