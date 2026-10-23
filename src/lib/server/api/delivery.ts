import "server-only";
import { WHATSAPP_SUMMARY_STYLES, whatsappSummaryStyle } from "@/lib/whatsapp-summary-style";
import { NextResponse } from "next/server";
import { withService, withServiceTx, withUser } from "../db";
import { route, publicRoute, readJson, field, clientIp } from "../http";
import { problem } from "../problem";
import { requireAdmin, type Principal } from "../auth";
import { audit } from "../audit";
import { env } from "../env";
import { decryptSecret, encryptSecret } from "../crypto";
import { phoneLookupHash } from "../phone";
import { readPlan } from "../quota";
import { maskPhone, toE164 } from "@/lib/phone";
import { emailConfigured, verifySvixSignature, whatsappConfigured } from "../adapters/delivery";
import {
  RECIPIENT_MODES,
  effectiveMode,
  notify,
  reconcileHeldDeliveries,
  resolveRecipients,
  scheduleDelivery,
  suppressAddress,
  verifyUnsubscribeToken,
  type RecipientMode,
} from "../notify";
import { slidingWindow } from "../realtime/limits";

/**
 * Summary delivery: recipients, the one-time confirmation, suppression,
 * WhatsApp opt-in, unsubscribe, the email provider's webhook and the public
 * phone-number deletion endpoint. §13, FR-DLV-001–024, FR-INT-021/022.
 */

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The wording the opt-in checkbox shows, by version. FR-INT-021
 *
 * Each consent stores the version it was given under (evidence.consent_text)
 * and, from v2, the wording itself (evidence.consent_wording). Re-wording the
 * checkbox — cap.whatsapp.consent, onboarding.delivery.consent — is a new
 * version here, never an edit of an old one: earlier versions stay so their
 * records still read as what the person was shown. Hebrew is the source text;
 * the English interface shows its mirror.
 */
export const WHATSAPP_CONSENT_TEXTS = {
  // As rendered ({brand} = brand.name). The settings and dialog checkbox until
  // v2; onboarding consents of that period recorded no version.
  "whatsapp_optin.he.v1":
    "אני מסכים/ה לקבל ב־WhatsApp סיכומים אוטומטיים של הפגישות שלי מ־Wiss AI, מהמספר 055-989-9532. אלה הודעות על הפגישות שלי בלבד, בלי פרסום. אפשר להפסיק בכל רגע בשליחת STOP או הפסק, או כאן בהגדרות.",
  // The reference dialog's sentence (screen 18), on every surface, as rendered.
  "whatsapp_optin.he.v2":
    "אני מסכים/ה לקבל סיכומי פגישות אוטומטיים ב-WhatsApp מ-Wiss AI (מהמספר 055-989-9532). ניתן לבטל בכל עת בשליחת STOP בוואטסאפ, או דרך מסך זה.",
} as const;

export type WhatsAppConsentVersion = keyof typeof WHATSAPP_CONSENT_TEXTS;

/** The version new opt-ins are recorded under. Older ones are kept above for reading only. */
export const WHATSAPP_CONSENT_VERSION: WhatsAppConsentVersion = "whatsapp_optin.he.v2";

/** The wording a stored consent was given under, when its version is known. */
export function whatsappConsentWording(version: unknown): string | null {
  return typeof version === "string" && Object.prototype.hasOwnProperty.call(WHATSAPP_CONSENT_TEXTS, version)
    ? WHATSAPP_CONSENT_TEXTS[version as WhatsAppConsentVersion]
    : null;
}

async function sessionAccess(userId: string, sessionId: string) {
  const row = await withUser(userId, (db) =>
    db.maybe<{ workspace_id: string; status: string; title: string; can_write: boolean }>(
      `select workspace_id, status::text as status, title,
              id in (select app.writable_session_ids()) as can_write
         from app.sessions where id = $1`,
      [sessionId],
    ),
  );
  if (!row) throw problem.notFound("session");
  return row;
}

type RecipientStatus =
  | "will_send"
  | "needs_confirmation"
  | "blocked"
  | "owner_email_off"
  | "plan_required"
  | "paused"
  | "not_configured";

/**
 * What the recipients panel shows (C20): the mode and where it came from, every
 * address and what will happen to it, the confirmation state, and — for those
 * who can write the session — its delivery history.
 */
