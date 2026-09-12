import "server-only";
import { withUser, withService, withServiceTx } from "../db";
import { route, readJson, field, readPage, decodeCursor, paginate, clientIp } from "../http";
import { problem, ProblemError } from "../problem";
import {
  ACCOUNT_GRACE_DAYS,
  INVITE_TTL_DAYS,
  PUBLIC_EMAIL_DOMAINS,
  banSupabaseUser,
  emailDomain,
  endAllSessions,
  endOtherSessions,
  liveAuthUser,
  requireAdmin,
  requireRecentAuth,
  seatsUsedSql,
  sessionContext,
} from "../auth";
import { supabaseServer } from "../supabase";
import { audit, readAuditTrail } from "../audit";
import { encryptSecret, ulid } from "../crypto";
import { enqueue, enqueueNow, QUEUES } from "../jobs";
import { notify } from "../notify";
import { phoneLookupHash } from "../phone";
import { requireFeature } from "../quota";
import { capabilities } from "../env";
import {
  BUCKETS,
  getObject,
  objectKey,
  removeObjects,
  signRead,
  signUpload,
  storageDriverName,
} from "../storage";
import { toE164 } from "../../phone";
import { readMe } from "./auth";

/**
 * Profile, preferences, security, team and the data lifecycle.
 * §11 (spec), §20, §21, FR-AUTH-007/008, FR-SET-*, FR-TEA-*.
 */

// ---------------------------------------------------------------------------
// Profile. §11 General, C4
// ---------------------------------------------------------------------------

/** "pricing, security\nlaunch" or ["pricing", …] → a clean, bounded list. */
function topicList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\n،]/) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const t = item.trim().slice(0, 80);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= 20) break;
  }
  return out;
}

export const PATCH_profile = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const me = await withUser(principal.userId, async (db) => {
    const sets: string[] = [];
    const values: unknown[] = [principal.userId];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    const name = field.optionalString(body, "display_name", { max: 120 });
    if (name !== undefined) {
      if (!name) throw problem.validation("display_name cannot be empty.", { field: "display_name" });
      set("display_name", name);
    }
    if ("theme" in body) set("theme", field.enum(body, "theme", ["light", "dark", "system"] as const));
    if ("ui_locale" in body) set("ui_locale", field.enum(body, "ui_locale", ["he", "en"] as const));
    if ("role_tag" in body) set("role_tag", field.optionalString(body, "role_tag", { max: 120 }) || null);
    if ("company_name" in body) set("company_name", field.optionalString(body, "company_name", { max: 200 }) || null);
    if ("company_description" in body) {
      set("company_description", field.optionalString(body, "company_description", { max: 2000 }) || null);
    }
    if ("recurring_topics" in body) set("recurring_topics", topicList(body.recurring_topics));
    if (!sets.length) throw problem.validation("No writable fields in the request.");

    await db.query(`update app.users set ${sets.join(", ")} where id = $1`, values);
    return readMe(db, principal.userId);
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    metadata: { surface: "profile", fields: Object.keys(body).slice(0, 10) },
  });
  // The interface language is read by the root layout from a cookie (C22).
  if ("ui_locale" in body) {
    try {
      const { cookies } = await import("next/headers");
      (await cookies()).set("wiss_locale", String(me.user?.ui_locale ?? "he"), {
        path: "/",
        sameSite: "lax",
        maxAge: 365 * 24 * 3600,
      });
    } catch {
      /* read-only context */
    }
  }
  return me;
});

// ---------------------------------------------------------------------------
// Avatar. §11 General — at most 2 MB, straight to the avatars bucket.
//
// Keys are `{user_id}/{ulid}/avatar.{ext}`: user-first, so the account purge is
// one prefix delete, and a fresh ulid per upload, so a replaced picture is a
// new object and no cache serves the old one.
// ---------------------------------------------------------------------------
const AVATAR_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" } as const;
type AvatarType = keyof typeof AVATAR_TYPES;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** §20.2: content verified by its bytes, not the declared header. */
function looksLikeImage(body: Buffer): boolean {
  if (body.length < 12) return false;
  const png = body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47;
  const jpg = body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  const gif = body.subarray(0, 3).toString("ascii") === "GIF";
  const webp = body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP";
  return png || jpg || gif || webp;
}

function storageReady(): boolean {
  return storageDriverName() === "local" || capabilities().storage;
}

/** POST /profile/avatar {content_type, bytes} — a signed upload for one picture. */
export const POST_avatarUpload = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const type = field.enum(body, "content_type", Object.keys(AVATAR_TYPES) as AvatarType[]);
  const bytes = field.int(body, "bytes", { min: 1 });
  if (bytes > AVATAR_MAX_BYTES) {
    throw new ProblemError("payload_too_large", "A profile picture is at most 2 MB.", { max_bytes: AVATAR_MAX_BYTES });
  }
  if (!storageReady()) throw problem.notConfigured("Object storage (SUPABASE_SERVICE_ROLE_KEY)");

  const key = objectKey(principal.userId, ulid(), "avatar", AVATAR_TYPES[type]);
  const upload = await signUpload(BUCKETS.avatars, key, 600);
  return {
    key,
    upload_url: upload.url,
    upload_headers: upload.token ? { authorization: `Bearer ${upload.token}`, "content-type": type } : { "content-type": type },
    max_bytes: AVATAR_MAX_BYTES,
  };
});

