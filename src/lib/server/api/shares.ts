import "server-only";
import { requireWriter, type Principal } from "../auth";
import { audit } from "../audit";
import { hashToken, hmacHex, newToken, ulid } from "../crypto";
import { withService, withServiceTx, withUser } from "../db";
import { env } from "../env";
import { field, publicRoute, readJson, route } from "../http";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { notify } from "../notify";
import { problem } from "../problem";
import { SHARE_ACCESS, VIEW_LEVELS, asViewLevel, readViewLevel, viewAllows, type ShareAccess, type ViewLevel } from "../sharing";
import { BUCKETS, signRead } from "../storage";
import { readSession, type SessionRow } from "../sessions";
import { readMeetingPreview } from "../meeting-preview";

/**
 * Sharing and clips. FR-MTG-005, FR-MTG-007.
 *
 * A meeting is shared three ways, and the dialog names each one, because the
 * difference is "these people" against "my team" against "anyone holding the
 * link":
 *
 *   people     A grantee email each. The recipient signs in and RLS admits
 *              them (A4); each is sent an invitation by email
 *              (workers/shareInvite.ts). An address with no account yet is
 *              kept, and linked when its owner signs up and confirms it
 *              (auth.ts, linkPendingShares).
 *   access     The meeting's general access (sessions.share_access, 0053):
 *              restricted, workspace (A5), or link — which adds the general
 *              link, one per meeting. Its token is an HMAC of the share row's
 *              id, so the owner can copy it again at any time while the table
 *              holds only its SHA-256, like every other token.
 *   links      Expiring links and clips, issued one at a time. A random token,
 *              returned once and stored only as its SHA-256. Anyone with it
 *              may view, read-only, until it expires or is revoked.
 *
 * What every one of them shows is the meeting's view level (share_view, see
 * ../sharing.ts): the summary, the transcript too, or the recording too. Only
 * the owner and the admins of the meeting's own workspace (A1, A2) change any
 * of it; everyone else who can read the meeting sees who else can.
 *
 * A link may carry a range, which makes it a clip: that stretch of the
 * transcript and a real excerpt of the recording, cut by the export.clip job
 * into its own object. The public view signs that object and nothing else —
 * it used to sign the whole meeting's media and ask the browser to stop
 * playing at the end of the range, which gave anyone holding a clip link the
 * full recording.
 */

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** People added in one request. The invitation emails are rate-limited by the route as well. */
const MAX_RECIPIENTS = 20;

/**
 * The session, through RLS — a row only if §5.1 grants this user access.
 *
 * `writable` is A1 or A2 (writable_session_ids, 0009): the owner, or an admin
 * of the meeting's own workspace. That, not the workspace the caller happens to
 * be acting in, is who may share and manage shares — the same rule the meeting
 * page uses to offer Share, and the one PATCH /sessions/:id applies. A reader
 * (A3 folder, A4 share, A5 workspace) never may: a person given a meeting to
 * read must not be able to turn it into a public link.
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
      share_access: ShareAccess;
      share_view: ViewLevel;
      happened: Date;
    }>(
      `select id, workspace_id, title, owner_user_id, duration_seconds,
              (media_key is not null or playback_key is not null) as has_media,
              id in (select app.writable_session_ids()) as writable,
              share_access, share_view, coalesce(started_at, created_at) as happened
         from app.sessions
        where id = $1 and deleted_at is null`,
      [sessionId],
    ),
  );
  if (!row) throw problem.notFound("session");
  return row;
}

type Session = Awaited<ReturnType<typeof readableSession>>;

/** Change rights: A1 or A2, and not a viewer where the caller is acting (requireWriter). */
function canEdit(principal: Principal, session: Session): boolean {
  return session.writable && principal.role !== "viewer";
}

function requireEditor(principal: Principal, session: Session): void {
  requireWriter(principal);
  if (!session.writable) throw problem.forbidden("Only the meeting's owner or a workspace admin can share it.");
}

/** The general link's token: derived, never stored. Rotating AUTH_SECRET retires every general link. */
function generalLinkToken(shareId: string): string {
  return hmacHex(env.authSecret, `share-link:${shareId}`);
}

const meetingUrl = (sessionId: string) => `${env.appUrl}/meetings/${sessionId}`;