async function buildRecipients(sessionId: string, access: Awaited<ReturnType<typeof sessionAccess>>) {
  // Tenant predicate: the session id, authorised through RLS by sessionAccess(); every read is scoped to it or its workspace.
  return withService(async (db) => {
    const resolution = await resolveRecipients(db, sessionId);
    const base = {
      session: { id: sessionId, title: access.title, status: access.status },
      can_write: access.can_write,
      mode: resolution.mode,
      source: resolution.source,
    };
    // A reader who cannot change anything sees the mode, not the addresses.
    if (!access.can_write) return base;

    const flags = await db.one<{ deliver_email: boolean; features: Record<string, boolean> | null; paused: boolean }>(
      `select coalesce(p.deliver_email, true) as deliver_email, pl.features,
              w.deliveries_paused_at is not null as paused
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         left join app.user_preferences p on p.user_id = s.owner_user_id
         left join app.plans pl on pl.code = w.plan_code
        where s.id = $1`,
      [sessionId],
    );
    const confirmation = await db.maybe<{ confirmed_at: string; confirmed_by_name: string | null }>(
      `select c.confirmed_at, u.display_name as confirmed_by_name
         from app.delivery_confirmations c
         left join app.users u on u.id = c.confirmed_by
        where c.workspace_id = $1`,
      [resolution.workspaceId],
    );
    const deliveries = await db.query<{
      id: string;
      channel: string;
      recipient: string;
      status: string;
      error_code: string | null;
      summary_version: number | null;
      created_at: string;
      settled_at: string | null;
    }>(
      `select id, channel::text as channel, recipient, status::text as status, error_code,
              summary_version, created_at, settled_at
         from app.deliveries where session_id = $1 and workspace_id = $2
        order by created_at desc limit 100`,
      [sessionId, resolution.workspaceId],
    );

    const planDelivery = !!flags.features?.delivery;
    const canEmail = emailConfigured();
    const needsConfirmation = resolution.mode === "all_participants" && !confirmation;
    const recipients = resolution.recipients.map((r) => {
      let status: RecipientStatus = "will_send";
      if (r.blocked) status = "blocked";
      else if (r.role === "owner" && !flags.deliver_email) status = "owner_email_off";
      else if (!planDelivery) status = "plan_required";
      else if (flags.paused) status = "paused";
      else if (!canEmail) status = "not_configured";
      else if (r.role !== "owner" && needsConfirmation) status = "needs_confirmation";
      return { email: r.email, role: r.role, status, reason: r.blocked };
    });

    return {
      ...base,
      override: resolution.override,
      user_default: resolution.userDefault,
      workspace_default: resolution.workspaceDefault,
      recipients,
      confirmation: {
        required: needsConfirmation,
        confirmed_at: confirmation?.confirmed_at ?? null,
        confirmed_by_name: confirmation?.confirmed_by_name ?? null,
        // Exactly what the confirm button sends back.
        pending: recipients.filter((r) => r.status === "needs_confirmation").map((r) => r.email),
      },
      deliveries: deliveries.rows.map((d) => ({
        ...d,
        // Rows from before 0030 may still hold a plaintext number. [FR-DLV-024]
        recipient: d.channel === "whatsapp" && E164.test(d.recipient) ? maskPhone(d.recipient) : d.recipient,
      })),
      plan: { delivery: planDelivery },
      paused: flags.paused,
      capabilities: { email: canEmail, whatsapp: whatsappConfigured() },
    };
  });
}

/** GET /sessions/:id/recipients — C20, FR-DLV-002/003 */
export const GET_recipients = route(async ({ principal, params }) => {
  const access = await sessionAccess(principal.userId, params.id);
  return buildRecipients(params.id, access);
});

/**
 * PUT /sessions/:id/recipients {mode | null} — the per-session override
 * (FR-DLV-002); null returns the meeting to the owner's or workspace default.
 * Deliveries held for confirmation are brought into line with the new list.
 */
export const PUT_recipients = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  if (!("mode" in body)) throw problem.validation("mode is required (null to use the default).", { field: "mode" });
  const mode: RecipientMode | null = body.mode === null ? null : field.enum(body, "mode", RECIPIENT_MODES);

  const access = await sessionAccess(principal.userId, params.id);
  if (!access.can_write) throw problem.forbidden("Only the meeting's owner or an admin can change its recipients.");

  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ id: string }>("update app.sessions set recipient_override = $2 where id = $1 returning id", [
      params.id,
      mode,
    ]),
  );
  if (!row) throw problem.forbidden("Only the meeting's owner or an admin can change its recipients.");

  const reconciled = await reconcileHeldDeliveries(params.id);
  await audit({
    actorUserId: principal.userId,
    workspaceId: access.workspace_id,
    action: "settings.changed",
    targetType: "session",
    targetId: params.id,
    metadata: { surface: "session_recipients", mode },
  });
  return { ...(await buildRecipients(params.id, access)), reconciled };
});

