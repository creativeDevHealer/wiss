/**
 * The notification events: which title keys each covers, where it can go, and
 * what it does before anyone touches a switch. FR-NOT-002, FR-NOT-003, C8.
 *
 * One table, read by both sides. notify() on the server decides the channels
 * for a notification from it, and the settings matrix renders it — so the
 * default a user sees next to a switch is the default the server applies when
 * that switch has never been touched. Two copies would drift, and the first
 * sign would be an email the settings page said was off.
 *
 * Pure data and pure functions: no "use client", no "server-only".
 */

import type { TKey } from "@/lib/i18n/translate";

export type NotificationChannel = "email" | "inApp";

export interface NotificationEvent {
  /**
   * Key inside user_preferences.notification_prefs.{email,inApp}. It also
   * names the event's words: cap.events.<key>.label / .description (C22).
   */
  key: string;
  /**
   * The C8 title keys routed to this event. A trailing ".*" matches a prefix,
   * so "billing.*" covers every billing.* key another area adds.
   */
  titles: string[];
  defaults: Record<NotificationChannel, boolean>;
  /**
   * Cannot be switched off. Only the delivery confirmation request: a summary
   * held for confirmation that nobody hears about is held forever.
   */
  required?: boolean;
}

export const NOTIFICATION_EVENTS: NotificationEvent[] = [
  { key: "summary_ready", titles: ["session.ready"], defaults: { email: false, inApp: true } },
  { key: "transcript_ready", titles: ["session.transcribed"], defaults: { email: true, inApp: true } },
  {
    key: "bot_joined",
    titles: ["bot.joined", "bot.waiting_room", "session.dispatching"],
    defaults: { email: false, inApp: true },
  },
  { key: "bot_failed", titles: ["session.failed"], defaults: { email: true, inApp: true } },
  {
    key: "shared_with_you",
    titles: ["session.shared", "folder.shared", "workspace.invited", "comment.added"],
    defaults: { email: false, inApp: true },
  },
  { key: "new_tasks", titles: ["tasks.assigned"], defaults: { email: true, inApp: true } },
  { key: "quota", titles: ["quota.warning", "quota.exhausted"], defaults: { email: true, inApp: true } },
  // The pre-charge reminder before a trial ends is mailed regardless (FR-BIL-016).
  { key: "billing", titles: ["billing.*"], defaults: { email: true, inApp: true } },
  { key: "integration", titles: ["integration.revoked", "integration.expiring"], defaults: { email: true, inApp: true } },
  {
    key: "meeting_reminder",
    titles: ["reminder.meeting"],
    // FR-NOT-004 says "by email". The reminder job itself only runs for users
    // with reminders_enabled (C9, off by default); these pick its channels.
    defaults: { email: true, inApp: false },
  },
  { key: "export_ready", titles: ["export.ready"], defaults: { email: false, inApp: true } },
  { key: "delivery", titles: ["delivery.*"], defaults: { email: true, inApp: true }, required: true },
];

/** The event's name in the settings matrix: t(eventLabelKey(event)). */
export function eventLabelKey(event: NotificationEvent): TKey {
  return `cap.events.${event.key}.label` as TKey;
}

/** One line on what the event covers. */
export function eventDescriptionKey(event: NotificationEvent): TKey {
  return `cap.events.${event.key}.description` as TKey;
}

/** Events a title key belongs to. Unknown keys fall back to in-app only. */
export function eventForTitle(title: string): NotificationEvent | null {
  for (const event of NOTIFICATION_EVENTS) {
    for (const pattern of event.titles) {
      if (pattern.endsWith(".*") ? title.startsWith(pattern.slice(0, -1)) : title === pattern) {
        return event;
      }
    }
  }
  return null;
}

export interface NotificationPrefsJson {
  email?: Record<string, boolean>;
  inApp?: Record<string, boolean>;
}

/** The stored choice, or the event's default when the switch was never touched. */
export function channelEnabled(
  prefs: NotificationPrefsJson | null | undefined,
  event: NotificationEvent,
  channel: NotificationChannel,
): boolean {
  if (event.required) return true;
  const stored = prefs?.[channel]?.[event.key];
  return typeof stored === "boolean" ? stored : event.defaults[channel];
}

/**
 * Titles whose email is sent by their own area, whatever the preference says.
 * billing.trial_ending is the statutory pre-charge reminder (FR-BIL-016):
 * billing mails it itself, even to someone who switched billing email off, so
 * notify() must not send a second copy. Its in-app row follows preferences.
 * session.ready is the summary delivery itself (notify.ts/scheduleDelivery),
 * which carries the actual summary, recipients, and unsubscribe flow.
 * session.shared is the share invitation (workers/shareInvite.ts), which
 * reads the same "shared with you" switch itself.
 */
const EMAILED_ELSEWHERE = new Set(["billing.trial_ending", "session.ready", "session.shared"]);

/** Which channels a notification with this title goes to, for this user. FR-NOT-003 */
export function resolveChannels(
  prefs: NotificationPrefsJson | null | undefined,
  title: string,
): Record<NotificationChannel, boolean> {
  const event = eventForTitle(title);
  if (!event) return { email: false, inApp: true };
  return {
    email: !EMAILED_ELSEWHERE.has(title) && channelEnabled(prefs, event, "email"),
    inApp: channelEnabled(prefs, event, "inApp"),
  };
}

/** Where a notification leads. Shared by the bell and the event emails. */
export function notificationHref(title: string, sessionId: string | null | undefined): string {
  if (title === "delivery.confirm_recipients" && sessionId) return `/deliveries/confirm/${sessionId}`;
  if ((title === "bot.joined" || title === "bot.waiting_room" || title === "session.dispatching") && sessionId) {
    return `/live/${sessionId}`;
  }
  if (title.startsWith("billing.") || title.startsWith("quota.")) return "/settings?tab=billing";
  if (title.startsWith("integration.")) return "/settings?tab=integrations";
  if (title === "delivery.whatsapp_removed") return "/settings?tab=notifications";
  if (title === "workspace.invited") return "/dashboard";
  if (title === "reminder.meeting") return "/dashboard";
  if (sessionId) return `/meetings/${sessionId}`;
  return "/dashboard";
}