/** The meeting's live general link, made if there is none. Called only for `link` access. */
async function ensureGeneralLink(session: Session, userId: string): Promise<string> {
  const id = await withServiceTx(async (db) => {
    // Tenant predicate: session and workspace, the session resolved through RLS by the caller.
    const live = await db.maybe<{ id: string }>(
      `select id from app.session_shares
        where session_id = $1 and workspace_id = $2 and general_link and revoked_at is null`,
      [session.id, session.workspace_id],
    );
    if (live) return live.id;
    const fresh = ulid();
    const made = await db.maybe<{ id: string }>(
      `insert into app.session_shares (id, session_id, workspace_id, public_token_hash, created_by, general_link)
       values ($1,$2,$3,$4,$5,true)
       on conflict (session_id) where general_link and revoked_at is null do nothing
       returning id`,
      [fresh, session.id, session.workspace_id, hashToken(generalLinkToken(fresh)), userId],
    );
    if (made) return made.id;
    // Made by a concurrent request a moment ago.
    const raced = await db.one<{ id: string }>(
      `select id from app.session_shares
        where session_id = $1 and workspace_id = $2 and general_link and revoked_at is null`,
      [session.id, session.workspace_id],
    );
    return raced.id;
  });
  return generalLinkToken(id);
}

// ---------------------------------------------------------------------------
// GET /sessions/:id/sharing — the share dialog's state
// ---------------------------------------------------------------------------
async function sharingState(principal: Principal, session: Session) {
  const editor = canEdit(principal, session);
  const data = await withService(async (db) => {
    // Tenant predicate: session_id and workspace_id on every statement; the
    // session was resolved through RLS. Account rows are read only for the
    // owner and the people it was shared with — the names the dialog shows.
    const host = await db.maybe<{ name: string | null; email: string }>(
      "select nullif(display_name, '') as name, email::text as email from app.users where id = $1",
      [session.owner_user_id],
    );
    const workspace = await db.maybe<{ name: string }>("select name from app.workspaces where id = $1", [
      session.workspace_id,
    ]);
    const people = await db.query<{
      share_id: string;
      user_id: string | null;
      email: string;
      name: string | null;
      teammate: boolean;
    }>(
      `select distinct on (coalesce(u.email::text, x.grantee_email::text))
              x.id as share_id, u.id as user_id, coalesce(u.email::text, x.grantee_email::text) as email,
              nullif(u.display_name, '') as name,
              exists (select 1 from app.memberships m
                       where m.workspace_id = x.workspace_id and m.user_id = u.id
                         and m.accepted_at is not null and m.revoked_at is null) as teammate
         from app.session_shares x
         left join app.users u on u.id = x.grantee_user_id and u.deleted_at is null
        where x.session_id = $1 and x.workspace_id = $2 and x.revoked_at is null
          and x.public_token_hash is null and x.range_start_ms is null
          and (x.expires_at is null or x.expires_at > now())
          and coalesce(u.email::text, x.grantee_email::text) is not null
        order by coalesce(u.email::text, x.grantee_email::text), x.created_at`,
      [session.id, session.workspace_id],
    );
    // Expiring links and clips: what the editor can revoke. Everyone sees the
    // ones they made themselves.
    const links = await db.query(
      `select id as share_id, title, expires_at, range_start_ms, range_end_ms, clip_status, created_at
         from app.session_shares
        where session_id = $1 and workspace_id = $2 and revoked_at is null and not general_link
          and public_token_hash is not null and (expires_at is null or expires_at > now())
          and ($3::boolean or created_by = $4)
        order by created_at desc`,
      [session.id, session.workspace_id, editor, principal.userId],
    );
    // The people the editor can add by name: the meeting's own workspace.
    const members = editor
      ? await db.query<{ user_id: string; name: string | null; email: string }>(
          `select u.id as user_id, nullif(u.display_name, '') as name, u.email::text as email
             from app.memberships m
             join app.users u on u.id = m.user_id and u.deleted_at is null
            where m.workspace_id = $1 and m.accepted_at is not null and m.revoked_at is null
            order by coalesce(nullif(u.display_name, ''), u.email::text)
            limit 500`,
          [session.workspace_id],
        )
      : null;
    return { host, workspace, people: people.rows, links: links.rows, members: members?.rows ?? [] };
  });

  const token = editor && session.share_access === "link" ? await ensureGeneralLink(session, principal.userId) : null;
  return {
    session: { id: session.id, title: session.title, happened: session.happened },
    host: { user_id: session.owner_user_id, name: data.host?.name ?? null, email: data.host?.email ?? null },
    workspace_name: data.workspace?.name ?? "",
    can_edit: editor,
    access: session.share_access,
    view: session.share_view,
    app_url: meetingUrl(session.id),
    // The general link is the editor's to hand out; a reader copies the
    // meeting's own address, which works for whoever already has access.
    link_url: token ? `${env.appUrl}/s/${token}` : null,
    embed_url: token ? `${env.appUrl}/embed/${token}` : null,
    people: data.people
      .filter((p) => p.user_id !== session.owner_user_id)
      .map((p) => ({ ...p, pending: !p.user_id })),
    links: data.links,
    members: data.members.filter((m) => m.user_id !== session.owner_user_id),
  };
}

