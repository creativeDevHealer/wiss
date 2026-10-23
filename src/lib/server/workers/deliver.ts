import "server-only";
import { withService, withServiceTx, withWorkspace } from "../db";
import { QUEUES, enqueue } from "../jobs";
import { email, whatsapp, renderSummaryEmail, renderNoticeEmail, DeliveryError } from "../adapters/delivery";
import { settleDelivery, suppressAddress, unsubscribeLinks } from "../notify";
import { sendShareInvite } from "./shareInvite";
import { env } from "../env";
import { decryptSecret, encryptSecret } from "../crypto";
import { phoneLookupHash } from "../phone";
import { maskPhone } from "@/lib/phone";
import { notificationBodyText, notificationTitleText } from "@/components/delivery/copy";
import { notificationHref } from "@/components/delivery/events";
import type { Locale } from "@/lib/i18n/config";
import { translate, type Vars } from "@/lib/i18n/translate";
import { sectionLabel } from "../exportDocx";
import { templateSections } from "../prompts";
import { localizeWhatsappSummary } from "../whatsapp-summary";
import { richWhatsappSummary, legacyWhatsappHighlights, whatsappExcerpt, fullWhatsappPoints, styledWhatsappSummary, type WhatsappPartsState } from "../whatsapp-summary-message";
import { sendWhatsappPart } from "../whatsapp-parts";
import { whatsappSummaryStyle } from "@/lib/whatsapp-summary-style";
import type { Handler, HandlerMap, Payload } from "./types";

/**
 * Delivery: summary email, account mail, WhatsApp, event emails. §13
 *
 * Split out of the former single workers.ts; the runner in ./index.ts merges
 * every module's handler map. Two rules hold in every handler here: it is
 * idempotent (the provider idempotency key is the delivery or notification
 * id), and every outcome is recorded on the row — a delivery that did not go
 * out settles `failed` or `suppressed` with a code, never silently "sent".
 *
 * Language (C22): account mail and event emails are written in the
 * recipient's users.ui_locale. Email summaries retain the meeting's language;
 * WhatsApp summaries are always Hebrew. The words are in cap.mail.
 */

const E164 = /^\+[1-9]\d{7,14}$/;

/** users.ui_locale → a supported interface language; anything else is Hebrew. */
function localeOf(value: string | null | undefined): Locale {
  return value === "en" ? "en" : "he";
}

/** A cap.mail.* string in a language. */
function mail(locale: Locale, key: string, vars?: Vars): string {
  return translate(locale, `cap.mail.${key}`, vars);
}

/** A non-retryable provider answer settles the row; anything else retries. */
async function settleFailure(
  deliveryId: string,
  workspaceId: string,
  recipient: string,
  err: unknown,
  channel: "email" | "whatsapp",
) {
  if (err instanceof DeliveryError && !err.retryable) {
    await settleDelivery(deliveryId, "failed", { errorCode: err.code });
    // An address the provider refused outright joins the suppression list,
    // like a hard bounce reported on the webhook. §13.3
    if (channel === "email" && err.code === "invalid_recipient") {
      // Tenant predicate: the workspace of the delivery being settled.
      await withService((db) => suppressAddress(db, workspaceId, recipient, "hard_bounce", deliveryId));
    }
    return { delivery_id: deliveryId, failed: err.code };
  }
  throw err;
}

function blockTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v : ((v as { text?: unknown })?.text ?? "")))
    .filter((t): t is string => typeof t === "string" && t.trim() !== "")
    .map((t) => t.trim());
}