/** POST /profile/avatar/complete {key} — verifies the upload and makes it the picture. */
export const POST_avatarComplete = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const key = field.string(body, "key", { max: 200 });
  if (!new RegExp(`^${principal.userId}/[0-9A-HJKMNP-TV-Z]{26}/avatar\\.(png|jpg|webp|gif)$`).test(key)) {
    throw problem.validation("Not an upload key for this account.", { field: "key" });
  }

  let stored: Buffer;
  try {
    stored = await getObject(BUCKETS.avatars, key);
  } catch {
    throw problem.validation("The upload did not arrive. Try again.", { field: "key", code: "upload_missing" });
  }
  if (stored.length > AVATAR_MAX_BYTES || !looksLikeImage(stored)) {
    await removeObjects(BUCKETS.avatars, [key]).catch(() => {});
    if (stored.length > AVATAR_MAX_BYTES) {
      throw new ProblemError("payload_too_large", "A profile picture is at most 2 MB.", { max_bytes: AVATAR_MAX_BYTES });
    }
    throw new ProblemError("unsupported_media_type", "The file is not a PNG, JPEG, WebP or GIF image.");
  }

  const { previous, me } = await withUser(principal.userId, async (db) => {
    const prior = await db.one<{ avatar_path: string | null }>("select avatar_path from app.users where id = $1", [
      principal.userId,
    ]);
    await db.query("update app.users set avatar_path = $2 where id = $1", [principal.userId, key]);
    return { previous: prior.avatar_path, me: await readMe(db, principal.userId) };
  });
  if (previous && previous !== key && previous.startsWith(`${principal.userId}/`)) {
    await removeObjects(BUCKETS.avatars, [previous]).catch(() => {});
  }
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    metadata: { surface: "avatar" },
  });
  return me;
});

/** DELETE /profile/avatar */
export const DELETE_avatar = route(async ({ principal }) => {
  const { previous, me } = await withUser(principal.userId, async (db) => {
    const prior = await db.one<{ avatar_path: string | null }>("select avatar_path from app.users where id = $1", [
      principal.userId,
    ]);
    await db.query("update app.users set avatar_path = null where id = $1", [principal.userId]);
    return { previous: prior.avatar_path, me: await readMe(db, principal.userId) };
  });
  if (previous && previous.startsWith(`${principal.userId}/`)) {
    await removeObjects(BUCKETS.avatars, [previous]).catch(() => {});
  }
  return me;
});

// ---------------------------------------------------------------------------
// Preferences. C9
// ---------------------------------------------------------------------------

function stringList(value: unknown, maxItems: number, maxLength: number, name: string): string[] {
  if (!Array.isArray(value)) throw problem.validation(`${name} must be a list.`, { field: name });
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v && v.length <= maxLength && /^[a-z0-9_.:-]+$/i.test(v))
    .slice(0, maxItems);
}

export const PATCH_preferences = route(async ({ principal, request }) => {
  const body = await readJson(request);

  const me = await withUser(principal.userId, async (db) => {
    const sets: string[] = ["updated_at = now()"];
    const values: unknown[] = [principal.userId];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    for (const key of [
      "auto_transcribe",
      "auto_summarise",
      "speaker_id",
      "deliver_email",
      "announce_on_join",
      "reminders_enabled",
    ] as const) {
      if (key in body) set(key, field.bool(body, key, true));
    }
    if ("language" in body) set("language", field.enum(body, "language", ["he", "en"] as const));
    if ("join_mode" in body) set("join_mode", field.enum(body, "join_mode", ["all", "none"] as const));
    if ("recipients" in body) {
      // null = inherit the workspace default (0030 made the column nullable).
      set(
        "recipients",
        body.recipients === null
          ? null
          : field.enum(body, "recipients", ["owner_only", "owner_and_organiser", "all_participants"] as const),
      );
    }
    if ("notification_prefs" in body) set("notification_prefs", JSON.stringify(body.notification_prefs));
    if ("nav_width" in body) set("nav_width", field.int(body, "nav_width", { min: 160, max: 480 }));
    if ("rail_width" in body) set("rail_width", field.int(body, "rail_width", { min: 160, max: 520 }));
    if ("reminder_minutes" in body) set("reminder_minutes", field.int(body, "reminder_minutes", { min: 1, max: 1440 }));
    if ("summary_length" in body) {
      set("summary_length", field.enum(body, "summary_length", ["brief", "standard", "detailed"] as const));
    }
    if ("default_summary_template" in body) {
      set(
        "default_summary_template",
        body.default_summary_template === null
          ? null
          : field.string(body, "default_summary_template", { max: 60 }),
      );
    }
    // C9: dismissals are merged, never replaced — two tabs dismissing two
    // prompts must both stick.
    if ("dismissed_prompts" in body) {
      values.push(stringList(body.dismissed_prompts, 50, 60, "dismissed_prompts"));
      sets.push(
        `dismissed_prompts = (select coalesce(array_agg(distinct x order by x), '{}')
                                from unnest(dismissed_prompts || $${values.length}::text[]) x)`,
      );
    }

    // WhatsApp needs explicit consent with evidence, not a checkbox the server
    // never sees. §13.4, FR-ONB-009, FR-INT-021
    if ("deliver_whatsapp" in body) {
      const wants = field.bool(body, "deliver_whatsapp", false);
      if (wants) {
        if ("whatsapp_consent" in body && body.whatsapp_consent !== true) {
          throw problem.validation("WhatsApp delivery needs your explicit consent.", {
            field: "whatsapp_consent",
            code: "consent_required",
          });
        }
        const typed = field.optionalString(body, "phone_e164", { max: 32 }) ?? "";
        // The number people type — "050-123-4567" — normalised the same way
        // the client does (lib/phone.ts). A masked placeholder or nothing at
        // all keeps the number already on file.
        let phone = typed && !typed.includes("•") ? toE164(typed) : null;
        let enc: Buffer | null = null;
        if (!phone) {
          if (typed && !typed.includes("•")) {
            throw problem.validation("That phone number is not valid.", { field: "phone_e164", code: "invalid_phone" });
          }
          const existing = await db.maybe<{ phone_e164_enc: Buffer | null }>(
            "select phone_e164_enc from app.user_preferences where user_id = $1",
            [principal.userId],
          );
          enc = existing?.phone_e164_enc ?? null;
          if (!enc) {
            throw problem.validation("A phone number is required for WhatsApp delivery.", {
              field: "phone_e164",
              code: "phone_required",
            });
          }
        } else {
          // Envelope-encrypted at rest and never logged. [FR-DLV-024]
          enc = encryptSecret(phone);
        }
        set("phone_e164_enc", enc);
        const surface =
          typeof body.consent_surface === "string" && /^[a-z_]{1,30}$/.test(body.consent_surface)
            ? body.consent_surface
            : "settings";
        await db.query(
          `insert into app.consents (user_id, channel, granted, phone_e164_enc, evidence, phone_hash)
           values ($1,'whatsapp',true,$2,$3,$4)`,
          [
            principal.userId,
            enc,
            JSON.stringify({
              surface,
              explicit_checkbox: body.whatsapp_consent === true,
              at: new Date().toISOString(),
              ip: clientIp(request),
              user_agent: request.headers.get("user-agent")?.slice(0, 300) ?? null,
            }),
            // So an inbound STOP can find this consent (FR-DLV-023).
            phone ? phoneLookupHash(phone) : null,
          ],
        );
        phone = null;
      } else {
        await db.query(
          `update app.consents set revoked_at = now()
            where user_id = $1 and channel = 'whatsapp' and revoked_at is null`,
          [principal.userId],
        );
      }
      set("deliver_whatsapp", wants);
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "consent.changed",
        metadata: { channel: "whatsapp", granted: wants },
      });
    }

    if (sets.length === 1) throw problem.validation("No writable fields in the request.");

    await db.query(`update app.user_preferences set ${sets.join(", ")} where user_id = $1`, values);
    return readMe(db, principal.userId);
  });
  return me;
});