/**
 * POST /sessions/:id/recipients/confirm {addresses} — FR-DLV-003.
 *
 * `addresses` is the list the user was shown. If it no longer matches what
 * would be sent (a participant was added meanwhile), the confirmation is
 * refused with the current list: a confirmation is only evidence of consent
 * to the addresses it names.
 */
export const POST_confirmRecipients = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  if (!Array.isArray(body.addresses) || body.addresses.some((a) => typeof a !== "string")) {
    throw problem.validation("addresses must be the list of addresses that was shown.", { field: "addresses" });
  }
  const shown = [...new Set((body.addresses as string[]).map((a) => a.trim().toLowerCase()))].sort();

  const access = await sessionAccess(principal.userId, params.id);
  if (!access.can_write) throw problem.forbidden("Only the meeting's owner or an admin can confirm its recipients.");

  // Tenant predicate: the session id, authorised through RLS by sessionAccess().
  const resolution = await withService((db) => resolveRecipients(db, params.id));
  const expected = [
    ...new Set(resolution.recipients.filter((r) => !r.blocked && r.role !== "owner").map((r) => r.email)),
  ].sort();
  if (resolution.mode === "all_participants" && JSON.stringify(expected) !== JSON.stringify(shown)) {
    throw problem.conflict("The recipient list changed since it was shown.", {
      code: "recipients_changed",
      addresses: expected,
    });
  }

  // RLS: a member of the workspace, confirming as themselves, for a session they can write.
  await withUser(principal.userId, (db) =>
    db.query(
      `insert into app.delivery_confirmations (workspace_id, confirmed_by, session_id, addresses)
       values ($1, $2, $3, $4)
       on conflict (workspace_id) do nothing`,
      [access.workspace_id, principal.userId, params.id, JSON.stringify(expected)],
    ),
  );
  const reconciled = await reconcileHeldDeliveries(params.id);
  await audit({
    actorUserId: principal.userId,
    workspaceId: access.workspace_id,
    action: "delivery.confirmed",
    targetType: "session",
    targetId: params.id,
    metadata: { addresses: expected.length, released: reconciled.released },
  });
  return { ...(await buildRecipients(params.id, access)), reconciled };
});

/**
 * POST /sessions/:id/deliveries — sends the meeting's primary summary to
 * everyone on the current list who has not already received that version.
 * Idempotent by §13.2's key, so pressing it twice sends nothing twice.
 */
export const POST_sendNow = route(async ({ principal, params }) => {
  const access = await sessionAccess(principal.userId, params.id);
  if (!access.can_write) throw problem.forbidden("Only the meeting's owner or an admin can send its summary.");
  if (access.status !== "ready") {
    throw problem.conflict("The summary is not ready yet.", { code: "not_ready", status: access.status });
  }
  const found = await withUser(principal.userId, async (db) => {
    const summary = await db.maybe<{ version: number }>(
      "select version from app.summaries where id = app.primary_summary_id($1)",
      [params.id],
    );
    const plan = await db.maybe<{ features: Record<string, boolean> | null }>(
      `select pl.features from app.workspaces w join app.plans pl on pl.code = w.plan_code where w.id = $1`,
      [access.workspace_id],
    );
    return { summary, features: plan?.features ?? (await readPlan(db, principal.planCode)).features };
  });
  if (!found.summary) throw problem.conflict("This meeting has no summary to send.", { code: "no_summary" });
  if (!found.features?.delivery) throw problem.planRequired("delivery");

  const result = await scheduleDelivery(params.id, found.summary.version);
  return { ...result, ...(await buildRecipients(params.id, access)) };
}, { status: 202 });