// ---------------------------------------------------------------------------
// deliver.email — the summary, or account mail
// ---------------------------------------------------------------------------
const deliverEmail: Handler = async (payload) => {
  // "Shared a meeting with you" (FR-MTG-005), its own module.
  if (payload.kind === "share_invite") return sendShareInvite(payload);
  // Transactional account mail: verification, reset, invitation.
  if (payload.kind && payload.kind !== "summary") {
    return sendAccountEmail(payload);
  }

  const deliveryId = payload.delivery_id as string;
  // Tenant predicate: the delivery id from the job payload; its workspace comes from the row.
  const delivery = await withService((db) =>
    db.maybe<{
      id: string;
      recipient: string;
      session_id: string;
      workspace_id: string;
      status: string;
      paused: boolean;
      suppressed: boolean;
      stale: boolean;
    }>(
      `select d.id, d.recipient, d.session_id, d.workspace_id, d.status::text as status,
              d.created_at < now() - interval '48 hours' as stale,
              w.deliveries_paused_at is not null as paused,
              exists (select 1 from app.suppressions x
                       where x.workspace_id = d.workspace_id and x.email = d.recipient::citext) as suppressed
         from app.deliveries d
         join app.workspaces w on w.id = d.workspace_id
        where d.id = $1`,
      [deliveryId],
    ),
  );
  if (!delivery) return { skipped: "delivery_gone" };
  if (delivery.status !== "queued") return { skipped: delivery.status };
  // A summary that could not go out for two days is not sent late: a replayed
  // job would otherwise mail today's version of an old meeting, unasked.
  if (delivery.stale) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "stale" });
    return { suppressed: "stale" };
  }
  // Both re-checked at send time: a pause or a suppression added between
  // scheduling and sending still wins. §24, FR-DLV-004
  if (delivery.paused) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "deliveries_paused" });
    return { suppressed: "deliveries_paused" };
  }
  if (delivery.suppressed) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "suppressed" });
    return { suppressed: "suppressed" };
  }

  // Tenant predicate: session_id and workspace_id on every statement.
  const content = await withWorkspace(delivery.workspace_id, async (db) => {
    const session = await db.maybe<{
      title: string;
      duration_seconds: number | null;
      language: string;
      date_label: string;
      time_label: string | null;
    }>(
      `select title, duration_seconds, language::text as language,
              to_char(coalesce(started_at, created_at) at time zone 'Asia/Jerusalem', 'DD/MM/YYYY') as date_label,
              to_char(started_at at time zone 'Asia/Jerusalem', 'HH24:MI') as time_label
         from app.sessions where id = $1 and workspace_id = $2 and deleted_at is null`,
      [delivery.session_id, delivery.workspace_id],
    );
    if (!session) return null;
    // §10.5: the version a meeting shows is the version it sends — the most
    // recently edited or adopted one, else the newest (0025's primary_summary_id).
    const summary = await db.maybe<{
      overview: string;
      key_points: unknown;
      decisions: unknown;
      open_questions: unknown;
      sections: Record<string, unknown> | null;
      template: string;
    }>(
      `select overview, key_points, decisions, open_questions, sections, template from app.summaries
        where id = app.primary_summary_id($1) and workspace_id = $2`,
      [delivery.session_id, delivery.workspace_id],
    );
    const actions = await db.query<{ text: string; owner: string | null; due: string | null }>(
      `select a.text, p.display_name as owner, to_char(a.due_date, 'DD/MM/YYYY') as due
         from app.action_items a
         left join app.participants p on p.id = a.owner_participant_id
        where a.session_id = $1 and a.workspace_id = $2 and a.status = 'open' and a.deleted_at is null
        order by a.due_date nulls last, a.created_at`,
      [delivery.session_id, delivery.workspace_id],
    );
    const participants = await db.query<{ label: string }>(
      `select distinct on (lower(coalesce(nullif(display_name, ''), email::text)))
              coalesce(nullif(display_name, ''), email::text) as label
         from app.participants
        where session_id = $1 and workspace_id = $2
          and coalesce(nullif(display_name, ''), email::text) is not null
        order by lower(coalesce(nullif(display_name, ''), email::text)), is_organiser desc, is_host desc`,
      [delivery.session_id, delivery.workspace_id],
    );
    return { session, summary, actions: actions.rows, participants: participants.rows.map((p) => p.label) };
  });

  if (!content) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "session_gone" });
    return { suppressed: "session_gone" };
  }
  if (!content.summary) {
    await settleDelivery(deliveryId, "failed", { errorCode: "no_summary" });
    return { failed: "no_summary" };
  }

  // The summary follows the meeting's language, not the reader's interface.
  const rtl = content.session.language === "he";
  const summaryLocale: Locale = rtl ? "he" : "en";
  const links = unsubscribeLinks(delivery.id);

  // FR-SUM-005: the template's own sections, in the template's order, under
  // the labels the export uses (exportDocx.ts), after the four standard parts.
  const stored = content.summary.sections ?? {};
  const order = templateSections(content.summary.template).map((s) => s.key);
  const sectionKeys = [
    ...order.filter((k) => k in stored),
    ...Object.keys(stored).filter((k) => !order.includes(k)),
  ];
  const sections = sectionKeys
    .map((key) => ({
      heading: sectionLabel(content.session.language, key),
      items: (Array.isArray(stored[key]) ? (stored[key] as unknown[]) : [])
        .map((item) => {
          if (typeof item === "string") return item.trim();
          const o = (item ?? {}) as { text?: unknown; person?: unknown };
          const text = typeof o.text === "string" ? o.text.trim() : "";
          // A standup's per-person item carries the person's name.
          return text && typeof o.person === "string" && o.person.trim() ? `${o.person.trim()}: ${text}` : text;
        })
        .filter(Boolean),
    }))
    .filter((s) => s.items.length > 0);

  const rendered = renderSummaryEmail({
    title: content.session.title,
    dateLabel: content.session.date_label,
    timeLabel: content.session.time_label,
    durationLabel: formatDuration(content.session.duration_seconds ?? 0, summaryLocale),
    participants: content.participants,
    overview: content.summary.overview ?? "",
    keyPoints: blockTexts(content.summary.key_points),
    decisions: blockTexts(content.summary.decisions),
    openQuestions: blockTexts(content.summary.open_questions),
    sections,
    actionItems: content.actions.map((a) => ({ text: a.text, owner: a.owner, due: a.due })),
    deepLink: `${env.appUrl}/meetings/${delivery.session_id}`,
    rtl,
    unsubscribeUrl: links.landing,
  });

  try {
    const sent = await email().send({
      to: delivery.recipient,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: deliveryId,
      unsubscribe: { url: links.oneClick, oneClick: true },
      tags: { delivery_id: deliveryId },
    });
    await settleDelivery(deliveryId, "sent", { providerMessageId: sent.messageId });
    return { delivery_id: deliveryId, message_id: sent.messageId };
  } catch (err) {
    return settleFailure(deliveryId, delivery.workspace_id, delivery.recipient, err, "email");
  }
};