// ---------------------------------------------------------------------------
// Password. §20
// ---------------------------------------------------------------------------
export const POST_changePassword = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const current = field.string(body, "current_password", { max: 200 });
  const next = field.string(body, "new_password", { max: 200 });
  if (next.length < 10) {
    throw problem.validation("New password must be at least 10 characters.", { field: "new_password" });
  }

  // Supabase's updateUser changes the password without proving the caller knows
  // the old one — a session alone is enough. That is too weak for this action:
  // it turns a borrowed laptop into a permanent account takeover. Re-
  // authenticating first restores the check the hand-rolled version had.
  const supabase = await supabaseServer();
  const { error: reauth } = await supabase.auth.signInWithPassword({
    email: principal.email,
    password: current,
  });
  if (reauth) {
    throw problem.validation("The current password is incorrect.", {
      field: "current_password",
      code: "invalid_credentials",
    });
  }

  // That sign-in is aal1. An account with a second factor raises it with a
  // code before Supabase will accept the change.
  if (principal.mfaEnabled) {
    const code = (field.optionalString(body, "code", { max: 12 }) ?? "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) {
      throw problem.validation("Enter the six-digit code from your authenticator.", { field: "code" });
    }
    const { data } = await supabase.auth.mfa.listFactors();
    const factor = (data?.totp ?? []).find((f) => f.status === "verified");
    const verified = factor ? await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code }) : null;
    if (!verified || verified.error) {
      throw problem.validation("That code is not valid.", { field: "code", code: "invalid_code" });
    }
  }

  const { error } = await supabase.auth.updateUser({ password: next });
  if (error) {
    throw problem.validation(
      error.code === "same_password" ? "The new password must differ from the old one." : "The password could not be changed.",
      { field: "new_password", code: error.code ?? "password_rejected" },
    );
  }

  // Every other session dies. The point of changing a password is usually that
  // someone else might have the old one.
  await endAllSessions();
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "auth.password_changed",
  });
  return { ok: true, sessions_revoked: true };
});

// ---------------------------------------------------------------------------
// Active sessions. §20, FR-AUTH-007 — Supabase's own session rows.
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function recentAuthOk(principal: Parameters<typeof requireRecentAuth>[0]): Promise<boolean> {
  try {
    await requireRecentAuth(principal);
    return true;
  } catch {
    return false;
  }
}

/** GET /account/sessions — every signed-in browser, newest activity first. */
export const GET_authSessions = route(async ({ principal }) => {
  if (!principal.authUserId) throw problem.unauthenticated();
  const ctx = await sessionContext();
  const rows = await withService((db) =>
    // Service pool: auth.sessions is Supabase's schema, not reachable through
    // the API role. Tenant predicate: the caller's own Supabase account id.
    // to_jsonb, because older projects lack some of the newer columns.
    db.query<{ s: Record<string, unknown> }>(
      "select to_jsonb(s) as s from auth.sessions s where s.user_id = $1::uuid",
      [principal.authUserId],
    ),
  );
  const data = rows.rows
    .map(({ s }) => {
      const lastActive = (s.refreshed_at as string | null) ?? (s.updated_at as string | null) ?? (s.created_at as string | null);
      return {
        id: String(s.id),
        created_at: (s.created_at as string | null) ?? null,
        last_active_at: lastActive ? new Date(lastActive.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(lastActive) ? lastActive : `${lastActive}Z`).toISOString() : null,
        user_agent: typeof s.user_agent === "string" ? s.user_agent.slice(0, 300) : null,
        ip: typeof s.ip === "string" ? s.ip.replace(/\/\d+$/, "") : null,
        aal: typeof s.aal === "string" ? s.aal : null,
        current: String(s.id) === ctx?.sessionId,
      };
    })
    .sort((a, b) => (b.last_active_at ?? "").localeCompare(a.last_active_at ?? ""));
  return { data, recent_auth: await recentAuthOk(principal) };
});