// ---------------------------------------------------------------------------
// The user's delivery settings. FR-DLV-001, FR-DLV-021
// ---------------------------------------------------------------------------
async function buildSettings(principal: Principal) {
  return withUser(principal.userId, async (db) => {
    const prefs = await db.maybe<{
      recipients: string | null;
      deliver_email: boolean;
      deliver_whatsapp: boolean;
      phone_e164_enc: Buffer | null;
      whatsapp_summary_style: string;
    }>(
      "select recipients, deliver_email, deliver_whatsapp, phone_e164_enc, whatsapp_summary_style from app.user_preferences where user_id = $1",
      [principal.userId],
    );
    const ws = await db.maybe<{ default_recipients: string; plan_code: string; features: Record<string, boolean> | null }>(
      `select w.default_recipients, w.plan_code, pl.features
         from app.workspaces w left join app.plans pl on pl.code = w.plan_code
        where w.id = $1`,
      [principal.workspaceId],
    );
    const consent = await db.maybe<{ consented_at: string }>(
      `select consented_at from app.consents
        where user_id = $1 and channel = 'whatsapp' and granted and revoked_at is null
        order by consented_at desc limit 1`,
      [principal.userId],
    );
    const confirmation = await db.maybe<{ confirmed_at: string }>(
      "select confirmed_at from app.delivery_confirmations where workspace_id = $1",
      [principal.workspaceId],
    );
    const phone = decryptSecret(prefs?.phone_e164_enc ?? null);
    const { mode, source } = effectiveMode(null, prefs?.recipients ?? null, ws?.default_recipients);
    return {
      recipients: {
        user_default: prefs?.recipients ?? null,
        workspace_default: ws?.default_recipients ?? "owner_only",
        effective: mode,
        source,
        can_edit_workspace: principal.role === "admin",
      },
      channels: {
        email: prefs?.deliver_email ?? true,
        whatsapp: !!prefs?.deliver_whatsapp && !!consent,
        // Masked on the server. The number itself never returns to a browser.
        phone_masked: phone ? maskPhone(phone) : null,
        consented_at: consent?.consented_at ?? null,
      },
      plan: { code: ws?.plan_code ?? principal.planCode, delivery: !!ws?.features?.delivery },
      summary_style: whatsappSummaryStyle(prefs?.whatsapp_summary_style),
      capabilities: { email: emailConfigured(), whatsapp: whatsappConfigured(), summary_styles: env.whatsappProvider === "meta" && !!env.whatsappTemplateStylePrefix },
      confirmation: { confirmed_at: confirmation?.confirmed_at ?? null },
    };
  });
}

/** GET /delivery/settings */
export const GET_settings = route(async ({ principal }) => buildSettings(principal));

/**
 * PUT /delivery/settings {recipients: mode | null} — the user's own default;
 * null means "use the workspace's". The workspace default is PATCH /workspace
 * (admins). FR-DLV-001
 */
export const PUT_settings = route(async ({ principal, request }) => {
  const body = await readJson(request);
  if ("summary_style" in body) {
    const style = field.enum(body, "summary_style", WHATSAPP_SUMMARY_STYLES);
    await withUser(principal.userId, db => db.query(
      `insert into app.user_preferences (user_id, whatsapp_summary_style) values ($1,$2)
       on conflict (user_id) do update set whatsapp_summary_style=excluded.whatsapp_summary_style, updated_at=now()`,
      [principal.userId, style],
    ));
    await audit({actorUserId:principal.userId,workspaceId:principal.workspaceId,action:"settings.changed",metadata:{surface:"whatsapp_summary_style",style}});
    return buildSettings(principal);
  }
  if (!("recipients" in body)) throw problem.validation("recipients is required.", { field: "recipients" });
  const recipients: RecipientMode | null =
    body.recipients === null ? null : field.enum(body, "recipients", RECIPIENT_MODES);
  await withUser(principal.userId, (db) =>
    db.query(
      `insert into app.user_preferences (user_id, recipients) values ($1, $2)
       on conflict (user_id) do update set recipients = excluded.recipients, updated_at = now()`,
      [principal.userId, recipients],
    ),
  );
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    metadata: { surface: "delivery_recipients", recipients },
  });
  return buildSettings(principal);
});

/**
 * POST /delivery/whatsapp {phone, consent: true, surface} — FR-DLV-021,
 * FR-INT-021. The number is normalised with lib/phone.ts (the same function
 * the form uses), so "050-123-4567" and "+972 50 123 4567" are one number;
 * `consent` must be literally true — the checkbox event. The consent row is
 * the per-number proof: timestamp, the encrypted number, and evidence of how
 * it was given.
 */