export const GET_sharing = route(async ({ principal, params }) => {
  const session = await readableSession(principal.userId, params.id);
  return sharingState(principal, session);
});

export async function getMeetingPreview(principal: Principal, sessionId: string) {
  const { session, view } = await withUser(principal.userId, async db => {
    const session = await readSession(db, sessionId);
    const view = await readViewLevel(db, sessionId);
    if (!view) throw problem.notFound("session");
    return { session, view };
  });
  // Tenant predicate: the session and workspace just authorized through RLS;
  // the projection applies the reader's current view, including on every poll.
  return withService(db => readMeetingPreview(db, session, view));
}

export const GET_preview = route(async ({ principal, params }) => Response.json(
  await getMeetingPreview(principal, params.id), { headers: { "cache-control": "private, no-store" } },
));

// ---------------------------------------------------------------------------
// PUT /sessions/:id/sharing — general access and view level
// ---------------------------------------------------------------------------
export const PUT_sharing = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  const access = "access" in body ? field.enum(body, "access", SHARE_ACCESS) : null;
  const view = "view" in body ? field.enum(body, "view", VIEW_LEVELS) : null;
  if (!access && !view) throw problem.validation("Nothing to change: send access, view, or both.");

  const before = await readableSession(principal.userId, params.id);
  requireEditor(principal, before);

  await withUser(principal.userId, (db) =>
    // sessions_write (A1, A2) applies as well; the check above is what gives a reason.
    db.query(
      `update app.sessions set share_access = coalesce($2, share_access), share_view = coalesce($3, share_view)
        where id = $1`,
      [before.id, access, view],
    ),
  );
  // Leaving `link` ends the general link at once; returning to it makes a new
  // one, so a link handed out before is not revived.
  if (before.share_access === "link" && access && access !== "link") {
    await withService((db) =>
      // Tenant predicate: the session resolved through RLS above, and its workspace.
      db.query(
        `update app.session_shares set revoked_at = now()
          where session_id = $1 and workspace_id = $2 and general_link and revoked_at is null`,
        [before.id, before.workspace_id],
      ),
    );
  }
  await audit({
    actorUserId: principal.userId,
    workspaceId: before.workspace_id,
    action: "session.shared",
    targetType: "session",
    targetId: before.id,
    metadata: {
      setting: "general",
      access: access ?? before.share_access,
      view: view ?? before.share_view,
      from: { access: before.share_access, view: before.share_view },
    },
  });
  return sharingState(principal, await readableSession(principal.userId, params.id));
});

// ---------------------------------------------------------------------------
// POST /sessions/:id/share — people, or one expiring link / clip
// ---------------------------------------------------------------------------

/** `emails` (or the older single `grantee_email`), normalised, de-duplicated, each a plausible address. */
function recipients(body: Record<string, unknown>): string[] {
  const raw = Array.isArray(body.emails)
    ? body.emails
    : body.grantee_email !== undefined
      ? [body.grantee_email]
      : [];
  if (raw.length > MAX_RECIPIENTS) {
    throw problem.validation(`Share with at most ${MAX_RECIPIENTS} people at a time.`, { field: "emails" });
  }
  const out = new Set<string>();
  for (const item of raw) {
    const email = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!email || email.length > 320 || !EMAIL.test(email)) {
      throw problem.validation(`"${String(item).slice(0, 80)}" is not an email address.`, {
        field: "emails",
        value: String(item).slice(0, 320),
      });
    }
    out.add(email);
  }
  if (!out.size) {
    throw problem.validation("grantee_email is required to share with a person.", { field: "grantee_email" });
  }
  return [...out];
}