/** DELETE /account/sessions/:id — signs one browser out. Needs a recent sign-in. */
export const DELETE_authSession = route(async ({ principal, params, request }) => {
  if (!principal.authUserId) throw problem.unauthenticated();
  if (!UUID.test(params.id)) throw problem.notFound("session");
  await requireRecentAuth(principal);
  const ctx = await sessionContext();
  if (params.id === ctx?.sessionId) {
    throw problem.conflict("This is the session you are using; sign out instead.", { code: "current_session" });
  }
  let removed: { id: string } | null;
  try {
    removed = await withService((db) =>
      // Service pool: auth.sessions is Supabase's. Tenant predicate: the
      // session id AND the caller's own Supabase account id.
      db.maybe<{ id: string }>(
        "delete from auth.sessions where id = $1::uuid and user_id = $2::uuid returning id",
        [params.id, principal.authUserId],
      ),
    );
  } catch (err) {
    if ((err as { code?: string }).code === "42501") {
      throw problem.notConfigured("Revoking a single session (grant DELETE on auth.sessions; supabase/README.md)");
    }
    throw err;
  }
  if (!removed) throw problem.notFound("session");
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "auth.session_revoked",
    ip: clientIp(request),
    metadata: { scope: "one" },
  });
  return { ok: true };
});

/** POST /account/sessions/revoke-others — every browser but this one. */
export const POST_revokeOtherSessions = route(async ({ principal, request }) => {
  await requireRecentAuth(principal);
  await endOtherSessions();
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "auth.session_revoked",
    ip: clientIp(request),
    metadata: { scope: "others" },
  });
  return { ok: true };
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------
export const GET_notifications = route(async ({ principal, url }) => {
  const page = readPage(url, 30, 100);
  const cursor = decodeCursor(page.cursor);
  return withUser(principal.userId, async (db) => {
    const values: unknown[] = [principal.userId];
    let clause = "user_id = $1";
    if (cursor) {
      values.push(cursor);
      clause += ` and id < $${values.length}`;
    }
    values.push(page.limit + 1);
    const rows = await db.query<{ id: string }>(
      `select id, kind, title, body, session_id, read_at, created_at
         from app.notifications where ${clause} order by id desc limit $${values.length}`,
      values,
    );
    const unread = await db.one<{ count: number }>(
      "select count(*)::int as count from app.notifications where user_id = $1 and read_at is null",
      [principal.userId],
    );
    return { ...paginate(rows.rows, page.limit), unread: unread.count };
  });
});

export const POST_notificationsRead = route(async ({ principal, request }) => {
  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
  const ids = Array.isArray(body.ids) ? (body.ids as string[]) : null;
  return withUser(principal.userId, async (db) => {
    const res = ids
      ? await db.query(
          "update app.notifications set read_at = now() where user_id = $1 and id = any($2::char(26)[]) and read_at is null",
          [principal.userId, ids],
        )
      : await db.query(
          "update app.notifications set read_at = now() where user_id = $1 and read_at is null",
          [principal.userId],
        );
    return { marked: res.rowCount };
  });
});

// ---------------------------------------------------------------------------
// Team. §12 (spec), FR-TEA-002/003/007/008/009
// ---------------------------------------------------------------------------

/** GET /workspace/members — members, open and expired invitations, and seats. */
export const GET_members = route(async ({ principal }) => {
  const result = await withUser(principal.userId, async (db) => {
    const rows = await db.query<{
      id: string;
      role: string;
      invited_email: string | null;
      invited_at: string;
      accepted_at: string | null;
      expires_at: string | null;
      expired: boolean;
      user_id: string | null;
      email: string | null;
      display_name: string | null;
      avatar_path: string | null;
      is_owner: boolean;
    }>(
      `select m.id, m.role, m.invited_email, m.invited_at, m.accepted_at,
              case when m.accepted_at is null then m.invited_at + interval '${INVITE_TTL_DAYS} days' end as expires_at,
              (m.accepted_at is null and m.invited_at <= now() - interval '${INVITE_TTL_DAYS} days') as expired,
              u.id as user_id, u.email, u.display_name, u.avatar_path,
              (w.owner_user_id is not null and w.owner_user_id = m.user_id) as is_owner
         from app.memberships m
         join app.workspaces w on w.id = m.workspace_id
         left join app.users u on u.id = m.user_id
        where m.workspace_id = $1 and m.revoked_at is null
        order by m.accepted_at nulls last, m.invited_at`,
      [principal.workspaceId],
    );
    const workspace = await db.one<{
      name: string;
      seat_limit: number;
      plan_code: string;
      domain_autojoin: string | null;
      seats_used: number;
      verified: boolean;
    }>(
      `select w.name, w.seat_limit, w.plan_code, w.domain_autojoin, ${seatsUsedSql("w.id")} as seats_used,
              (select email_verified_at is not null from app.users where id = $2) as verified
         from app.workspaces w where w.id = $1`,
      [principal.workspaceId, principal.userId],
    );
    return { rows: rows.rows, workspace };
  });

  // Signed avatar URLs for a readable team; a very large one shows initials.
  const sign = result.rows.length <= 50;
  const data = await Promise.all(
    result.rows.map(async (r) => ({
      ...r,
      avatar_path: undefined,
      avatar_url:
        sign && r.avatar_path && !/^https?:/.test(r.avatar_path)
          ? await signRead(BUCKETS.avatars, r.avatar_path, 3600).catch(() => null)
          : null,
      is_me: r.user_id === principal.userId,
      status: r.accepted_at ? "active" : r.expired ? "expired" : "pending",
    })),
  );
  const myDomain = emailDomain(principal.email);
  return {
    data,
    workspace_id: principal.workspaceId,
    me_is_owner: data.some((r) => r.is_me && r.is_owner),
    workspace_name: result.workspace.name,
    seat_limit: result.workspace.seat_limit,
    seats_used: result.workspace.seats_used,
    plan_code: result.workspace.plan_code,
    domain_autojoin: result.workspace.domain_autojoin,
    me_role: principal.role,
    // The one domain this admin may enable auto-join for: their own, proven.
    claimable_domain:
      myDomain && !PUBLIC_EMAIL_DOMAINS.has(myDomain) && result.workspace.verified ? myDomain : null,
    invite_ttl_days: INVITE_TTL_DAYS,
  };
});