export const POST_whatsapp = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const raw = field.string(body, "phone", { max: 40 });
  if (body.consent !== true) {
    throw problem.validation("Explicit consent is required for WhatsApp delivery.", { field: "consent", code: "consent_required" });
  }
  const e164 = toE164(raw);
  if (!e164) throw problem.validation("That is not a phone number we can read.", { field: "phone", code: "phone_invalid" });
  if (!whatsappConfigured()) throw problem.notConfigured("WhatsApp");
  const plan = await withUser(principal.userId, (db) => readPlan(db, principal.planCode));
  if (!plan.features?.delivery) throw problem.planRequired("delivery");
  const surface = field.optionalString(body, "surface", { max: 40 }) ?? "settings";

  const consentedAt = await withUser(principal.userId, async (db) => {
    // One live consent per user: a new number replaces the old one's.
    await db.query(
      `update app.consents set revoked_at = now()
        where user_id = $1 and channel = 'whatsapp' and revoked_at is null`,
      [principal.userId],
    );
    const row = await db.one<{ consented_at: string }>(
      `insert into app.consents (user_id, channel, granted, phone_e164_enc, evidence, phone_hash)
       values ($1, 'whatsapp', true, $2, $3, $4) returning consented_at`,
      [
        principal.userId,
        encryptSecret(e164),
        JSON.stringify({
          checkbox: true,
          consent_text: WHATSAPP_CONSENT_VERSION,
          consent_wording: WHATSAPP_CONSENT_TEXTS[WHATSAPP_CONSENT_VERSION],
          surface,
          entered_format: raw.trim().startsWith("+") || raw.trim().startsWith("00") ? "international" : "local",
          ip: clientIp(request),
          user_agent: request.headers.get("user-agent")?.slice(0, 300) ?? null,
          at: new Date().toISOString(),
        }),
        // So an inbound STOP or a deletion request can find it. FR-DLV-022, FR-INT-022
        phoneLookupHash(e164),
      ],
    );
    await db.query(
      `insert into app.user_preferences (user_id, deliver_whatsapp, phone_e164_enc) values ($1, true, $2)
       on conflict (user_id) do update
         set deliver_whatsapp = true, phone_e164_enc = excluded.phone_e164_enc, updated_at = now()`,
      [principal.userId, encryptSecret(e164)],
    );
    return row.consented_at;
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "consent.changed",
    metadata: { channel: "whatsapp", granted: true, surface },
  });
  return { whatsapp: true, phone_masked: maskPhone(e164), consented_at: consentedAt };
});

/** DELETE /delivery/whatsapp — revokes the consent and forgets the number. */
export const DELETE_whatsapp = route(async ({ principal }) => {
  // Tenant predicate: both deletes are restricted to principal.userId.
  await withServiceTx(async db=>{
    await db.query("delete from app.whatsapp_join_bindings where user_id = $1",[principal.userId]);
    await db.query("delete from app.whatsapp_join_challenges where user_id = $1",[principal.userId]);
  });
  await withUser(principal.userId, async (db) => {
    await db.query(
      `update app.consents set revoked_at = now()
        where user_id = $1 and channel = 'whatsapp' and revoked_at is null`,
      [principal.userId],
    );
    await db.query(
      `update app.user_preferences set deliver_whatsapp = false, phone_e164_enc = null, updated_at = now()
        where user_id = $1`,
      [principal.userId],
    );
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "consent.changed",
    metadata: { channel: "whatsapp", granted: false, via: "settings" },
  });
  return { whatsapp: false };
});

// ---------------------------------------------------------------------------
// Suppression list. FR-DLV-004 — readable by members, edited by admins (RLS).
// ---------------------------------------------------------------------------
export const GET_suppressions = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const rows = await db.query(
      `select s.id, s.email::text as email, s.reason, s.note, s.created_at, u.display_name as created_by_name
         from app.suppressions s
         left join app.users u on u.id = s.created_by
        where s.workspace_id = $1
        order by s.created_at desc limit 500`,
      [principal.workspaceId],
    );
    return { data: rows.rows, can_edit: principal.role === "admin" };
  }),
);

export const POST_suppression = route(
  async ({ principal, request }) => {
    requireAdmin(principal);
    const body = await readJson(request);
    const address = field.string(body, "email", { max: 320 }).toLowerCase();
    if (!EMAIL_RE.test(address)) throw problem.validation("That is not an email address.", { field: "email" });
    const note = field.optionalString(body, "note", { max: 300 }) ?? null;
    const row = await withUser(principal.userId, (db) =>
      db.maybe<{ id: string }>(
        `insert into app.suppressions (workspace_id, email, reason, note, created_by)
         values ($1, $2, 'manual', $3, $4)
         on conflict (workspace_id, email) do nothing
         returning id`,
        [principal.workspaceId, address, note, principal.userId],
      ),
    );
    if (!row) throw problem.conflict("That address is already on the list.", { code: "already_suppressed" });
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "delivery.suppression_changed",
      targetType: "suppression",
      targetId: row.id,
      metadata: { added: true },
    });
    return { id: row.id, email: address, reason: "manual", note };
  },
  { status: 201 },
);

