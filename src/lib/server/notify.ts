import "server-only";
import { isPhoneAccountEmail } from "../phoneAuth";
import { createHash, createHmac } from "node:crypto";
import { withService, withServiceTx, withUser, type Db } from "./db";
import { enqueue, QUEUES } from "./jobs";
import { decryptSecret, encryptSecret, isUlid, safeEqual, ulid } from "./crypto";
import { env } from "./env";
import { phoneLookupHash } from "./phone";
import { maskPhone } from "@/lib/phone";
import { resolveChannels, type NotificationPrefsJson } from "@/components/delivery/events";
import { emailConfigured, whatsappConfigured } from "./adapters/delivery";

/**
 * Notifications and delivery. §13
 *
 * Two different things that are easy to conflate:
 *
 *   notify()            an event for one user: an in-app row and/or an event
 *                       email, as that user's per-event preferences say.
 *   scheduleDelivery()  the summary itself: resolves recipients and creates
 *                       one delivery row, and one send job, per address.
 *
 * Nothing here sends. Sending happens in a worker, because §17's principle is
 * that an external call never happens inside a database transaction — a commit
 * that fails after the email has gone produces a message the system has no
 * record of.
 */

export type NotificationKind =
  | "ready"
  | "joined"
  | "failed"
  | "billing"
  | "shared"
  | "tasks"
  | "reminder"
  | "delivery"
  | "export";

export interface NotificationInput {
  kind: NotificationKind;
  /** A message code, not a sentence. The client localises it. §16.1, C8 */
  title: string;
  body?: string;
  sessionId?: string | null;
  workspaceId?: string | null;
  /**
   * Sends at most once per user for this key, however many times the caller
   * runs — a reminder per calendar event, a task notice per summary version.
   */
  dedupeKey?: string;
}

/**
 * C8: one notification, routed by the user's per-event, per-channel
 * preferences (FR-NOT-003). The in-app row is written when in-app is on for
 * the event; the event email is enqueued on QUEUES.notifyEmail, keyed by the
 * notification id, when email is on. Both in one transaction, so a crash
 * cannot leave the email without its row or the row without its email.
 *
 * Never throws: a notification that fails must not undo the state change that
 * raised it. It is logged instead.
 */