/**
 * POST /workspace/members {email, role} — invite by email. FR-TEA-003.
 *
 * Works whether or not the address has an account: a person without one gets a
 * pending row with invited_email and no user yet (0033), bound to their
 * account once the address is proven. A re-invite refreshes the seven-day
 * window; inviting a removed member reopens their row as a fresh invitation,
 * never as an instant reinstatement.
 */
export const POST_invite = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const email = field.string(body, "email", { max: 320 }).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw problem.validation("That is not an email address.", { field: "email" });
    }
    const role = field.enum(body, "role", ["admin", "member", "viewer"] as const, "member");

    // Whether the address already has an account. Not through RLS: users_self
    // and users_coworkers hide everyone outside the caller's workspaces, which
    // is exactly the case an invitation is for.
    const invitee = await withService((db) =>
      // Tenant predicate: a lookup by the invited address only, returning an id.
      db.maybe<{ id: string }>("select id from app.users where email = $1 and deleted_at is null", [email]),
    );

    const outcome = await withUser(principal.userId, async (db) => {
      const ws = await db.one<{ name: string; seat_limit: number; used: number; inviter: string }>(
        `select w.name, w.seat_limit, ${seatsUsedSql("w.id")} as used,
                (select display_name from app.users where id = $2) as inviter
           from app.workspaces w where w.id = $1`,
        [principal.workspaceId, principal.userId],
      );

      const existing = await db.maybe<{
        id: string;
        accepted_at: string | null;
        revoked_at: string | null;
        live: boolean;
      }>(
        `select id, accepted_at, revoked_at,
                (revoked_at is null and (accepted_at is not null
                   or invited_at > now() - interval '${INVITE_TTL_DAYS} days')) as live
           from app.memberships
          where workspace_id = $1
            and (($2::char(26) is not null and user_id = $2)
                 or (user_id is null and invited_email = $3 and accepted_at is null and revoked_at is null))
          order by revoked_at nulls first limit 1`,
        [principal.workspaceId, invitee?.id ?? null, email],
      );
      if (existing?.accepted_at && !existing.revoked_at) {
        throw problem.conflict("That person is already a member of this workspace.", { code: "already_member" });
      }

      // FR-TEA-008: one seat per member and per open invitation. Refreshing an
      // invitation that still holds its seat needs no new one.
      if (!existing?.live && ws.used >= ws.seat_limit) {
        throw problem.conflict(`This workspace has ${ws.seat_limit} seats and all are in use.`, {
          seats_used: ws.used,
          seat_limit: ws.seat_limit,
          code: "seat_limit_reached",
        });
      }

      const row = existing
        ? await db.one<{ id: string }>(
            `update app.memberships
                set role = $2, invited_by = $3, invited_email = $4, invited_at = now(),
                    revoked_at = null, accepted_at = null
              where id = $1
              returning id`,
            [existing.id, role, principal.userId, email],
          )
        : await db.one<{ id: string }>(
            `insert into app.memberships (workspace_id, user_id, role, invited_by, invited_email, invited_at)
             values ($1, $2, $3, $4, $5, now())
             returning id`,
            [principal.workspaceId, invitee?.id ?? null, role, principal.userId, email],
          );
      return { membershipId: row.id, workspaceName: ws.name, inviter: ws.inviter };
    });

    // An invitee who already has an account hears about it in the app as well
    // as by email, and accepts from the dashboard.
    if (invitee) {
      await notify(invitee.id, {
        kind: "shared",
        title: "workspace.invited",
        body: outcome.workspaceName,
        workspaceId: principal.workspaceId,
      });
    }
    await enqueueNow(QUEUES.deliverEmail, {
      kind: "workspace_invite",
      membership_id: outcome.membershipId,
      workspace_id: principal.workspaceId,
      workspace_name: outcome.workspaceName,
      inviter_name: outcome.inviter,
      email,
      // A re-invite is a new email, not a duplicate of the last job.
      sent_at: new Date().toISOString(),
    });
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "member.invited",
      targetType: "membership",
      targetId: outcome.membershipId,
      metadata: { email, role, has_account: !!invitee },
    });
    return { membership_id: outcome.membershipId, email, role, status: "pending", has_account: !!invitee };
  },
  { status: 201, idempotent: true },
);

export const PATCH_member = route(async ({ principal, params, request }) => {
  requireAdmin(principal);
  const body = await readJson(request);
  const role = field.enum(body, "role", ["admin", "member", "viewer"] as const);

  return withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ id: string; user_id: string | null }>(
      `update app.memberships set role = $3
        where id = $1 and workspace_id = $2 and revoked_at is null
        returning id, user_id`,
      [params.id, principal.workspaceId, role],
    );
    if (!row) throw problem.notFound("membership");

    // A workspace that has lost its last admin cannot be administered again.
    const admins = await db.one<{ count: number }>(
      `select count(*)::int as count from app.memberships
        where workspace_id = $1 and role = 'admin' and revoked_at is null and accepted_at is not null`,
      [principal.workspaceId],
    );
    if (admins.count === 0) {
      throw problem.conflict("A workspace must keep at least one admin.", { code: "last_admin" });
    }

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "member.role_changed",
      targetType: "membership",
      targetId: params.id,
      metadata: { role },
    });
    return { id: row.id, role };
  });
});

