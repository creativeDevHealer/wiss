import "server-only";
import { withService } from "../db";
import { QUEUES } from "../jobs";
import { notify } from "../notify";
import { encryptSecret } from "../crypto";
import { phoneLookupHash } from "../phone";
import { maskPhone } from "@/lib/phone";
import type { Handler, HandlerMap } from "./types";

/**
 * maintenance.reminders — once a minute (schedule `notify.reminders`, 0030).
 *
 *   1. FR-NOT-004: a reminder N minutes before each calendar meeting the bot
 *      intends to join, for users who switched reminders on (C9:
 *      reminders_enabled, reminder_minutes). Once per event and start time,
 *      through notify()'s dedupe key — a rescheduled meeting is reminded
 *      again, a re-run tick is not. notify() then routes it by the user's
 *      channel switches for "meeting_reminder".
 *   2. FR-DLV-024 hygiene: WhatsApp delivery rows written before 0030 hold a
 *      plaintext number; each tick seals a batch of them.
 *   3. Prunes the notification de-duplication log.
 */

const E164_SQL = "^\\+[1-9][0-9]{7,14}$";

async function meetingReminders(): Promise<number> {
  // tenancy: exempt — the reminder scan spans tenants by design; each notice is addressed
  // to the calendar event's own user, in the event's own workspace.
  const due = await withService((db) =>
    db.query<{ id: string; user_id: string; workspace_id: string; title: string | null; starts_at: Date }>(
      `select e.id, e.user_id, e.workspace_id, e.title, e.starts_at
         from app.calendar_events e
         join app.user_preferences p on p.user_id = e.user_id
         join app.users u on u.id = e.user_id and u.deleted_at is null
        where p.reminders_enabled
          and e.join_intent and e.join_cancelled_at is null and e.dispatched_session_id is null
          and not e.is_all_day
          and e.starts_at > now()
          and e.starts_at <= now() + make_interval(mins => p.reminder_minutes)
        order by e.starts_at
        limit 500`,
    ),
  );

  let sent = 0;
  for (const e of due.rows) {
    const startsAt = new Date(e.starts_at).toISOString();
    await notify(e.user_id, {
      kind: "reminder",
      title: "reminder.meeting",
      // "<ISO start>|<title>" — components/delivery/copy.ts renders it.
      body: `${startsAt}|${(e.title ?? "").slice(0, 200)}`,
      workspaceId: e.workspace_id,
      dedupeKey: `reminder:${e.id}:${startsAt}`,
    });
    sent++;
  }
  return sent;
}

async function sealLegacyWhatsappRecipients(): Promise<number> {
  // tenancy: exempt — a maintenance pass over pre-0030 rows by primary key; nothing leaves the row.
  return withService(async (db) => {
    const rows = await db.query<{ id: string; recipient: string }>(
      `select id, recipient from app.deliveries
        where channel = 'whatsapp' and recipient_enc is null and recipient ~ $1
        limit 200`,
      [E164_SQL],
    );
    for (const r of rows.rows) {
      await db.query(
        `update app.deliveries set recipient = $2, recipient_enc = $3, recipient_hash = $4
          where id = $1 and recipient_enc is null`,
        [r.id, maskPhone(r.recipient), encryptSecret(r.recipient), phoneLookupHash(r.recipient)],
      );
    }
    return rows.rowCount;
  });
}

async function pruneNotificationLog(): Promise<number> {
  // tenancy: exempt — retention housekeeping on de-duplication markers, not tenant content.
  const res = await withService((db) =>
    db.query("delete from app.notification_log where created_at < now() - interval '180 days'"),
  );
  return res.rowCount;
}

const remindersTick: Handler = async () => {
  const reminded = await meetingReminders();
  const sealed = await sealLegacyWhatsappRecipients().catch((err) => {
    console.error("[reminders] sealing failed", err instanceof Error ? err.message : err);
    return 0;
  });
  const pruned = await pruneNotificationLog().catch(() => 0);
  return { reminded, sealed, pruned };
};

export const remindersHandlers: HandlerMap = {
  [QUEUES.reminders]: { run: remindersTick },
};