export const DELETE_suppression = route(async ({ principal, params }) => {
  requireAdmin(principal);
  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ id: string }>(
      "delete from app.suppressions where id = $1 and workspace_id = $2 returning id",
      [params.id, principal.workspaceId],
    ),
  );
  if (!row) throw problem.notFound("suppression");
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "delivery.suppression_changed",
    targetType: "suppression",
    targetId: row.id,
    metadata: { added: false },
  });
  return { ok: true };
});

// ---------------------------------------------------------------------------
// Unsubscribe. FR-DLV-013
//
// The List-Unsubscribe header points at POST /unsubscribe?t=… (RFC 8058
// one-click: the mail client POSTs "List-Unsubscribe=One-Click"). The in-body
// link opens /deliveries/unsubscribe, a page whose button makes the same
// POST — a GET never unsubscribes anyone, because mail scanners follow links.
// Both used to point at a route that did not exist.
// ---------------------------------------------------------------------------

/** GET /unsubscribe — never acts; sends a browser to the landing page. */
export const GET_unsubscribe = publicRoute(async ({ url }) => {
  const target = new URL("/deliveries/unsubscribe", env.appUrl);
  const t = url.searchParams.get("t");
  if (t) target.searchParams.set("t", t);
  return NextResponse.redirect(target, 303);
});

async function applyUnsubscribe(deliveryId: string) {
  // Service pool: the caller is anonymous by design (a mail client); the signed token names
  // one delivery, and every statement is predicated on it or on its own workspace.
  return withServiceTx(async (db) => {
    const d = await db.maybe<{
      id: string;
      workspace_id: string;
      recipient: string;
      channel: string;
      owner_user_id: string;
      owner_email: string;
    }>(
      `select d.id, d.workspace_id, d.recipient, d.channel::text as channel,
              s.owner_user_id, u.email::text as owner_email
         from app.deliveries d
         join app.sessions s on s.id = d.session_id
         join app.users u on u.id = s.owner_user_id
        where d.id = $1`,
      [deliveryId],
    );
    if (!d || d.channel !== "email") return { scope: "none" as const, workspaceId: null };
    if (d.recipient.toLowerCase() === d.owner_email.toLowerCase()) {
      // The meeting's owner: their own summary emails stop, shown as off in
      // their settings. The account, and everything else, is untouched.
      await db.query(
        "update app.user_preferences set deliver_email = false, updated_at = now() where user_id = $1",
        [d.owner_user_id],
      );
      return { scope: "owner" as const, workspaceId: d.workspace_id };
    }
    // Anyone else: this workspace stops mailing them summaries.
    await suppressAddress(db, d.workspace_id, d.recipient, "unsubscribed", d.id);
    return { scope: "recipient" as const, workspaceId: d.workspace_id };
  });
}

/** POST /unsubscribe — RFC 8058 one-click, and the landing page's button. */
export const POST_unsubscribe = publicRoute(async ({ request, url }) => {
  slidingWindow(`unsubscribe:${clientIp(request) ?? "unknown"}`, 30, 60);
  let token = url.searchParams.get("t");
  if (!token) {
    const type = request.headers.get("content-type") ?? "";
    const raw = await request.text().catch(() => "");
    if (type.includes("application/json")) {
      try {
        const parsed = JSON.parse(raw) as { t?: unknown };
        token = typeof parsed.t === "string" ? parsed.t : null;
      } catch {
        token = null;
      }
    } else {
      token = new URLSearchParams(raw).get("t");
    }
  }
  const deliveryId = verifyUnsubscribeToken(token);
  if (!deliveryId) throw problem.validation("This unsubscribe link is not valid.", { code: "invalid_token" });

  const result = await applyUnsubscribe(deliveryId);
  if (result.workspaceId) {
    await audit({
      workspaceId: result.workspaceId,
      action: "delivery.unsubscribed",
      targetType: "delivery",
      targetId: deliveryId,
      metadata: { scope: result.scope },
    });
  }
  return { ok: true, scope: result.scope };
});