export const DELETE_member = route(async ({ principal, params, request }) => {
  requireAdmin(principal);
  // FR-TEA-007: removing someone requires an explicit decision about the
  // meetings they created — handed to the admin removing them, or deleted.
  // There is no default: either guess is the wrong call for someone. A pending
  // invitation created nothing, so it needs no decision.
  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);

  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ id: string; user_id: string | null; accepted: boolean }>(
      `update app.memberships set revoked_at = now()
        where id = $1 and workspace_id = $2 and revoked_at is null
          and user_id is distinct from (select owner_user_id from app.workspaces where id = $2)
        returning id, user_id, accepted_at is not null as accepted`,
      [params.id, principal.workspaceId],
    ),
  );
  if (!row) {
    throw problem.conflict("That membership cannot be revoked; the workspace owner is not removable.", {
      code: "owner_not_removable",
    });
  }
  const disposition = row.accepted
    ? field.enum(body, "sessions", ["transfer", "delete"] as const)
    : ("transfer" as const);

  // Access ends with the membership row — RLS reads memberships on every query,
  // so nothing further is needed for "immediately". Then their meetings, on the
  // service pool with the workspace as tenant predicate. §5.3
  let affected = 0;
  if (row.user_id && row.accepted) {
    const res = await withServiceTx((db) =>
      // Tenant predicate: workspace_id = the admin's workspace, owner = the removed member.
      disposition === "transfer"
        ? db.query<{ id: string }>(
            `update app.sessions set owner_user_id = $1
              where workspace_id = $2 and owner_user_id = $3 and deleted_at is null
              returning id`,
            [principal.userId, principal.workspaceId, row.user_id],
          )
        : db.query<{ id: string }>(
            `update app.sessions
                set deleted_at = now(), status = 'deleted', status_changed_at = now(),
                    purge_after = now() + make_interval(hours => 24)
              where workspace_id = $1 and owner_user_id = $2 and deleted_at is null
              returning id`,
            [principal.workspaceId, row.user_id],
          ),
    );
    affected = res.rows.length;
    if (disposition === "delete") {
      for (const s of res.rows) {
        await enqueueNow(
          QUEUES.purge,
          { session_id: s.id, workspace_id: principal.workspaceId },
          { delaySeconds: 24 * 3600 },
        );
      }
    }
  }

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "member.revoked",
    targetType: "membership",
    targetId: params.id,
    metadata: { sessions: disposition, affected, pending: !row.accepted },
  });
  return { ok: true, sessions: disposition, affected };
});

/**
 * PATCH /workspace — name, default recipients, and domain auto-join.
 *
 * FR-TEA-004: auto-join is admin opt-in, only for a verified company domain —
 * here, the domain of the admin's own proven address, never a consumer mail
 * domain — and only on a plan with the `workspace` feature (app.plans).
 *
 * Retention is not set here. `retention_days` was retired by 0042 in favour of
 * workspaces.media_retention_days (NFR-047), which PUT /privacy/retention
 * manages with its preview of what would expire. The old field is refused by
 * name rather than ignored, so a caller still sending it learns that nothing
 * changed and where the setting now lives.
 */
export const PATCH_workspace = route(async ({ principal, request }) => {
  requireAdmin(principal);
  const body = await readJson(request);
  if ("retention_days" in body) {
    throw problem.validation(
      "retention_days is no longer supported. Media retention is set with PUT /api/v1/privacy/retention {media_retention_days: 30, 90, 365 or null}.",
      { field: "retention_days", code: "field_retired", replacement: "PUT /api/v1/privacy/retention" },
    );
  }
  try {
    return await withUser(principal.userId, async (db) => {
      const sets: string[] = [];
      const values: unknown[] = [principal.workspaceId];
      const set = (column: string, value: unknown) => {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      };
      const name = field.optionalString(body, "name", { max: 200 });
      if (name !== undefined) {
        if (!name) throw problem.validation("The workspace needs a name.", { field: "name" });
        set("name", name);
      }
      if ("default_recipients" in body) {
        set(
          "default_recipients",
          field.enum(body, "default_recipients", ["owner_only", "owner_and_organiser", "all_participants"] as const),
        );
      }
      if ("domain_autojoin" in body) {
        const raw = body.domain_autojoin;
        if (raw === null || raw === "") {
          set("domain_autojoin", null);
        } else {
          const domain = typeof raw === "string" ? raw.trim().toLowerCase().replace(/^@/, "") : "";
          if (!emailDomain(`x@${domain}`)) {
            throw problem.validation("That is not a domain.", { field: "domain_autojoin", code: "invalid_domain" });
          }
          if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
            throw problem.validation("A public mail domain cannot be used for auto-join.", {
              field: "domain_autojoin",
              code: "public_domain",
            });
          }
          const me = await db.one<{ verified: boolean }>(
            "select email_verified_at is not null as verified from app.users where id = $1",
            [principal.userId],
          );
          if (!me.verified || emailDomain(principal.email) !== domain) {
            throw problem.validation("Auto-join can be enabled only for the domain of your own verified address.", {
              field: "domain_autojoin",
              code: "domain_not_verified",
            });
          }
          await requireFeature(db, principal.planCode, "workspace");
          set("domain_autojoin", domain);
        }
      }
      if (!sets.length) throw problem.validation("No writable fields in the request.");

      const row = await db.maybe(
        `update app.workspaces set ${sets.join(", ")} where id = $1
          returning id, name, plan_code, seat_limit, default_recipients, domain_autojoin, media_retention_days`,
        values,
      );
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "settings.changed",
        metadata: { surface: "workspace", fields: Object.keys(body).slice(0, 10) },
      });
      return row;
    });
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw problem.conflict("Another workspace already uses that domain for auto-join.", {
        field: "domain_autojoin",
        code: "domain_taken",
      });
    }
    throw err;
  }
});

export const GET_audit = route(async ({ principal }) => {
  requireAdmin(principal);
  return { data: await readAuditTrail(principal.workspaceId, 200) };
});

// ---------------------------------------------------------------------------
// Data export. FR-SET-005, §21.3 — asynchronous, one archive, 24 hours.
// ---------------------------------------------------------------------------

