import "server-only";
import { withService } from "../db";
import { email, renderNoticeEmail, DeliveryError } from "../adapters/delivery";
import { env } from "../env";
import { eventForTitle, type NotificationPrefsJson } from "@/components/delivery/events";
import type { Locale } from "@/lib/i18n/config";
import { translate, type Vars } from "@/lib/i18n/translate";
import { asViewLevel, type ViewLevel } from "../sharing";
import type { Payload } from "./types";

/**
 * deliver.email, kind "share_invite" — "{name} shared a meeting with you".
 * FR-MTG-005
 *
 * One email per grant: POST /sessions/:id/share enqueues it in the transaction
 * that makes the share, keyed by the share id, and the provider's idempotency
 * key is the share id again — a retried job cannot mail twice, and adding
 * someone who already has access makes no grant and so no email.
 *
 * Checked at send time, as the summary email is: a share revoked or expired
 * before the job ran is not announced, an address on the workspace's
 * suppression list is not mailed, and a person who switched off the "shared
 * with you" email in their settings is not mailed (the in-app notification
 * still reached them). The switch's default is off for the other events it
 * covers; an explicit share is a message from a colleague, so it goes unless
 * the recipient said otherwise.
 *
 * Where the button leads: someone with an account goes to the meeting, which
 * RLS opens for them (A4). Someone without one goes to sign-up, with the
 * meeting as the next stop — the share is bound to their address and is
 * collected only once they prove they own it (auth.ts, linkPendingShares). A
 * bearer link would be simpler and would also open the meeting to whoever the
 * email is forwarded to, which is what "only these people" rules out.
 *
 * Written in the recipient's interface language; an address without an
 * account has none, so Hebrew, as other account mail.
 */

function mail(locale: Locale, key: string, vars?: Vars): string {
  return translate(locale, `cap.mail.share.${key}`, vars);
}

export interface ShareInviteInput {
  locale: Locale;
  sharer: string;
  title: string;
  view: ViewLevel;
  url: string;
  hasAccount: boolean;
  settingsUrl?: string;
}

/** The invitation itself. Pure, so it can be rendered without a send. */
export function renderShareInvite(input: ShareInviteInput) {
  const { locale } = input;
  const subject = mail(locale, "subject", { name: input.sharer });
  return renderNoticeEmail({
    title: subject,
    lines: [
      mail(locale, "line", { name: input.sharer, title: input.title }),
      mail(locale, `view_${input.view}`),
      input.hasAccount ? "" : mail(locale, "signUp"),
    ],
    cta: { label: mail(locale, input.hasAccount ? "open" : "signUpCta"), url: input.url },
    rtl: locale === "he",
    footer: input.hasAccount && input.settingsUrl
      ? { text: mail(locale, "why"), linkLabel: translate(locale, "cap.mail.notice.manage"), linkUrl: input.settingsUrl }
      : { text: mail(locale, "whyNoAccount") },
  });
}

export async function sendShareInvite(payload: Payload) {
  const shareId = String(payload.share_id ?? "");
  // Tenant predicate: the share id from a server-enqueued job; the session,
  // the sharer and the recipient are each reached through that one row.
  const row = await withService((db) =>
    db.maybe<{
      session_id: string;
      live: boolean;
      title: string;
      share_view: string;
      sharer: string;
      grantee_email: string | null;
      user_id: string | null;
      user_email: string | null;
      ui_locale: string | null;
      prefs: NotificationPrefsJson | null;
      suppressed: boolean;
    }>(
      `select x.session_id,
              (x.revoked_at is null and (x.expires_at is null or x.expires_at > now())
                 and s.deleted_at is null) as live,
              s.title, s.share_view,
              coalesce(nullif(c.display_name, ''), c.email::text) as sharer,
              x.grantee_email::text as grantee_email,
              u.id as user_id, u.email::text as user_email, u.ui_locale, p.notification_prefs as prefs,
              exists (select 1 from app.suppressions z
                       where z.workspace_id = x.workspace_id
                         and z.email = coalesce(u.email, x.grantee_email)) as suppressed
         from app.session_shares x
         join app.sessions s on s.id = x.session_id and s.workspace_id = x.workspace_id
         join app.users c on c.id = x.created_by
         left join app.users u
           on u.deleted_at is null
          and (u.id = x.grantee_user_id or (x.grantee_user_id is null and u.email = x.grantee_email))
         left join app.user_preferences p on p.user_id = u.id
        where x.id = $1 and x.public_token_hash is null`,
      [shareId],
    ),
  );
  if (!row) return { skipped: "share_gone" };
  if (!row.live) return { skipped: "share_ended" };
  const to = row.user_email ?? row.grantee_email;
  if (!to) return { skipped: "no_recipient" };
  if (row.suppressed) return { suppressed: "suppressed" };
  const event = eventForTitle("session.shared");
  // Only an explicit "off": the switch's default does not apply here (above).
  if (row.user_id && event && row.prefs?.email?.[event.key] === false) {
    return { skipped: "opted_out" };
  }

  const locale: Locale = row.ui_locale === "en" ? "en" : "he";
  const meeting = `/meetings/${row.session_id}`;
  const rendered = renderShareInvite({
    locale,
    sharer: row.sharer,
    title: row.title || translate(locale, "cap.mail.summary.fallbackTitle"),
    view: asViewLevel(row.share_view),
    hasAccount: !!row.user_id,
    url: row.user_id ? `${env.appUrl}${meeting}` : `${env.appUrl}/register?next=${encodeURIComponent(meeting)}`,
    settingsUrl: `${env.appUrl}/settings?tab=notifications`,
  });

  try {
    const sent = await email().send({
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: `share_invite:${shareId}`,
      // A one-off message from a person, not a subscription; an account holder
      // manages it with the "shared with you" switch.
      unsubscribe: row.user_id ? { url: `${env.appUrl}/settings?tab=notifications`, oneClick: false } : null,
      tags: { share_id: shareId },
    });
    return { share_id: shareId, message_id: sent.messageId };
  } catch (err) {
    if (err instanceof DeliveryError && !err.retryable) {
      console.error(`[deliver] share invitation not sent: ${err.code}`);
      return { share_id: shareId, failed: err.code };
    }
    throw err;
  }
}