export const POST_share = route(
  async ({ principal, params, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const mode = field.enum(body, "mode", ["person", "link"] as const, "person");
    const hasRange = "range_start_ms" in body || "range_end_ms" in body;
    // A clip grants its range and no more. A person share admits its recipient
    // to the whole meeting through RLS (A4), so a clip travels as a link —
    // which can itself be sent by email or WhatsApp.
    if (hasRange && mode === "person") {
      throw problem.validation("A clip is shared by link. Send the link to the person instead.", { field: "mode" });
    }
    if (mode === "person") return sharePeople(principal, params.id, recipients(body));

    // A public link must end; thirty days is the ceiling.
    const hours = "expires_in_hours" in body ? field.int(body, "expires_in_hours", { min: 1, max: 720 }) : 72;
    const expiresAt = new Date(Date.now() + hours * 3_600_000);

    const rangeStart = hasRange ? field.int(body, "range_start_ms", { min: 0, max: 86_400_000 }) : null;
    const rangeEnd = hasRange ? field.int(body, "range_end_ms", { min: 1, max: 86_400_000 }) : null;
    if (rangeStart !== null && rangeEnd !== null && rangeEnd <= rangeStart) {
      throw problem.validation("A clip must end after it starts.", { field: "range_end_ms" });
    }
    const title = field.optionalString(body, "title", { max: 200 }) ?? null;

    const session = await readableSession(principal.userId, params.id);
    requireEditor(principal, session);
    if (rangeStart !== null && session.duration_seconds && rangeStart >= session.duration_seconds * 1000 + 1000) {
      throw problem.validation("The clip starts after the recording ends.", { field: "range_start_ms" });
    }
    // A clip is a stretch of the transcript and the recording; at the summary
    // level its holder would be shown neither.
    if (rangeStart !== null && session.share_view === "summary") {
      throw problem.validation("This meeting shares the summary only, so a clip would show nothing.", {
        field: "range_start_ms",
        code: "view_level",
      });
    }
    const clipPending = rangeStart !== null && session.has_media;
    const link = newToken();

    const share = await withServiceTx(async (db) => {
      // Tenant predicate: the session was resolved through RLS above, and its
      // workspace is written alongside it. §5.3
      const created = await db.one<{ id: string }>(
        `insert into app.session_shares
           (session_id, workspace_id, public_token_hash, created_by, expires_at,
            range_start_ms, range_end_ms, title, clip_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         returning id`,
        [
          session.id,
          session.workspace_id,
          link.hash,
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

    await audit({
      actorUserId: principal.userId,
      workspaceId: session.workspace_id,
      action: "session.shared",
      targetType: "session",
      targetId: session.id,
      metadata: { mode, clip: rangeStart !== null, expires_at: expiresAt.toISOString() },
    });

    return {
      share_id: share.id,
      mode,
      // The token appears here once and nowhere else. Not idempotent for that
      // reason: a replay store would have to keep the usable token.
      url: `${env.appUrl}/s/${link.token}`,
      expires_at: expiresAt.toISOString(),
      clip_status: clipPending ? "pending" : null,
    };
  },
  // Each person added is an email sent, so the route is limited per sharer
  // well below the general write bucket.
  { status: 201, rateLimit: { limit: 30, windowSeconds: 3600 } },
);

/**
 * Adds people. Idempotent per address: someone who already has access through
 * a live share is reported, not added again and not emailed again. Each new
 * grant enqueues one invitation in the transaction that makes it, keyed by the
 * share id, so a retried job cannot mail twice.
 */
export async function sharePeople(principal: Principal, sessionId: string, emails: string[]) {
  const session = await readableSession(principal.userId, sessionId);
  requireEditor(principal, session);

  const added = await withServiceTx(async (db) => {
    // Service pool: resolving an address to an account is necessarily
    // cross-tenant. Only ids and addresses are read, only to set the grantees.
    // Tenant predicate on the shares: the session resolved through RLS, and its workspace.
    const accounts = await db.query<{ id: string; email: string }>(
      "select id, email::text as email from app.users where email = any($1::citext[]) and deleted_at is null",
      [emails],
    );
    const byEmail = new Map(accounts.rows.map((a) => [a.email.toLowerCase(), a.id]));
    const live = await db.query<{ email: string }>(
      `select lower(coalesce(u.email::text, x.grantee_email::text)) as email
         from app.session_shares x
         left join app.users u on u.id = x.grantee_user_id
        where x.session_id = $1 and x.workspace_id = $2 and x.revoked_at is null
          and x.public_token_hash is null and x.range_start_ms is null
          and (x.expires_at is null or x.expires_at > now())`,
      [session.id, session.workspace_id],
    );
    const already = new Set(live.rows.map((r) => r.email));

    const out: { share_id: string | null; email: string; user_id: string | null; status: "added" | "existing" | "owner" }[] = [];
    for (const email of emails) {
      const userId = byEmail.get(email) ?? null;
      if (userId === session.owner_user_id) {
        out.push({ share_id: null, email, user_id: userId, status: "owner" });
        continue;
      }
      if (already.has(email)) {
        out.push({ share_id: null, email, user_id: userId, status: "existing" });
        continue;
      }
      const row = await db.one<{ id: string }>(
        `insert into app.session_shares (session_id, workspace_id, grantee_user_id, grantee_email, created_by)
         values ($1,$2,$3,$4,$5) returning id`,
        [session.id, session.workspace_id, userId, email, principal.userId],
      );
      await enqueue(
        db,
        QUEUES.deliverEmail,
        { kind: "share_invite", share_id: row.id },
        { key: idempotencyKey(QUEUES.deliverEmail, ["share_invite", row.id]) },
      );
      already.add(email);
      out.push({ share_id: row.id, email, user_id: userId, status: "added" });
    }
    return out;
  });

  // In the app as well, for those who have an account. The email is the
  // invitation's own (events.ts: session.shared is emailed elsewhere).
  for (const r of added) {
    if (r.status !== "added" || !r.user_id) continue;
    await notify(r.user_id, {
      kind: "shared",
      title: "session.shared",
      body: session.title,
      workspaceId: session.workspace_id,
      sessionId: session.id,
    });
  }
  const fresh = added.filter((r) => r.status === "added");
  if (fresh.length) {
    await audit({
      actorUserId: principal.userId,
      workspaceId: session.workspace_id,
      action: "session.shared",
      targetType: "session",
      targetId: session.id,
      metadata: { mode: "person", grantee_emails: fresh.map((r) => r.email), view: session.share_view },
    });
  }

  const first = fresh[0] ?? added[0];
  return {
    mode: "person" as const,
    added: added.map((r) => ({ share_id: r.share_id, email: r.email, has_account: !!r.user_id, status: r.status })),
    share_id: first?.share_id ?? null,
    url: meetingUrl(session.id),
    expires_at: null,
    clip_status: null,
    // Every new person is sent an invitation; an address without an account
    // gets one that signs them up (workers/shareInvite.ts).
    notified: fresh.length > 0,
  };
}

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
        where session_id = $1 and workspace_id = $2 and revoked_at is null and not general_link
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
    db.maybe<{
      id: string;
      session_id: string;
      workspace_id: string;
      created_by: string;
      grantee_user_id: string | null;
      grantee_email: string | null;
      person: boolean;
    }>(
      `select id, session_id, workspace_id, created_by, grantee_user_id, grantee_email::text as grantee_email,
              (public_token_hash is null and range_start_ms is null) as person
         from app.session_shares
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

  // Removing a person removes their access, so every live grant to that
  // person on this meeting goes — one row in the dialog may stand for two
  // made before the dialog de-duplicated them.
  await withService((db) =>
    // Tenant predicate: the share's session and workspace.
    share.person
      ? db.query(
          `update app.session_shares set revoked_at = now()
            where session_id = $1 and workspace_id = $2 and revoked_at is null
              and public_token_hash is null and range_start_ms is null
              and (id = $3 or grantee_user_id = $4 or grantee_email = $5::citext)`,
          [share.session_id, share.workspace_id, share.id, share.grantee_user_id, share.grantee_email],
        )
      : db.query("update app.session_shares set revoked_at = now() where id = $1 and workspace_id = $2", [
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
    metadata: { share_id: share.id, grantee_email: share.grantee_email },
  });
  return { ok: true };
});

/**
 * GET /public/shares/:token — the read-only view behind a public link, and
 * the embed (/embed/:token) — the same view, framed elsewhere.
 *
 * Anonymous by design: the token is the authorisation. It is compared by hash,
 * so the database never holds a usable one, and an expired or revoked share is
 * indistinguishable from one that never existed. A general link also needs
 * the meeting to still be on `link` access.
 *
 * What it carries follows the meeting's view level: the summary and action
 * items always (for a whole-meeting link), the transcript from `transcript`,
 * the recording from `full`. What is not shown is not sent.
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
      general_link: boolean;
    }>(
      `select id, session_id, workspace_id, range_start_ms, range_end_ms, title, expires_at,
              clip_status, clip_key, clip_mime, general_link
         from app.session_shares
        where public_token_hash = $1 and revoked_at is null
          and (expires_at is null or expires_at > now())`,
      [hashToken(token)],
    );
    if (!share) return null;

    const session = await db.maybe<SessionRow & {
      share_access: string;
      share_view: string;
    }>(
      `select id, workspace_id, title, started_at, ended_at, created_at, source, status,
              leave_requested_at, provider_completed_at, external_bot_id, live_transcript_enabled,
              language, media_key, playback_key, has_video, share_access, share_view
         from app.sessions
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [share.session_id, share.workspace_id],
    );
    if (!session) return null;
    if (share.general_link && session.share_access !== "link") return null;

    const view = asViewLevel(session.share_view);
    const transcript = viewAllows(view, "transcript");
    const clip = share.range_start_ms !== null && share.range_end_ms !== null;
    const preview = !clip && ["bot", "browser"].includes(session.source)
      && !["ready", "cancelled", "deleted"].includes(session.status)
      ? await readMeetingPreview(db, session, view) : null;
    const utterances = transcript
      ? await db.query<{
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
        )
      : null;
    // A clip names only the people who speak in it; without the transcript
    // there is no one to name.
    const labels = [...new Set((utterances?.rows ?? []).map((u) => u.speaker_label).filter((l): l is string => !!l))];
    const participants = transcript
      ? await db.query<{ speaker_label: string | null; display_name: string }>(
          clip
            ? `select speaker_label, display_name from app.participants
                where session_id = $1 and workspace_id = $2 and speaker_label = any($3::text[])`
            : "select speaker_label, display_name from app.participants where session_id = $1 and workspace_id = $2",
          clip ? [share.session_id, share.workspace_id, labels] : [share.session_id, share.workspace_id],
        )
      : null;
    // A clip is the excerpt and its text — not the whole meeting's summary.
    const summary = clip
      ? null
      : await db.maybe(
          `select overview, key_points, decisions, open_questions, sections, template from app.summaries
            where id = app.primary_summary_id($1) and workspace_id = $2`,
          [share.session_id, share.workspace_id],
        );
    const actions = clip
      ? null
      : await db.query<{ text: string; owner: string | null; due_date: string | null; status: string }>(
          `select a.text, p.display_name as owner, to_char(a.due_date, 'YYYY-MM-DD') as due_date, a.status
             from app.action_items a
             left join app.participants p on p.id = a.owner_participant_id and p.workspace_id = a.workspace_id
            where a.session_id = $1 and a.workspace_id = $2 and a.deleted_at is null and a.status <> 'dismissed'
            order by a.created_at`,
          [share.session_id, share.workspace_id],
        );
    return {
      share,
      session,
      view,
      preview,
      utterances: utterances?.rows ?? [],
      participants: participants?.rows ?? [],
      summary,
      actions: actions?.rows ?? [],
    };
  });
  if (!data) throw problem.notFound("share");

  const clip = data.share.range_start_ms !== null && data.share.range_end_ms !== null;
  let mediaUrl: string | null = null;
  let mediaKind: "audio" | "video" = data.session.has_video ? "video" : "audio";
  if (!viewAllows(data.view, "full")) {
    // The recording is not part of what this meeting shares.
  } else if (clip) {
    // Only the excerpt, and only once it exists.
    if (data.share.clip_status === "ready" && data.share.clip_key) {
      mediaUrl = await signRead(BUCKETS.exports, data.share.clip_key);
      mediaKind = data.share.clip_mime?.startsWith("video/") ? "video" : "audio";
    }
  } else {
    const key = data.session.playback_key ?? data.session.media_key;
    mediaUrl = key ? await signRead(data.session.playback_key ? BUCKETS.playback : BUCKETS.raw, key) : null;
  }

  return Response.json({
    title: data.share.title || data.session.title,
    session_title: data.session.title,
    started_at: data.session.started_at,
    language: data.session.language,
    expires_at: data.share.expires_at,
    view: data.view,
    status: data.session.status,
    preview: data.preview,
    range: clip ? { start_ms: data.share.range_start_ms, end_ms: data.share.range_end_ms } : null,
    clip_status: clip && viewAllows(data.view, "full") ? (data.share.clip_status ?? "unavailable") : null,
    media_url: mediaUrl,
    media_kind: mediaKind,
    summary: data.summary,
    actions: data.actions,
    utterances: data.utterances,
    participants: data.participants,
  }, { headers: { "cache-control": "private, no-store" } });
});