/** POST /account/export — requests an archive (or returns the one being built). */
export const POST_exportRequest = route(
  async ({ principal }) => {
    if (!storageReady()) throw problem.notConfigured("Object storage (SUPABASE_SERVICE_ROLE_KEY)");
    const row = await withUser(principal.userId, async (db) => {
      const active = await db.maybe<{ id: string; status: string; requested_at: string }>(
        `select id, status, requested_at from app.account_exports
          where user_id = $1 and status in ('queued', 'running')
          order by requested_at desc limit 1`,
        [principal.userId],
      );
      if (active) return { ...active, fresh: false };
      const created = await db.one<{ id: string; status: string; requested_at: string }>(
        `insert into app.account_exports (user_id, workspace_id) values ($1, $2)
         returning id, status, requested_at`,
        [principal.userId, principal.workspaceId],
      );
      return { ...created, fresh: true };
    });
    if (row.fresh) {
      await enqueueNow(
        QUEUES.accountExport,
        { export_id: row.id, user_id: principal.userId, workspace_id: principal.workspaceId },
        { key: `account_export|${row.id}` },
      );
    }
    return { id: row.id, status: row.status, requested_at: row.requested_at };
  },
  { status: 202 },
);

/**
 * GET /account/export — the latest archive and, while it is downloadable, a
 * signed URL that lasts no longer than the archive does (at most 24 hours).
 */
export const GET_export = route(async ({ principal }) => {
  const row = await withUser(principal.userId, (db) =>
    db.maybe<{
      id: string;
      status: string;
      bytes: number | null;
      counts: Record<string, number> | null;
      error_code: string | null;
      requested_at: string;
      completed_at: string | null;
      expires_at: string | null;
      storage_key: string | null;
    }>(
      `select id, status, bytes, manifest->'counts' as counts, error_code, requested_at,
              completed_at, expires_at, storage_key
         from app.account_exports where user_id = $1
        order by requested_at desc limit 1`,
      [principal.userId],
    ),
  );
  if (!row) return { export: null };

  let downloadUrl: string | null = null;
  const expires = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  if (row.status === "ready" && row.storage_key && expires > Date.now()) {
    const seconds = Math.max(60, Math.min(24 * 3600, Math.floor((expires - Date.now()) / 1000)));
    downloadUrl = await signRead(BUCKETS.exports, row.storage_key, seconds);
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "media.signed_url_issued",
      targetType: "account_export",
      targetId: row.id,
    });
  }
  const { storage_key: _key, ...rest } = row;
  void _key;
  return {
    export: {
      ...rest,
      status: row.status === "ready" && expires <= Date.now() ? "expired" : row.status,
      download_url: downloadUrl,
    },
  };
});

// ---------------------------------------------------------------------------
// Account deletion. FR-AUTH-008, NFR-042, §21.2
//
//   t+0     the account is disabled: sign-in refused (app and, with the admin
//           key, Supabase), every session revoked, integrations disconnected,
//           consents revoked, memberships ended, meetings soft-deleted or —
//           in shared workspaces, by the person's own choice — handed over
//   t+30d   maintenance.account_lifecycle destroys every personal row and
//           object and the Supabase account (workers/account.ts)
//   t+120d  encrypted backups have aged out (the provider's retention)
// ---------------------------------------------------------------------------

interface DeletionPlan {
  personal: string[];
  sharedSessions: { workspace_id: string; name: string; sessions: number }[];
  ownedTeams: { id: string; name: string; members: number; successor: string | null; successor_name: string | null }[];
}

async function deletionPlan(userId: string): Promise<DeletionPlan> {
  return withUser(userId, async (db) => {
    const owned = await db.query<{ id: string; name: string; members: number; successor: string | null; successor_name: string | null }>(
      `select w.id, w.name,
              (select count(*)::int from app.memberships m
                where m.workspace_id = w.id and m.revoked_at is null and m.accepted_at is not null
                  and m.user_id is distinct from $1) as members,
              s.user_id as successor, su.display_name as successor_name
         from app.workspaces w
         left join lateral (
           select m.user_id from app.memberships m
            where m.workspace_id = w.id and m.role = 'admin' and m.accepted_at is not null
              and m.revoked_at is null and m.user_id is not null and m.user_id <> $1
            order by m.accepted_at limit 1) s on true
         left join app.users su on su.id = s.user_id
        where w.owner_user_id = $1 and w.deleted_at is null`,
      [userId],
    );
    const shared = await db.query<{ workspace_id: string; name: string; sessions: number }>(
      `select w.id as workspace_id, w.name, count(s.id)::int as sessions
         from app.memberships m
         join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
         join app.sessions s on s.workspace_id = w.id and s.owner_user_id = $1 and s.deleted_at is null
        where m.user_id = $1 and m.accepted_at is not null and m.revoked_at is null
          and (w.owner_user_id is distinct from $1
               or exists (select 1 from app.memberships o
                           where o.workspace_id = w.id and o.revoked_at is null
                             and o.accepted_at is not null and o.user_id is distinct from $1))
        group by w.id, w.name`,
      [userId],
    );
    return {
      personal: owned.rows.filter((w) => w.members === 0).map((w) => w.id),
      sharedSessions: shared.rows,
      ownedTeams: owned.rows.filter((w) => w.members > 0),
    };
  });
}

/** GET /account/deletion — what deleting would do, and what it needs first. */
export const GET_deletion = route(async ({ principal }) => {
  const user = await liveAuthUser();
  const providers = [...new Set((user?.identities ?? []).map((i) => i.provider))];
  const plan = await deletionPlan(principal.userId);
  return {
    email: principal.email,
    has_password: providers.includes("email"),
    providers,
    recent_auth: await recentAuthOk(principal),
    grace_days: ACCOUNT_GRACE_DAYS,
    shared_workspaces: plan.sharedSessions,
    owned_team_workspaces: plan.ownedTeams.map((w) => ({
      id: w.id,
      name: w.name,
      members: w.members,
      successor_name: w.successor_name,
      transferable: !!w.successor,
    })),
  };
});