async function sendAccountEmail(payload: Payload) {
  // tenancy: exempt — account-mail recipient lookup by user id.
  const user = await withService((db) =>
    db.maybe<{ email: string; display_name: string; ui_locale: string }>(
      "select email::text as email, display_name, ui_locale from app.users where id = $1",
      [payload.user_id as string],
    ),
  );
  const to = user?.email ?? (payload.email as string | undefined);
  if (!to) return { skipped: "no_recipient" };

  // C22: in the recipient's interface language. An invitation to someone with
  // no account yet has no ui_locale, so it is Hebrew, the product's first language.
  const locale = localeOf(user?.ui_locale);
  const rtl = locale === "he";
  // C21: the reset link lands on /reset/confirm, the page the account area owns.
  const link =
    payload.kind === "verify_email"
      ? `${env.appUrl}/verify?token=${encodeURIComponent(String(payload.token ?? ""))}`
      : payload.kind === "reset_password"
        ? `${env.appUrl}/reset/confirm?token=${encodeURIComponent(String(payload.token ?? ""))}`
        : `${env.appUrl}/invite/${payload.membership_id}`;

  // The account area puts who invited whom into the invitation job's payload,
  // so the email can say it rather than asking the reader to trust a bare link.
  const workspaceName = typeof payload.workspace_name === "string" ? payload.workspace_name.trim() : "";
  const inviterName = typeof payload.inviter_name === "string" ? payload.inviter_name.trim() : "";

  const subject =
    payload.kind === "verify_email"
      ? mail(locale, "account.verifySubject")
      : payload.kind === "reset_password"
        ? mail(locale, "account.resetSubject")
        : workspaceName
          ? mail(locale, "account.inviteSubjectNamed", { workspace: workspaceName })
          : mail(locale, "account.inviteSubject");

  const inviteLine =
    payload.kind === "invite" || payload.membership_id
      ? inviterName
        ? workspaceName
          ? mail(locale, "account.inviteLineNamed", { inviter: inviterName, workspace: workspaceName })
          : mail(locale, "account.inviteLine", { inviter: inviterName })
        : null
      : null;

  const rendered = renderNoticeEmail({
    title: subject,
    lines: [...(inviteLine ? [inviteLine] : []), mail(locale, "account.continueLine")],
    cta: { label: mail(locale, "account.continue"), url: link },
    rtl,
    footer: { text: mail(locale, "account.ignore") },
  });

  try {
    const sent = await email().send({
      to,
      subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `${payload.kind}:${payload.user_id ?? to}:${String(payload.token ?? payload.membership_id).slice(0, 16)}`,
      // Account mail is not a subscription; there is nothing to unsubscribe from.
      unsubscribe: null,
    });
    return { kind: payload.kind, message_id: sent.messageId };
  } catch (err) {
    if (err instanceof DeliveryError && !err.retryable) {
      console.error(`[deliver] account mail ${String(payload.kind)} not sent: ${err.code}`);
      return { kind: payload.kind, failed: err.code };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// deliver.whatsapp — §13.4
// ---------------------------------------------------------------------------
const deliverWhatsapp: Handler = async (payload) => {
  const deliveryId = payload.delivery_id as string;
  // Tenant predicate: the delivery id from the job payload; its workspace and owner come from the row.
  const delivery = await withService((db) =>
    db.maybe<{
      recipient: string;
      recipient_enc: Buffer | null;
      session_id: string;
      workspace_id: string;
      status: string;
      owner_user_id: string;
      owner_name: string;
      paused: boolean;
      stale: boolean;
      whatsapp_parts: WhatsappPartsState | null;
    }>(
      `select d.whatsapp_parts, d.recipient, d.recipient_enc, d.session_id, d.workspace_id, d.status::text as status,
              s.owner_user_id, u.display_name as owner_name,
              w.deliveries_paused_at is not null as paused,
              d.created_at < now() - interval '48 hours' as stale
         from app.deliveries d
         join app.sessions s on s.id = d.session_id
         join app.users u on u.id = s.owner_user_id
         join app.workspaces w on w.id = d.workspace_id
        where d.id = $1`,
      [deliveryId],
    ),
  );
  if (!delivery || delivery.status !== "queued") return { skipped: delivery?.status ?? "gone" };
  // A summary that could not go out for two days is not sent late: a replayed
  // job would otherwise mail today's version of an old meeting, unasked.
  if (delivery.stale) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "stale" });
    return { suppressed: "stale" };
  }
  if (delivery.paused) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "deliveries_paused" });
    return { suppressed: "deliveries_paused" };
  }

  // Sealed since 0030. A row written before it holds the plaintext number;
  // it is used once more and sealed on the way past. [FR-DLV-024]
  let phone = decryptSecret(delivery.recipient_enc);
  if (!phone && E164.test(delivery.recipient)) {
    phone = delivery.recipient;
    // Tenant predicate: the delivery's own primary key.
    await withService((db) =>
      db.query(
        "update app.deliveries set recipient = $2, recipient_enc = $3, recipient_hash = $4 where id = $1",
        [deliveryId, maskPhone(phone!), encryptSecret(phone!), phoneLookupHash(phone!)],
      ),
    );
  }
  if (!phone) {
    // A deletion request erased the number after this was scheduled.
    await settleDelivery(deliveryId, "suppressed", { errorCode: "recipient_erased" });
    return { suppressed: "recipient_erased" };
  }

  // §13.4: consent is checked at send time, not only when scheduling — a STOP
  // that arrived in between wins. FR-DLV-022
  // Tenant predicate: the session owner's own consent rows.
  const consent = await withService((db) =>
    db.maybe<{ ok: boolean }>(
      `select true as ok from app.consents
        where user_id = $1 and channel = 'whatsapp' and granted and revoked_at is null
          and (phone_hash = $2 or phone_hash is null)
        limit 1`,
      [delivery.owner_user_id, phoneLookupHash(phone)],
    ),
  );
  if (!consent) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "consent_revoked" });
    return { suppressed: "consent_revoked" };
  }

  // Tenant predicate: session_id and workspace_id on every statement.
  const content = await withWorkspace(delivery.workspace_id, async (db) => {
    const session = await db.maybe<{ title: string; duration_seconds: number | null; language: string }>(
      `select title, duration_seconds, language::text as language from app.sessions
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [delivery.session_id, delivery.workspace_id],
    );
    const summary = await db.maybe<{ key_points: unknown; overview: string }>(
      `select key_points, overview from app.summaries where id = app.primary_summary_id($1) and workspace_id = $2`,
      [delivery.session_id, delivery.workspace_id],
    );
    const actions = await db.one<{ count: number }>(
      `select count(*)::int as count from app.action_items
        where session_id = $1 and workspace_id = $2 and status = 'open' and deleted_at is null`,
      [delivery.session_id, delivery.workspace_id],
    );
    const participants = await db.query<{ display_name: string }>(
      `select distinct display_name from app.participants
        where session_id = $1 and workspace_id = $2 and nullif(trim(display_name), '') is not null
        order by display_name limit 20`,
      [delivery.session_id, delivery.workspace_id],
    );
    return { session, summary, actionCount: actions.count, participants: participants.rows.map(p => p.display_name) };
  });
  if (!content.session) {
    await settleDelivery(deliveryId, "suppressed", { errorCode: "session_gone" });
    return { suppressed: "session_gone" };
  }

  const summaryLocale: Locale = "he";
  const meetingLocale: Locale = content.session.language === "en" ? "en" : "he";
  const rich = env.whatsappProvider === "meta" && !!env.whatsappTemplateRichSummary;
  try {
    if (env.whatsappProvider === "meta" && env.whatsappTemplateStylePrefix) {
      let state = delivery.whatsapp_parts;
      if (!state) {
        // Tenant predicate: preferences belong to this meeting's owner.
        const prefs = await withService(db => db.maybe<{ whatsapp_summary_style: string }>(
          "select whatsapp_summary_style from app.user_preferences where user_id = $1", [delivery.owner_user_id],
        ));
        const style = whatsappSummaryStyle(prefs?.whatsapp_summary_style);
        const points = style === "brief" ? [] : fullWhatsappPoints(blockTexts(content.summary?.key_points));
        let title = content.session.title || mail(summaryLocale, "whatsappFallbackTitle");
        const translated: string[] = [];
        // The translation schema accepts three fields per call. No source points are dropped.
        for (let i = 0; i < Math.max(points.length, 1); i += 3) {
          const part = await localizeWhatsappSummary({ title, keyPoints: points.slice(i, i + 3) }, meetingLocale, summaryLocale);
          if (i === 0) title = part.title;
          translated.push(...part.keyPoints);
        }
        const snapshot: WhatsappPartsState = {
          messages: styledWhatsappSummary({ title, keyPoints: translated, sessionId: delivery.session_id, style }), sentIds: [],
        };
        // Freeze content before the first send, so later edits cannot change the remaining parts.
        // Tenant predicate: delivery primary key and owning workspace.
        state = await withService(db => db.one<{ whatsapp_parts: WhatsappPartsState }>(
          `update app.deliveries set whatsapp_parts = coalesce(whatsapp_parts, $3::jsonb)
            where id = $1 and workspace_id = $2 returning whatsapp_parts`,
          [deliveryId, delivery.workspace_id, JSON.stringify(snapshot)],
        )).then(row => row.whatsapp_parts);
      }
      if (!state) throw new Error("WhatsApp snapshot was not persisted");
      const result = await sendWhatsappPart({
        state, expectedIndex: Number(payload.part_index ?? 0),
        send: async (part, index) => (await whatsapp().sendTemplate({
          ...part, to: phone, language: summaryLocale, idempotencyKey: `${deliveryId}:${index}`,
        })).messageId,
        // Each continuation rechecks consent, erasure, deletion and pause.
        // Meta has no idempotency key; ambiguous transport failures can still duplicate a part.
        checkpoint: (next, nextIndex) => withServiceTx(async db => {
          // Tenant predicate: delivery primary key and owning workspace.
          await db.query("update app.deliveries set whatsapp_parts = $3::jsonb where id = $1 and workspace_id = $2",
            [deliveryId, delivery.workspace_id, JSON.stringify(next)]);
          if (nextIndex !== null) await enqueue(db, QUEUES.deliverWhatsapp,
            { delivery_id: deliveryId, part_index: nextIndex },
            { key: `${deliveryId}:part:${nextIndex}`, delaySeconds: 6 });
        }),
        complete: async providerMessageId => { await settleDelivery(deliveryId, "sent", { providerMessageId }); },
      });
      return { delivery_id: deliveryId, ...result };
    }
    const summary = await localizeWhatsappSummary(
      {
        title: content.session.title || mail(summaryLocale, "whatsappFallbackTitle"),
        keyPoints: blockTexts(content.summary?.key_points).slice(0, 3),
        ...(rich ? { overview: content.summary?.overview ?? "" } : {}),
      },
      meetingLocale,
      summaryLocale,
    );
    // Keep the legacy path until the separate rich template is approved and enabled.
    const sent = await whatsapp().sendTemplate(rich ? richWhatsappSummary({
      to: phone, recipientName: delivery.owner_name, title: summary.title,
      participants: content.participants, keyPoints: summary.keyPoints, overview: summary.overview ?? "",
      actionCount: content.actionCount, sessionId: delivery.session_id, idempotencyKey: deliveryId,
    }) : {
      to: phone,
      template: "meeting_summary",
      language: summaryLocale,
      variables: [
        whatsappExcerpt(summary.title, 60),
        formatDuration(content.session.duration_seconds ?? 0, summaryLocale) || "-",
        legacyWhatsappHighlights(summary.keyPoints),
        String(content.actionCount),
        `${env.appUrl}/meetings/${delivery.session_id}`,
      ],
      idempotencyKey: deliveryId,
    });
    await settleDelivery(deliveryId, "sent", { providerMessageId: sent.messageId });
    return { delivery_id: deliveryId };
  } catch (err) {
    return settleFailure(deliveryId, delivery.workspace_id, delivery.recipient, err, "whatsapp");
  }
};

// ---------------------------------------------------------------------------
// deliver.notification — event emails. FR-NOT-003, FR-NOT-005, C8
//
// Enqueued by notify() when the event's email switch is on, keyed by the
// notification id, so a retried job cannot mail twice. Written in the
// recipient's users.ui_locale (C22).
// ---------------------------------------------------------------------------
const deliverNotification: Handler = async (payload) => {
  const userId = String(payload.user_id ?? "");
  const title = String(payload.title ?? "");
  const body = String(payload.body ?? "");
  const sessionId = (payload.session_id as string | null) ?? null;

  // tenancy: exempt — the recipient's own row, by the user id notify() addressed.
  const user = await withService((db) =>
    db.maybe<{ email: string; ui_locale: string; deleted: boolean }>(
      "select email::text as email, ui_locale, deleted_at is not null as deleted from app.users where id = $1",
      [userId],
    ),
  );
  if (!user || user.deleted) return { skipped: "user_gone" };

  const locale = localeOf(user.ui_locale);
  const heading = notificationTitleText(title, locale);
  const line = notificationBodyText(title, body, locale);
  const settingsUrl = `${env.appUrl}/settings?tab=notifications`;
  const rendered = renderNoticeEmail({
    title: heading,
    lines: [line],
    cta: { label: mail(locale, "notice.cta"), url: `${env.appUrl}${notificationHref(title, sessionId)}` },
    rtl: locale === "he",
    footer: {
      text: mail(locale, "notice.why"),
      linkLabel: mail(locale, "notice.manage"),
      linkUrl: settingsUrl,
    },
  });

  try {
    const sent = await email().send({
      to: user.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `notification:${String(payload.notification_id ?? "")}`,
      // Per-event switches live in settings; there is no one-click endpoint for them.
      unsubscribe: { url: settingsUrl, oneClick: false },
    });
    return { notification_id: payload.notification_id, message_id: sent.messageId };
  } catch (err) {
    if (err instanceof DeliveryError && !err.retryable) {
      return { notification_id: payload.notification_id, failed: err.code };
    }
    throw err;
  }
};

/** "1 שעות 5 דקות" / "1h 5m" — the summary's language. */
function formatDuration(seconds: number, locale: Locale): string {
  if (!seconds) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? mail(locale, "duration.hoursMinutes", { h, m }) : mail(locale, "duration.minutes", { m });
}

/**
 * Every retry spent: the row says so, rather than staying 'queued' for ever.
 * Only a row still queued — one already settled keeps its outcome.
 */
async function deliveryDeadLettered(payload: Payload): Promise<void> {
  const deliveryId = payload.delivery_id;
  if (typeof deliveryId !== "string") return;
  await withService((db) =>
    // Tenant predicate: the delivery id from a server-enqueued job.
    db.query(
      `update app.deliveries set status = 'failed', error_code = 'retries_exhausted', settled_at = now()
        where id = $1 and status = 'queued'`,
      [deliveryId],
    ),
  );
}

export const deliverHandlers: HandlerMap = {
  [QUEUES.deliverEmail]: { run: deliverEmail, onDeadLetter: deliveryDeadLettered },
  [QUEUES.deliverWhatsapp]: { run: deliverWhatsapp, onDeadLetter: deliveryDeadLettered },
  [QUEUES.notifyEmail]: { run: deliverNotification },
};
