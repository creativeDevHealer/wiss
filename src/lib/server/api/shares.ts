import "server-only";
import { requireWriter } from "../auth";
import { audit } from "../audit";
import { hashToken, newToken } from "../crypto";
import { withService, withServiceTx, withUser } from "../db";
import { env } from "../env";
import { field, publicRoute, readJson, route } from "../http";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { notify } from "../notify";
import { problem } from "../problem";
import { BUCKETS, signRead } from "../storage";

/**
 * Sharing and clips. FR-MTG-005, FR-MTG-007.
 *
 * Two modes, and the interface states which is which, because the difference
 * is "only this person" against "anyone holding the link":
 *
 *   person  A grantee email. The recipient signs in and RLS admits them (A4).
 *           An address with no account yet is kept, and linked when its owner
 *           signs up and confirms it (auth.ts, linkPendingShares).
 *   link    A random token, returned once and stored only as its SHA-256.
 *           Anyone with it may view, read-only, until it expires or is
 *           revoked. Expiry is mandatory.
 *
 * A link may carry a range, which makes it a clip: that stretch of the
 * transcript and a real excerpt of the recording, cut by the export.clip job
 * into its own object. The public view signs that object and nothing else —
 * it used to sign the whole meeting's media and ask the browser to stop
 * playing at the end of the range, which gave anyone holding a clip link the
 * full recording.
 */

/**
 * The session, through RLS — a row only if §5.1 grants this user access.
 *
 * `writable` is A1 or A2 (writable_session_ids, 0009): the owner, or an admin
 * of the meeting's own workspace. That, not the workspace the caller happens to
 * be acting in, is who may share and manage shares — the same rule the meeting
 * page uses to offer Share, and the one PATCH /sessions/:id applies. A reader
 * (A3 folder, A4 share) never may: a person given a meeting to read must not be
 * able to turn it into a public link.
 */
async function readableSession(userId: string, sessionId: string) {
  const row = await withUser(userId, (db) =>
    db.maybe<{
      id: string;
      workspace_id: string;
      title: string;
      owner_user_id: string;
      duration_seconds: number | null;
      has_media: boolean;
      writable: boolean;
    }>(
      `select id, workspace_id, title, owner_user_id, duration_seconds,
              (media_key is not null or playback_key is not null) as has_media,
              id in (select app.writable_session_ids()) as writable
         from app.sessions
        where id = $1 and deleted_at is null`,
      [sessionId],
    ),
  );
  if (!row) throw problem.notFound("session");
  return row;
}