// ---------------------------------------------------------------------------
// POST /webhooks/email — Resend's delivery events. §13.3
//
// Verified (Svix scheme, five-minute window) before anything is read,
// de-duplicated through app.webhook_events, then applied to the delivery the
// provider message id names. Hard bounces and complaints add the address to
// the workspace's suppression list — previously only a synchronous 422 at
// send time counted as a bounce, and most bounces arrive later.
// ---------------------------------------------------------------------------
interface ResendEvent {
  type?: string;
  created_at?: string;
  data?: { email_id?: string; bounce?: { type?: string; subType?: string } };
}

async function applyEmailEvent(event: ResendEvent): Promise<string> {
  const messageId = event.data?.email_id;
  if (!messageId) return "no_message_id";
  // Tenant predicate: the delivery row the signed event's message id names; writes use that row's workspace_id.
  return withServiceTx(async (db) => {
    const d = await db.maybe<{ id: string; workspace_id: string; recipient: string }>(
      "select id, workspace_id, recipient from app.deliveries where provider_message_id = $1 and channel = 'email'",
      [messageId],
    );
    if (!d) return "unknown_message";
    switch (event.type) {
      case "email.delivered":
        await db.query(
          `update app.deliveries set status = 'delivered', settled_at = now()
            where id = $1 and status in ('queued','sent')`,
          [d.id],
        );
        return "delivered";
      case "email.bounced": {
        if ((event.data?.bounce?.type ?? "").toLowerCase() === "transient") {
          await db.query("update app.deliveries set error_code = 'soft_bounce' where id = $1", [d.id]);
          return "soft_bounce";
        }
        await db.query(
          `update app.deliveries set status = 'failed', error_code = 'hard_bounce', settled_at = now()
            where id = $1`,
          [d.id],
        );
        await suppressAddress(db, d.workspace_id, d.recipient, "hard_bounce", d.id);
        return "hard_bounce";
      }
      case "email.complained":
        await db.query("update app.deliveries set error_code = 'complaint' where id = $1", [d.id]);
        await suppressAddress(db, d.workspace_id, d.recipient, "complaint", d.id);
        return "complaint";
      default:
        return "ignored";
    }
  });
}

