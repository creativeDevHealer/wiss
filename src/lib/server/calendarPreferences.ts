import type { Db } from "./db";

// Delta calendar syncs omit unchanged events. Recompute pending events in the
// same user transaction as the preference, rather than waiting for a sync.
export const refreshCalendarJoinIntentSql = `
  update app.calendar_events
     set join_intent = join_forced or (
           $2::boolean and platform in ('meet', 'zoom', 'teams')
           and not is_all_day and self_response is distinct from 'declined'
         ),
         updated_at = now()
   where user_id = $1
     and starts_at > now()
     and dispatched_session_id is null
     and hidden_at is null
     and join_cancelled_at is null`;

export async function refreshCalendarJoinIntent(db: Pick<Db, "query">, userId: string, joinAll: boolean) {
  await db.query(refreshCalendarJoinIntentSql, [userId, joinAll]);
}
