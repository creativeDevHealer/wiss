import type { Locale } from "@/lib/i18n/config";
import { translate } from "@/lib/i18n/translate";
import { captureHe } from "@/lib/i18n/dictionaries/areas/capture";
import { failureMessage, formatTime, notificationText } from "@/lib/format";

/**
 * The words for a notification, from its codes. §16.1: the server stores codes,
 * never pre-translated copy; the bell (the viewer's interface language) and the
 * event emails (the recipient's users.ui_locale) both render through here. C22
 *
 * Titles come from the capture dictionary (cap.notice.title); failure reasons
 * and body codes from lib/format.ts (the meetings dictionary), which other
 * areas extend — so a code added there shows up here, in both languages,
 * without a second edit.
 *
 * Pure: no "use client", no "server-only".
 */

export type CopyLocale = Locale;

/** "session.ready" → "session_ready", the dictionary key. */
function titleKey(code: string): string {
  return code.replace(/\./g, "_");
}

export function notificationTitleText(title: string, locale: CopyLocale = "he"): string {
  const key = titleKey(title);
  if (Object.prototype.hasOwnProperty.call(captureHe.notice.title, key)) {
    return translate(locale, `cap.notice.title.${key}`);
  }
  return notificationText(title, locale);
}

/**
 * The body line. Its meaning depends on the title:
 *   session.failed          a failure code from the closed set → its reason
 *   reminder.meeting        "<ISO start>|<event title>" → "title · 14:30"
 *   delivery.confirm_…      the held address list, shown as it is
 *   anything else           a notification code, or free text (a meeting title)
 */
export function notificationBodyText(title: string, body: string, locale: CopyLocale = "he"): string {
  if (!body) return "";
  if (title === "session.failed") return failureMessage(body, locale);
  if (title === "reminder.meeting") {
    const bar = body.indexOf("|");
    const at = bar > 0 ? body.slice(0, bar) : "";
    const name = bar > 0 ? body.slice(bar + 1) : body;
    const time = at && !Number.isNaN(new Date(at).getTime()) ? formatTime(at, locale) : "";
    const label = name || translate(locale, "cap.notice.calendarMeeting");
    return time ? `${label} · ${time}` : label;
  }
  if (title === "delivery.confirm_recipients") {
    return translate(locale, "cap.notice.awaiting", { list: body });
  }
  return notificationText(body, locale);
}