export async function POST_emailWebhook(request: Request): Promise<Response> {
  const secret = env.resendWebhookSecret;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  const id = request.headers.get("svix-id") ?? request.headers.get("webhook-id") ?? "";
  const timestamp = request.headers.get("svix-timestamp") ?? request.headers.get("webhook-timestamp") ?? "";
  const signature = request.headers.get("svix-signature") ?? request.headers.get("webhook-signature") ?? "";
  if (!verifySvixSignature({ secret, id, timestamp, body: raw, signature })) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }

  let event: ResendEvent;
  try {
    event = JSON.parse(raw) as ResendEvent;
  } catch {
    return NextResponse.json({ error: "bad_payload" }, { status: 400 });
  }
  const occurredAt =
    event.created_at && !Number.isNaN(Date.parse(event.created_at))
      ? event.created_at
      : new Date(Number(timestamp) * 1000).toISOString();

  // Service pool: a provider webhook has no user; the row is keyed by the signed event id.
  const recorded = await withService((db) =>
    db.maybe<{ id: string }>(
      `insert into app.webhook_events (provider, external_event_id, event_type, occurred_at, payload)
       values ('resend', $1, $2, $3, $4::jsonb)
       on conflict (provider, external_event_id) do nothing
       returning id`,
      [id, event.type ?? "unknown", occurredAt, raw],
    ),
  );
  if (!recorded) return NextResponse.json({ received: true, duplicate: true });

  try {
    const outcome = await applyEmailEvent(event);
    // Service pool: bookkeeping on the webhook row just inserted.
    await withService((db) => db.query("update app.webhook_events set applied_at = now() where id = $1", [recorded.id]));
    return NextResponse.json({ received: true, outcome });
  } catch (err) {
    // Forget the event so the provider's retry is applied rather than
    // de-duplicated away.
    // Service pool: removes the webhook row just inserted, by its id.
    await withService((db) => db.query("delete from app.webhook_events where id = $1", [recorded.id])).catch(() => {});
    console.error("[webhooks/email] apply failed", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "apply_failed" }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// POST /public/phone-deletion {phone} — FR-INT-022, C12.
//
// Reachable without signing in, as the WhatsApp Business policy requires. The
// number's consents lose the number and are revoked, the matching WhatsApp
// preferences are switched off and cleared, and sealed copies on delivery rows
// are erased. The answer is the same whether or not the number was known, so
// the endpoint cannot be used to discover who is registered. Each affected
// account is told, in the app and by email, so a deletion nobody asked for
// does not pass unnoticed.
// ---------------------------------------------------------------------------
async function erasePhone(e164: string): Promise<{ userId: string; workspaceId: string | null }[]> {
  const hash = phoneLookupHash(e164);
  // Service pool: the request is anonymous by design (FR-INT-022); every statement is
  // predicated on this one number — its keyed hash, or a decrypted match on legacy rows.
  const users = await withServiceTx(async (db) => {
    const removed = await db.query<{user_id:string}>("delete from app.whatsapp_join_bindings where phone_hash = $1 returning user_id",[hash]);
    const matched = new Set<string>(removed.rows.map(r=>r.user_id));
    if(matched.size) await db.query("delete from app.whatsapp_join_challenges where user_id = any($1::char(26)[])",[[...matched]]);
    const erase = `update app.consents
                      set revoked_at = coalesce(revoked_at, now()), phone_e164_enc = null, phone_hash = null,
                          evidence = evidence || jsonb_build_object('erased_at', now(), 'erased_via', 'public_request')`;
    const byHash = await db.query<{ user_id: string }>(
      `${erase} where channel = 'whatsapp' and phone_hash = $1 returning user_id`,
      [hash],
    );
    for (const r of byHash.rows) matched.add(r.user_id);

    // Consents from before 0015 carry no hash; match them by decryption.
    const legacy = await db.query<{ id: string; user_id: string; phone_e164_enc: Buffer | null }>(
      `select id, user_id, phone_e164_enc from app.consents
        where channel = 'whatsapp' and phone_hash is null and phone_e164_enc is not null`,
    );
    for (const row of legacy.rows) {
      if (decryptSecret(row.phone_e164_enc) === e164) {
        await db.query(`${erase} where id = $1`, [row.id]);
        matched.add(row.user_id);
      }
    }

    if (matched.size) {
      const prefs = await db.query<{ user_id: string; phone_e164_enc: Buffer | null }>(
        `select user_id, phone_e164_enc from app.user_preferences
          where user_id = any($1::char(26)[]) and phone_e164_enc is not null`,
        [[...matched]],
      );
      for (const p of prefs.rows) {
        if (decryptSecret(p.phone_e164_enc) === e164) {
          await db.query(
            `update app.user_preferences set deliver_whatsapp = false, phone_e164_enc = null, updated_at = now()
              where user_id = $1`,
            [p.user_id],
          );
        }
      }
    }

    await db.query("update app.deliveries set recipient_enc = null, recipient_hash = null where recipient_hash = $1", [
      hash,
    ]);
    await db.query("update app.deliveries set recipient = $2 where channel = 'whatsapp' and recipient = $1", [
      e164,
      maskPhone(e164),
    ]);

    if (!matched.size) return [];
    const ws = await db.query<{ user_id: string; workspace_id: string | null }>(
      `select u.id as user_id,
              (select m.workspace_id from app.memberships m
                where m.user_id = u.id and m.accepted_at is not null and m.revoked_at is null
                order by m.accepted_at limit 1) as workspace_id
         from app.users u where u.id = any($1::char(26)[])`,
      [[...matched]],
    );
    return ws.rows.map((r) => ({ userId: r.user_id, workspaceId: r.workspace_id }));
  });
  return users;
}

export const POST_phoneDeletion = publicRoute(
  async ({ request }) => {
    slidingWindow(`phone-deletion:${clientIp(request) ?? "unknown"}`, 5, 60);
    const body = await readJson(request);
    const raw = field.string(body, "phone", { max: 40 });
    const e164 = toE164(raw);
    if (!e164) throw problem.validation("That is not a phone number we can read.", { field: "phone", code: "phone_invalid" });

    const affected = await erasePhone(e164);
    for (const u of affected) {
      await notify(u.userId, {
        kind: "delivery",
        title: "delivery.whatsapp_removed",
        body: "",
        workspaceId: u.workspaceId,
      });
      await audit({
        actorUserId: null,
        workspaceId: u.workspaceId,
        action: "consent.deleted",
        targetType: "user",
        targetId: u.userId,
        metadata: { channel: "whatsapp", via: "public_request" },
      });
    }
    return { ok: true };
  },
  { status: 202 },
);