export const POST_share = route(
  async ({ principal, params, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const mode = field.enum(body, "mode", ["person", "link"] as const, "person");
    const email = field.optionalString(body, "grantee_email", { max: 320 })?.trim().toLowerCase();
    if (mode === "person" && !email) {
      throw problem.validation("grantee_email is required to share with a person.", {
        field: "grantee_email",
      });
    }

    // A public link must end; thirty days is the ceiling.
    const hours =
      mode === "link"
        ? "expires_in_hours" in body
          ? field.int(body, "expires_in_hours", { min: 1, max: 720 })
          : 72
        : null;
    const expiresAt = hours ? new Date(Date.now() + hours * 3_600_000) : null;

    const hasRange = "range_start_ms" in body || "range_end_ms" in body;
    const rangeStart = hasRange ? field.int(body, "range_start_ms", { min: 0, max: 86_400_000 }) : null;
    const rangeEnd = hasRange ? field.int(body, "range_end_ms", { min: 1, max: 86_400_000 }) : null;
    if (rangeStart !== null && rangeEnd !== null && rangeEnd <= rangeStart) {
      throw problem.validation("A clip must end after it starts.", { field: "range_end_ms" });
    }
    // A clip grants its range and no more. A person share admits its recipient
    // to the whole meeting through RLS (A4), so a clip travels as a link —
    // which can itself be sent by email or WhatsApp.
    if (hasRange && mode === "person") {
      throw problem.validation("A clip is shared by link. Send the link to the person instead.", { field: "mode" });
    }
    const title = field.optionalString(body, "title", { max: 200 }) ?? null;

    const session = await readableSession(principal.userId, params.id);
    if (!session.writable) throw problem.forbidden("Only the meeting's owner or a workspace admin can share it.");
    if (rangeStart !== null && session.duration_seconds && rangeStart >= session.duration_seconds * 1000 + 1000) {
      throw problem.validation("The clip starts after the recording ends.", { field: "range_start_ms" });
    }
    const clipPending = rangeStart !== null && session.has_media;

    const grantee =
      mode === "person" && email
        ? await withService((db) =>
            // Service pool: resolving an address to an account is necessarily
            // cross-tenant. Only the id is read, only to set the grantee.
            db.maybe<{ id: string }>(
              "select id from app.users where email = $1 and deleted_at is null",
              [email],
            ),
          )
        : null;
    const link = mode === "link" ? newToken() : null;

    const share = await withServiceTx(async (db) => {
      // Tenant predicate: the session was resolved through RLS above, and its
      // workspace is written alongside it. §5.3
      const created = await db.one<{ id: string }>(
        `insert into app.session_shares
           (session_id, workspace_id, grantee_user_id, grantee_email, public_token_hash,
            created_by, expires_at, range_start_ms, range_end_ms, title, clip_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         returning id`,
        [
          session.id,
          session.workspace_id,
          grantee?.id ?? null,
          mode === "person" ? email : null,
          link?.hash ?? null,
          principal.userId,
          expiresAt,
          rangeStart,
          rangeEnd,
          title,
          clipPending ? "pending" : null,
        ],
      );
      // FR-MTG-007: the excerpt is cut off the request path, in the same
      // transaction as the row, so a share never exists without its job.
      if (clipPending) {
        await enqueue(
          db,
          QUEUES.clipRender,
          { share_id: created.id, session_id: session.id, workspace_id: session.workspace_id },
          { key: idempotencyKey(QUEUES.clipRender, [created.id]) },
        );
      }
      return created;
    });

    if (grantee) {
      await notify(grantee.id, {
        kind: "shared",
        title: "session.shared",
        body: session.title,
        workspaceId: session.workspace_id,
        sessionId: session.id,
      });
    }
    await audit({
      actorUserId: principal.userId,
      workspaceId: session.workspace_id,
      action: "session.shared",
      targetType: "session",
      targetId: session.id,
      metadata: {
        mode,
        grantee_email: email ?? null,
        clip: rangeStart !== null,
        expires_at: expiresAt?.toISOString() ?? null,
      },
    });

    return {
      share_id: share.id,
      mode,
      // The token appears here once and nowhere else. Not idempotent for that
      // reason: a replay store would have to keep the usable token.
      url: link ? `${env.appUrl}/s/${link.token}` : `${env.appUrl}/meetings/${session.id}`,
      expires_at: expiresAt?.toISOString() ?? null,
      clip_status: clipPending ? "pending" : null,
      // A person share reaches an address with an account at once (RLS A4 and
      // a notification). An address without one is kept for when it signs up,
      // and nothing is sent to it — the sharer has to pass the link on.
      notified: !!grantee,
    };
  },
  { status: 201 },
);

/** GET /sessions/:id/shares — live shares, for review and revocation. */
export const GET_shares = route(async ({ principal, params }) => {
  const session = await readableSession(principal.userId, params.id);
  // Everyone sees the shares they created; the owner and the admins *of the
  // session's workspace* (A1, A2) see all of them, whichever workspace they are
  // acting in. A recipient does not get a list of who else received the meeting.
  const seesAll = session.writable;
  const rows = await withService((db) =>
    // Tenant predicate: session and workspace, the session resolved through RLS.
    db.query(
      `select id, grantee_email, (public_token_hash is not null) as is_link,
              range_start_ms, range_end_ms, title, expires_at, created_at, clip_status
         from app.session_shares
        where session_id = $1 and workspace_id = $2 and revoked_at is null
          and (expires_at is null or expires_at > now())
          and ($3::boolean or created_by = $4)
        order by created_at desc`,
      [session.id, session.workspace_id, seesAll, principal.userId],
    ),
  );
  return { data: rows.rows };
});

/** DELETE /shares/:id — revokes a share at once; a public link stops working. */
export const DELETE_share = route(async ({ principal, params }) => {
  requireWriter(principal);
  // Tenant predicate: the share id; the caller is then checked against it and its session.
  const share = await withService((db) =>
    // Looked up by id, then checked against the caller's access below.
    db.maybe<{ id: string; session_id: string; workspace_id: string; created_by: string }>(
      `select id, session_id, workspace_id, created_by from app.session_shares
        where id = $1 and revoked_at is null`,
      [params.id],
    ),
  );
  if (!share) throw problem.notFound("share");
  // Its creator, or whoever may share the meeting (A1, A2 of the share's own
  // workspace) — not "an admin of whatever workspace the caller is acting in".
  if (share.created_by !== principal.userId) {
    const session = await readableSession(principal.userId, share.session_id).catch(() => null);
    if (!session || session.workspace_id !== share.workspace_id) throw problem.notFound("share");
    if (!session.writable) throw problem.forbidden();
  }

  // Tenant predicate: the share id and the caller's workspace.
  await withService((db) =>
    db.query("update app.session_shares set revoked_at = now() where id = $1 and workspace_id = $2", [
      share.id,
      share.workspace_id,
    ]),
  );
  await audit({
    actorUserId: principal.userId,
    workspaceId: share.workspace_id,
    action: "session.unshared",
    targetType: "session",
    targetId: share.session_id,
    metadata: { share_id: share.id },
  });
  return { ok: true };
});

/**
 * GET /public/shares/:token — the read-only view behind a public link.
 *
 * Anonymous by design: the token is the authorisation. It is compared by hash,
 * so the database never holds a usable one, and an expired or revoked share is
 * indistinguishable from one that never existed.
 */
export const GET_publicShare = publicRoute(async ({ params }) => {
  const token = String(params.token ?? "");
  if (!/^[A-Za-z0-9_-]{16,}$/.test(token)) throw problem.notFound("share");

  const data = await withService(async (db) => {
    // Service pool: there is no user. Every query below is pinned to the one
    // session and workspace the token resolves to.
    const share = await db.maybe<{
      id: string;
      session_id: string;
      workspace_id: string;
      range_start_ms: number | null;
      range_end_ms: number | null;
      title: string | null;
      expires_at: Date | null;
      clip_status: string | null;
      clip_key: string | null;
      clip_mime: string | null;
    }>(
      `select id, session_id, workspace_id, range_start_ms, range_end_ms, title, expires_at,
              clip_status, clip_key, clip_mime
         from app.session_shares
        where public_token_hash = $1 and revoked_at is null
          and (expires_at is null or expires_at > now())`,
      [hashToken(token)],
    );
    if (!share) return null;

    const session = await db.maybe<{
      title: string;
      started_at: Date | null;
      language: string;
      media_key: string | null;
      playback_key: string | null;
      has_video: boolean;
    }>(
      `select title, started_at, language, media_key, playback_key, has_video from app.sessions
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [share.session_id, share.workspace_id],
    );
    if (!session) return null;

    const clip = share.range_start_ms !== null && share.range_end_ms !== null;
    const utterances = await db.query<{
      id: string;
      speaker_label: string | null;
      start_ms: number;
      end_ms: number;
      text: string;
    }>(
      clip
        ? `select id, speaker_label, start_ms, end_ms, text from app.utterances
            where session_id = $1 and workspace_id = $2 and end_ms > $3 and start_ms < $4
            order by seq`
        : `select id, speaker_label, start_ms, end_ms, text from app.utterances
            where session_id = $1 and workspace_id = $2 order by seq`,
      clip
        ? [share.session_id, share.workspace_id, share.range_start_ms, share.range_end_ms]
        : [share.session_id, share.workspace_id],
    );
    // A clip names only the people who speak in it.
    const labels = [...new Set(utterances.rows.map((u) => u.speaker_label).filter((l): l is string => !!l))];
    const participants = await db.query<{ speaker_label: string | null; display_name: string }>(
      clip
        ? `select speaker_label, display_name from app.participants
            where session_id = $1 and workspace_id = $2 and speaker_label = any($3::text[])`
        : "select speaker_label, display_name from app.participants where session_id = $1 and workspace_id = $2",
      clip ? [share.session_id, share.workspace_id, labels] : [share.session_id, share.workspace_id],
    );
    // A clip is the excerpt and its text — not the whole meeting's summary.
    const summary = clip
      ? null
      : await db.maybe(
          `select overview, key_points, decisions, open_questions, sections, template from app.summaries
            where id = app.primary_summary_id($1) and workspace_id = $2`,
          [share.session_id, share.workspace_id],
        );
    return { share, session, utterances: utterances.rows, participants: participants.rows, summary };
  });
  if (!data) throw problem.notFound("share");

  const clip = data.share.range_start_ms !== null && data.share.range_end_ms !== null;
  let mediaUrl: string | null = null;
  let mediaKind: "audio" | "video" = data.session.has_video ? "video" : "audio";
  if (clip) {
    // Only the excerpt, and only once it exists.
    if (data.share.clip_status === "ready" && data.share.clip_key) {
      mediaUrl = await signRead(BUCKETS.exports, data.share.clip_key);
      mediaKind = data.share.clip_mime?.startsWith("video/") ? "video" : "audio";
    }
  } else {
    const key = data.session.playback_key ?? data.session.media_key;
    mediaUrl = key ? await signRead(data.session.playback_key ? BUCKETS.playback : BUCKETS.raw, key) : null;
  }

  return {
    title: data.share.title || data.session.title,
    session_title: data.session.title,
    started_at: data.session.started_at,
    language: data.session.language,
    expires_at: data.share.expires_at,
    range: clip ? { start_ms: data.share.range_start_ms, end_ms: data.share.range_end_ms } : null,
    clip_status: clip ? (data.share.clip_status ?? "unavailable") : null,
    media_url: mediaUrl,
    media_kind: mediaKind,
    summary: data.summary,
    utterances: data.utterances,
    participants: data.participants,
  };
});