export async function notify(userId: string, input: NotificationInput): Promise<void> {
  try {
    // Tenant predicate: every statement is keyed by the recipient's own user id; the
    // workspace and session ids come from the caller, which resolved them for this user.
    await withServiceTx(async (db) => {
      const user = await db.maybe<{ deleted: boolean; prefs: NotificationPrefsJson | null }>(
        `select u.deleted_at is not null as deleted, p.notification_prefs as prefs
           from app.users u
           left join app.user_preferences p on p.user_id = u.id
          where u.id = $1`,
        [userId],
      );
      if (!user || user.deleted) return;

      if (input.dedupeKey) {
        const fresh = await db.query(
          `insert into app.notification_log (user_id, dedupe_key) values ($1, $2)
           on conflict do nothing`,
          [userId, input.dedupeKey.slice(0, 300)],
        );
        if (fresh.rowCount === 0) return;
      }

      const channels = resolveChannels(user.prefs, input.title);
      let notificationId = ulid();

      if (channels.inApp) {
        const row = await db.one<{ id: string }>(
          `insert into app.notifications (user_id, workspace_id, kind, title, body, session_id)
           values ($1,$2,$3,$4,$5,$6) returning id`,
          [
            userId,
            input.workspaceId ?? null,
            input.kind,
            input.title,
            input.body ?? "",
            input.sessionId ?? null,
          ],
        );
        notificationId = row.id;
      }

      if (channels.email) {
        await enqueue(
          db,
          QUEUES.notifyEmail,
          {
            notification_id: notificationId,
            user_id: userId,
            workspace_id: input.workspaceId ?? null,
            session_id: input.sessionId ?? null,
            kind: input.kind,
            title: input.title,
            body: input.body ?? "",
          },
          { key: `notification:${notificationId}` },
        );
      }
    });
  } catch (err) {
    console.error("[notify] write failed", input.title, err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Recipient resolution. §13.1, FR-DLV-001
// ---------------------------------------------------------------------------
export type RecipientMode = "owner_only" | "owner_and_organiser" | "all_participants";
export const RECIPIENT_MODES: readonly RecipientMode[] = ["owner_only", "owner_and_organiser", "all_participants"];

export type RecipientRole = "owner" | "organiser" | "participant";
export type BlockReason = "manual" | "hard_bounce" | "complaint" | "unsubscribed" | "bounced_recently";

export interface ResolvedRecipient {
  email: string;
  role: RecipientRole;
  /** Why this address will not be mailed, or null. */
  blocked: BlockReason | null;
}

export interface Resolution {
  workspaceId: string;
  ownerUserId: string;
  mode: RecipientMode;
  /** Which setting decided the mode. */
  source: "session" | "user" | "workspace";
  override: RecipientMode | null;
  userDefault: RecipientMode | null;
  workspaceDefault: RecipientMode;
  recipients: ResolvedRecipient[];
  /** Deliverable addresses, owner first. */
  emails: string[];
  /** When this workspace confirmed an all-participants send (FR-DLV-003), or null. */
  confirmedAt: string | null;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function asMode(value: unknown): RecipientMode | null {
  return typeof value === "string" && (RECIPIENT_MODES as readonly string[]).includes(value)
    ? (value as RecipientMode)
    : null;
}

/**
 * FR-DLV-001, in one place: the session's override, else the owner's own
 * default, else the workspace's default. The user default is nullable (0030)
 * precisely so the workspace default can apply.
 */
export function effectiveMode(
  override: unknown,
  userDefault: unknown,
  workspaceDefault: unknown,
): { mode: RecipientMode; source: Resolution["source"] } {
  const o = asMode(override);
  if (o) return { mode: o, source: "session" };
  const u = asMode(userDefault);
  if (u) return { mode: u, source: "user" };
  return { mode: asMode(workspaceDefault) ?? "owner_only", source: "workspace" };
}

/**
 * `recipients(session)` from §13.1:
 *
 *   mode = session override ?? user default ?? workspace default
 *   owner_only            [owner]
 *   owner_and_organiser   [owner, organiser]
 *   all_participants      [every participant with a well-formed address]
 *   minus the workspace suppression list                        [FR-DLV-004]
 *   minus anything that hard-bounced or complained in 30 days
 *
 * Blocked addresses are returned, marked, rather than dropped, so the panel
 * can show exactly who will and will not receive it and why. Runs on whatever
 * Db it is handed; callers on the service pool authorise the session first.
 */
export async function resolveRecipients(db: Db, sessionId: string): Promise<Resolution> {
  const s = await db.one<{
    workspace_id: string;
    owner_user_id: string;
    owner_email: string;
    recipient_override: string | null;
    user_default: string | null;
    workspace_default: string;
    confirmed_at: string | null;
  }>(
    `select s.workspace_id, s.owner_user_id, u.email::text as owner_email,
            s.recipient_override, p.recipients as user_default,
            w.default_recipients as workspace_default, c.confirmed_at
       from app.sessions s
       join app.users u on u.id = s.owner_user_id
       join app.workspaces w on w.id = s.workspace_id
       left join app.user_preferences p on p.user_id = s.owner_user_id
       left join app.delivery_confirmations c on c.workspace_id = s.workspace_id
      where s.id = $1`,
    [sessionId],
  );
  const { mode, source } = effectiveMode(s.recipient_override, s.user_default, s.workspace_default);

  const candidates: { email: string; role: RecipientRole }[] = [{ email: s.owner_email, role: "owner" }];
  if (mode !== "owner_only") {
    const people = await db.query<{ email: string; is_organiser: boolean }>(
      `select email::text as email, is_organiser from app.participants
        where session_id = $1 and workspace_id = $2 and email is not null
        order by is_organiser desc, display_name`,
      [sessionId, s.workspace_id],
    );
    for (const p of people.rows) {
      if (p.is_organiser) candidates.push({ email: p.email, role: "organiser" });
      else if (mode === "all_participants") candidates.push({ email: p.email, role: "participant" });
    }
  }

  const blocked = new Map<string, BlockReason>();
  const listed = await db.query<{ email: string; reason: BlockReason }>(
    "select lower(email::text) as email, reason from app.suppressions where workspace_id = $1",
    [s.workspace_id],
  );
  for (const r of listed.rows) blocked.set(r.email, r.reason);
  // A summary that keeps being mailed to a dead address damages the sending
  // domain's reputation for every customer.
  const bounced = await db.query<{ email: string }>(
    `select distinct lower(recipient) as email from app.deliveries
      where workspace_id = $1 and channel = 'email'
        and error_code in ('hard_bounce','complaint','invalid_recipient')
        and created_at > now() - interval '30 days'`,
    [s.workspace_id],
  );
  for (const r of bounced.rows) if (!blocked.has(r.email)) blocked.set(r.email, "bounced_recently");

  const seen = new Set<string>();
  const recipients: ResolvedRecipient[] = [];
  for (const c of candidates) {
    const email = c.email?.trim().toLowerCase();
    if (!email || isPhoneAccountEmail(email) || !EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    recipients.push({ email, role: c.role, blocked: blocked.get(email) ?? null });
  }

  return {
    workspaceId: s.workspace_id,
    ownerUserId: s.owner_user_id,
    mode,
    source,
    override: asMode(s.recipient_override),
    userDefault: asMode(s.user_default),
    workspaceDefault: asMode(s.workspace_default) ?? "owner_only",
    recipients,
    emails: recipients.filter((r) => !r.blocked).map((r) => r.email),
    confirmedAt: s.confirmed_at,
  };
}

/**
 * `sha256(session_id ‖ channel ‖ recipient ‖ summary_version)`. §13.2
 *
 * A retried job hits the unique constraint and exits successfully rather than
 * sending twice. The summary version is in the key so a genuine resend after
 * regeneration is a distinct delivery — which is correct: the user asked for
 * the new version to go out. For WhatsApp the recipient part is the number's
 * keyed hash, never the number.
 */
export function deliveryKey(
  sessionId: string,
  channel: string,
  recipient: string,
  summaryVersion: number,
): string {
  return createHash("sha256")
    .update(`${sessionId}|${channel}|${recipient.toLowerCase()}|${summaryVersion}`)
    .digest("hex");
}

/** A WhatsApp recipient as stored: masked for display, sealed, and findable. FR-DLV-024 */
export function sealPhone(e164: string): { masked: string; enc: Buffer | null; hash: string } {
  return { masked: maskPhone(e164), enc: encryptSecret(e164), hash: phoneLookupHash(e164) };
}

export interface ScheduleResult {
  queued: number;
  held: number;
  suppressed: number;
  skipped: string[];
}

/**
 * Creates delivery rows and enqueues one send job each.
 *
 * The row is created first, inside the transaction, and the send job reads it.
 * That ordering is what makes the unique constraint an effective de-duplicator:
 * two racing callers cannot both enqueue, because the second's insert loses.
 *
 * Every outcome leaves a row, so "why did this person not get it" has an
 * answer on the recipients panel: `suppressed` with the list or plan that
 * stopped it, `failed` with `not_configured`, or `awaiting_confirmation` —
 * the first all-participants send of a workspace, held until the owner has
 * seen the exact addresses and confirmed them (FR-DLV-003).
 *
 * Delivery is a plan feature (C6 `delivery`): without it the summary stays in
 * the app and a suppressed row records why.
 */
export async function scheduleDelivery(sessionId: string, summaryVersion: number): Promise<ScheduleResult> {
  const out: ScheduleResult = { queued: 0, held: 0, suppressed: 0, skipped: [] };
  const heldAddresses: string[] = [];
  let owner: { userId: string; workspaceId: string } | null = null;

  // Tenant predicate: the session id from the job payload; every row written carries its workspace_id.
  await withServiceTx(async (db) => {
    const s = await db.maybe<{
      workspace_id: string;
      owner_user_id: string;
      paused: boolean;
      deliver_email: boolean;
      deliver_whatsapp: boolean;
      features: Record<string, boolean> | null;
    }>(
      `select s.workspace_id, s.owner_user_id,
              w.deliveries_paused_at is not null as paused,
              coalesce(p.deliver_email, true)    as deliver_email,
              coalesce(p.deliver_whatsapp, false) as deliver_whatsapp,
              pl.features
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         left join app.user_preferences p on p.user_id = s.owner_user_id
         left join app.plans pl on pl.code = w.plan_code
        where s.id = $1 and s.deleted_at is null`,
      [sessionId],
    );
    if (!s) {
      out.skipped.push("session_gone");
      return;
    }
    owner = { userId: s.owner_user_id, workspaceId: s.workspace_id };

    // §10.5: a regeneration is delivered only if it is now the version the
    // meeting shows. An edited or adopted version stays primary, and mailing
    // it again under the new version number would repeat what was already
    // sent (the §13.2 key would not stop it — the version differs).
    const primary = await db.maybe<{ version: number }>(
      "select version from app.summaries where id = app.primary_summary_id($1)",
      [sessionId],
    );
    if (primary && primary.version !== summaryVersion) {
      out.skipped.push(`not_primary (v${summaryVersion}; the meeting shows v${primary.version})`);
      return;
    }

    const insert = async (
      channel: "email" | "whatsapp",
      recipient: string,
      status: "queued" | "awaiting_confirmation" | "suppressed" | "failed",
      errorCode: string | null,
      sealed?: { enc: Buffer | null; hash: string },
    ): Promise<{ id: string; key: string } | null> => {
      const key = deliveryKey(sessionId, channel, sealed?.hash ?? recipient, summaryVersion);
      const row = await db.maybe<{ id: string }>(
        `insert into app.deliveries
           (session_id, workspace_id, channel, recipient, idempotency_key, status, error_code,
            recipient_enc, recipient_hash, summary_version, settled_at)
         values ($1,$2,$3::app.delivery_channel,$4,$5,$6::app.delivery_status,$7,$8,$9,$10,
                 case when $11 then now() else null end)
         on conflict (idempotency_key) do nothing
         returning id`,
        [
          sessionId,
          s.workspace_id,
          channel,
          recipient,
          key,
          status,
          errorCode,
          sealed?.enc ?? null,
          sealed?.hash ?? null,
          summaryVersion,
          status === "suppressed" || status === "failed",
        ],
      );
      return row ? { id: row.id, key } : null;
    };

    const resolution = await resolveRecipients(db, sessionId);
    const ownerAddress = resolution.recipients.find((r) => r.role === "owner");

    if (!s.features?.delivery) {
      if (s.deliver_email && ownerAddress) {
        if (await insert("email", ownerAddress.email, "suppressed", "plan_required")) out.suppressed++;
      }
      out.skipped.push("plan_required");
      return;
    }

    // §24 "summary sent to the wrong recipients": the operator's pause holds
    // every further send for this workspace. Recorded, not dropped.
    if (s.paused) {
      for (const r of resolution.recipients) {
        if (r.role === "owner" && !s.deliver_email) continue;
        if (await insert("email", r.email, "suppressed", "deliveries_paused")) out.suppressed++;
      }
      out.skipped.push("deliveries_paused");
      return;
    }

    // --- email ------------------------------------------------------------
    const canEmail = emailConfigured();
    for (const r of resolution.recipients) {
      // The owner's email switch governs the owner's own copy; who else gets
      // one is the recipients mode.
      if (r.role === "owner" && !s.deliver_email) continue;
      if (r.blocked) {
        if (await insert("email", r.email, "suppressed", r.blocked)) out.suppressed++;
        continue;
      }
      if (!canEmail) {
        if (await insert("email", r.email, "failed", "not_configured")) out.skipped.push("email_not_configured");
        continue;
      }
      if (r.role !== "owner" && resolution.mode === "all_participants" && !resolution.confirmedAt) {
        if (await insert("email", r.email, "awaiting_confirmation", null)) {
          out.held++;
          heldAddresses.push(r.email);
        }
        continue;
      }
      const row = await insert("email", r.email, "queued", null);
      if (!row) {
        out.skipped.push(`${r.email} (already scheduled for v${summaryVersion})`);
        continue;
      }
      await enqueue(
        db,
        QUEUES.deliverEmail,
        { delivery_id: row.id, session_id: sessionId, workspace_id: s.workspace_id },
        { key: row.key },
      );
      out.queued++;
    }

    // --- WhatsApp ---------------------------------------------------------
    if (s.deliver_whatsapp) {
      // §13.4: transactional only, and only with live consent.
      const consent = await db.maybe<{ phone_e164_enc: Buffer | null }>(
        `select phone_e164_enc from app.consents
          where user_id = $1 and channel = 'whatsapp' and granted and revoked_at is null
          order by consented_at desc limit 1`,
        [s.owner_user_id],
      );
      const phone = decryptSecret(consent?.phone_e164_enc ?? null);
      if (!phone) {
        out.skipped.push("whatsapp (no live consent)");
      } else {
        const sealed = sealPhone(phone);
        if (!whatsappConfigured()) {
          // No silent stub: the row says why nothing arrived.
          if (await insert("whatsapp", sealed.masked, "failed", "not_configured", sealed)) {
            out.skipped.push("whatsapp_not_configured");
          }
        } else {
          const row = await insert("whatsapp", sealed.masked, "queued", null, sealed);
          if (!row) {
            out.skipped.push("whatsapp (already scheduled)");
          } else {
            await enqueue(
              db,
              QUEUES.deliverWhatsapp,
              { delivery_id: row.id, session_id: sessionId, workspace_id: s.workspace_id },
              { key: row.key },
            );
            out.queued++;
          }
        }
      }
    }
  });

  const who = owner as { userId: string; workspaceId: string } | null;
  if (who && heldAddresses.length) {
    // FR-DLV-003: the owner hears about the hold with the exact address list.
    await notify(who.userId, {
      kind: "delivery",
      title: "delivery.confirm_recipients",
      body: heldAddresses.join(", "),
      sessionId,
      workspaceId: who.workspaceId,
      dedupeKey: `confirm:${sessionId}:${summaryVersion}`,
    });
  }

  // FR-NOT-002: action items whose owner is a known member. Raised here because
  // this is the one call made after every stored summary; failures are logged,
  // never allowed to affect delivery.
  await notifyAssignees(sessionId, summaryVersion).catch((err) =>
    console.error("[notify] assignees failed", err instanceof Error ? err.message : err),
  );

  return out;
}

/**
 * Brings a session's held deliveries into line with its recipients now
 * (FR-DLV-003). Called after a confirmation and after an override change:
 *
 *   still a recipient, and confirmation no longer needed   → queued and sent
 *   still a recipient, confirmation still needed           → stays held
 *   no longer a recipient (or now suppressed)              → suppressed, 'recipients_changed'
 *
 * Releasing rather than re-scheduling matters: the held row already owns the
 * §13.2 idempotency key for that address and version, so re-scheduling would
 * collide with it and send nothing.
 */
export async function reconcileHeldDeliveries(
  sessionId: string,
): Promise<{ released: number; cancelled: number; held: number }> {
  // Tenant predicate: the session id, authorised through RLS by the caller; every statement carries its workspace_id.
  return withServiceTx(async (db) => {
    const resolution = await resolveRecipients(db, sessionId);
    const needsConfirmation = resolution.mode === "all_participants" && !resolution.confirmedAt;
    const deliverable = new Map(resolution.recipients.filter((r) => !r.blocked).map((r) => [r.email, r] as const));
    const held = await db.query<{ id: string; recipient: string; idempotency_key: string }>(
      `select id, recipient, idempotency_key from app.deliveries
        where session_id = $1 and workspace_id = $2 and status = 'awaiting_confirmation'
        for update`,
      [sessionId, resolution.workspaceId],
    );

    const out = { released: 0, cancelled: 0, held: 0 };
    for (const h of held.rows) {
      const r = deliverable.get(h.recipient.toLowerCase());
      if (!r) {
        await db.query(
          `update app.deliveries set status = 'suppressed', error_code = 'recipients_changed', settled_at = now()
            where id = $1 and workspace_id = $2`,
          [h.id, resolution.workspaceId],
        );
        out.cancelled++;
      } else if (needsConfirmation && r.role !== "owner") {
        out.held++;
      } else {
        await db.query("update app.deliveries set status = 'queued' where id = $1 and workspace_id = $2", [
          h.id,
          resolution.workspaceId,
        ]);
        await enqueue(
          db,
          QUEUES.deliverEmail,
          { delivery_id: h.id, session_id: sessionId, workspace_id: resolution.workspaceId },
          { key: h.idempotency_key },
        );
        out.released++;
      }
    }
    return out;
  });
}

/**
 * FR-NOT-002 "new action items assigned to you": one notice per assignee per
 * summary version, to members whose participant row is matched to them (C15).
 *
 * Whether the assignee may read the meeting is asked of RLS *as them* — the
 * notice carries the meeting's title, and a member who cannot open the
 * meeting must not learn it exists. §5.1 is not restated here.
 */
export async function notifyAssignees(sessionId: string, summaryVersion: number): Promise<number> {
  // Tenant predicate: the session id; assignees are joined through its own workspace's memberships.
  const rows = await withService((db) =>
    db.query<{ user_id: string; workspace_id: string; title: string; count: number }>(
      `select p.user_id, s.workspace_id, s.title, count(*)::int as count
         from app.action_items a
         join app.sessions s on s.id = a.session_id
         join app.participants p on p.id = a.owner_participant_id and p.session_id = a.session_id
         join app.memberships m on m.user_id = p.user_id and m.workspace_id = s.workspace_id
                               and m.accepted_at is not null and m.revoked_at is null
        where a.session_id = $1 and a.workspace_id = s.workspace_id
          and a.status = 'open' and a.deleted_at is null and p.user_id is not null
        group by p.user_id, s.workspace_id, s.title`,
      [sessionId],
    ),
  );

  let sent = 0;
  for (const r of rows.rows) {
    if (!isUlid(r.user_id)) continue;
    const readable = await withUser(r.user_id, (db) =>
      db.maybe("select 1 from app.sessions where id = $1", [sessionId]),
    ).catch(() => null);
    if (!readable) continue;
    await notify(r.user_id, {
      kind: "tasks",
      title: "tasks.assigned",
      body: r.title,
      sessionId,
      workspaceId: r.workspace_id,
      dedupeKey: `tasks:${sessionId}:${summaryVersion}`,
    });
    sent++;
  }
  return sent;
}

/** Marks a delivery settled. Called by the send workers and by provider webhooks. */
export async function settleDelivery(
  deliveryId: string,
  status: "sent" | "delivered" | "failed" | "suppressed",
  detail: { providerMessageId?: string | null; errorCode?: string | null } = {},
): Promise<void> {
  // Tenant predicate: the delivery id from a server-enqueued job.
  await withService((db) =>
    db.query(
      // Both casts are load-bearing. Postgres infers one type per parameter, and
      // $2 appears as an app.delivery_status in the assignment and as text in
      // the comparison — without the casts it fails with "inconsistent types
      // deduced for parameter $2", *after* the message has already gone, so the
      // retry sends it a second time. The provider idempotency key (§13.2) is
      // what stopped that being a duplicate in the customer's inbox.
      `update app.deliveries
          set status = $2::app.delivery_status,
              provider_message_id = coalesce($3, provider_message_id),
              error_code = $4, attempts = attempts + 1,
              settled_at = case when $2::text in ('delivered','failed','suppressed')
                                then now() else settled_at end
        where id = $1`,
      [deliveryId, status, detail.providerMessageId ?? null, detail.errorCode ?? null],
    ),
  );
}

/** Adds an address to a workspace's suppression list. FR-DLV-004, §13.3 */
export async function suppressAddress(
  db: Db,
  workspaceId: string,
  address: string,
  reason: "manual" | "hard_bounce" | "complaint" | "unsubscribed",
  sourceDeliveryId: string | null = null,
  createdBy: string | null = null,
): Promise<boolean> {
  const res = await db.query(
    `insert into app.suppressions (workspace_id, email, reason, source_delivery_id, created_by)
     values ($1, lower($2), $3, $4, $5)
     on conflict (workspace_id, email) do nothing`,
    [workspaceId, address.trim(), reason, sourceDeliveryId, createdBy],
  );
  return res.rowCount > 0;
}

// ---------------------------------------------------------------------------
// Unsubscribe links. FR-DLV-013
//
// The link names a delivery and carries an HMAC of it under the server secret,
// so it works without signing in (it is opened from a mail client) and cannot
// be forged for someone else's delivery. It disables summary emails only.
// ---------------------------------------------------------------------------
function unsubscribeSignature(deliveryId: string): string {
  return createHmac("sha256", env.authSecret).update(`unsubscribe:${deliveryId}`).digest("base64url").slice(0, 32);
}

export function unsubscribeToken(deliveryId: string): string {
  return `${deliveryId}.${unsubscribeSignature(deliveryId)}`;
}

/** The delivery id a token names, or null when it is malformed or forged. */
export function verifyUnsubscribeToken(token: string | null | undefined): string | null {
  if (!token) return null;
  const [id, sig] = token.split(".", 2);
  if (!isUlid(id) || !sig) return null;
  return safeEqual(sig, unsubscribeSignature(id)) ? id : null;
}

export function unsubscribeLinks(deliveryId: string): { oneClick: string; landing: string } {
  const t = encodeURIComponent(unsubscribeToken(deliveryId));
  return {
    // RFC 8058: the List-Unsubscribe URL receives the one-click POST.
    oneClick: `${env.appUrl}/api/v1/unsubscribe?t=${t}`,
    // The in-body link opens a page with a button, so a mail scanner that
    // follows links cannot unsubscribe anyone by fetching it.
    landing: `${env.appUrl}/deliveries/unsubscribe?t=${t}`,
  };
}