/**
 * DELETE /account {confirm_email, password?, shared_sessions?}
 *
 * Typed confirmation is the account's own address. A password account proves
 * its password; an account without one (Google) needs a sign-in from the last
 * ten minutes — a stolen session should not be able to take this action.
 */
export const DELETE_account = route(async ({ principal, request }) => {
  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
  const confirm = typeof body.confirm_email === "string" ? body.confirm_email.trim().toLowerCase() : "";
  if (confirm !== principal.email.toLowerCase()) {
    throw problem.validation("Type the account's email address to confirm.", {
      field: "confirm_email",
      code: "confirmation_mismatch",
    });
  }

  const authUser = await liveAuthUser();
  const hasPassword = !!authUser?.identities?.some((i) => i.provider === "email");
  if (hasPassword) {
    const password = field.optionalString(body, "password", { max: 200 });
    if (!password) {
      throw problem.validation("Password confirmation is required to delete an account.", { field: "password" });
    }
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.signInWithPassword({ email: principal.email, password });
    if (error) {
      throw problem.validation("The password is incorrect.", { field: "password", code: "invalid_credentials" });
    }
  } else {
    await requireRecentAuth(principal);
  }

  const plan = await deletionPlan(principal.userId);
  const stuck = plan.ownedTeams.filter((w) => !w.successor);
  if (stuck.length) {
    throw problem.conflict("Make another member an admin of each team workspace you own first.", {
      code: "ownership_transfer_required",
      workspaces: stuck.map((w) => w.name),
    });
  }
  const sharedCount = plan.sharedSessions.reduce((n, w) => n + w.sessions, 0);
  const disposition =
    sharedCount > 0 ? field.enum(body, "shared_sessions", ["transfer", "delete"] as const) : ("delete" as const);

  const purgeAfter = new Date(Date.now() + ACCOUNT_GRACE_DAYS * 24 * 3600 * 1000);
  const deletedShared = await withServiceTx(async (db) => {
    // Tenant predicate: every statement is keyed by the caller's own user id,
    // or by workspaces the caller owns (plan.ownedTeams / plan.personal).

    // Team workspaces this account owns pass to their longest-standing admin.
    for (const w of plan.ownedTeams) {
      await db.query("update app.workspaces set owner_user_id = $2 where id = $1 and owner_user_id = $3", [
        w.id,
        w.successor,
        principal.userId,
      ]);
    }

    // Meetings in shared workspaces: the person's own choice (FR-TEA-007).
    let removed: { id: string; workspace_id: string }[] = [];
    if (disposition === "transfer") {
      await db.query(
        `update app.sessions s
            set owner_user_id = coalesce(
                  case when w.owner_user_id <> $1 then w.owner_user_id end,
                  (select m.user_id from app.memberships m
                    where m.workspace_id = s.workspace_id and m.role = 'admin'
                      and m.accepted_at is not null and m.revoked_at is null
                      and m.user_id is not null and m.user_id <> $1
                    order by m.accepted_at limit 1),
                  s.owner_user_id)
           from app.workspaces w
          where w.id = s.workspace_id and s.owner_user_id = $1 and s.deleted_at is null
            and s.workspace_id <> all($2::char(26)[])`,
        [principal.userId, plan.personal],
      );
    }
    const shared = await db.query<{ id: string; workspace_id: string }>(
      `update app.sessions
          set deleted_at = now(), status = 'deleted', status_changed_at = now(),
              purge_after = now() + make_interval(hours => 24)
        where owner_user_id = $1 and deleted_at is null
          and workspace_id <> all($2::char(26)[])
        returning id, workspace_id`,
      [principal.userId, plan.personal],
    );
    removed = shared.rows;

    // The personal workspace: hidden now, destroyed at the purge.
    if (plan.personal.length) {
      await db.query(
        `update app.sessions
            set deleted_at = now(), status = 'deleted', status_changed_at = now(),
                purge_after = $2
          where workspace_id = any($1::char(26)[]) and deleted_at is null`,
        [plan.personal, purgeAfter],
      );
      await db.query(
        "update app.workspaces set deleted_at = now(), domain_autojoin = null where id = any($1::char(26)[])",
        [plan.personal],
      );
    }

    // Nothing keeps acting on the person's behalf during the grace window.
    await db.query("update app.memberships set revoked_at = now() where user_id = $1 and revoked_at is null", [
      principal.userId,
    ]);
    await db.query(
      `update app.integrations
          set status = 'revoked', access_token_enc = null, refresh_token_enc = null
        where user_id = $1`,
      [principal.userId],
    );
    await db.query("update app.calendar_events set join_intent = false where user_id = $1", [principal.userId]);
    await db.query(
      "update app.consents set revoked_at = now() where user_id = $1 and revoked_at is null",
      [principal.userId],
    );
    await db.query("update app.users set deleted_at = now(), purge_after = $2 where id = $1", [
      principal.userId,
      purgeAfter,
    ]);

    // The purge, 30 days out; the hourly sweep is the backstop if this is lost.
    await enqueue(
      db,
      QUEUES.accountLifecycle,
      { user_id: principal.userId },
      { key: `account_purge|${principal.userId}`, delaySeconds: ACCOUNT_GRACE_DAYS * 24 * 3600 + 60 },
    );
    for (const s of removed) {
      await enqueue(db, QUEUES.purge, { session_id: s.id, workspace_id: s.workspace_id }, { delaySeconds: 24 * 3600 });
    }
    return removed.length;
  });

  if (principal.authUserId) await banSupabaseUser(principal.authUserId, ACCOUNT_GRACE_DAYS * 24);
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "account.deleted",
    ip: clientIp(request),
    metadata: {
      purge_after: purgeAfter.toISOString(),
      shared_sessions: disposition,
      shared_sessions_deleted: deletedShared,
      transferred_workspaces: plan.ownedTeams.length,
    },
  });
  await endAllSessions();
  return { ok: true, purge_after: purgeAfter.toISOString(), grace_days: ACCOUNT_GRACE_DAYS };
});
