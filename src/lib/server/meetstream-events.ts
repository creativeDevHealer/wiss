import "server-only";
import type { Db } from "./db";
import type { MeetstreamRealtimeEvent } from "./adapters/meetstream-live";
import type { BotPresence } from "./adapters/bot";

/**
 * MeetStream's realtime participant events (recording_config.realtime_endpoints),
 * kept in app.webhook_events under their own provider name. Nothing applies
 * them later — they are recorded applied — so they share that table's 30-day
 * retention and de-duplication, and no schema of their own. A participant is a
 * keyed hash; no name or chat text is stored.
 */
export const REALTIME_PROVIDER = "meetstream_rt";

/** Records one event; false for a repeat (MeetStream's dashboard resend can deliver one twice). */
export async function recordMeetstreamEvent(
  db: Db,
  sessionId: string,
  event: MeetstreamRealtimeEvent,
  dedupeKey: string,
): Promise<boolean> {
  const row = await db.maybe<{ id: string }>(
    `insert into app.webhook_events (provider, external_event_id, event_type, occurred_at, payload, applied_at)
     values ($1, $2, $3, coalesce(to_timestamp($4::double precision / 1000), now()), $5, now())
     on conflict (provider, external_event_id) do nothing
     returning id`,
    [
      REALTIME_PROVIDER,
      dedupeKey,
      `participant_events.${event.kind}`,
      event.atMs,
      JSON.stringify({ bot_id: event.botId, session_id: sessionId, kind: event.kind, participant: event.participant, is_bot: event.isBot }),
    ],
  );
  return !!row;
}

/** Whether this bot's own message has been seen in the meeting chat: its join message, posted natively. */
export async function botChatSeen(db: Db, botId: string): Promise<boolean> {
  const row = await db.maybe<{ seen: boolean }>(
    `select exists (
       select 1 from app.webhook_events
        where provider = $1 and event_type = 'participant_events.chat'
          and payload->>'bot_id' = $2 and (payload->>'is_bot')::boolean
     ) as seen`,
    [REALTIME_PROVIDER, botId],
  );
  return !!row?.seen;
}

/**
 * Who is in the meeting by the join and leave events received: each person's
 * latest event decides. Null when no event has come — unknown, not empty.
 */
export async function eventPresence(db: Db, botId: string): Promise<BotPresence | null> {
  const rows = await db.query<{ participant: string; kind: string }>(
    `select distinct on (payload->>'participant') payload->>'participant' as participant, payload->>'kind' as kind
       from app.webhook_events
      where provider = $1 and event_type in ('participant_events.join', 'participant_events.leave')
        and payload->>'bot_id' = $2 and not coalesce((payload->>'is_bot')::boolean, false)
        and payload->>'participant' is not null
      order by payload->>'participant', occurred_at desc, received_at desc`,
    [REALTIME_PROVIDER, botId],
  );
  if (!rows.rows.length) return null;
  return {
    humans: rows.rows.length,
    present: rows.rows.filter((r) => r.kind === "join").length,
    shape: { keys: ["realtime_events"], statuses: [...new Set(rows.rows.map((r) => r.kind))].sort() },
  };
}
