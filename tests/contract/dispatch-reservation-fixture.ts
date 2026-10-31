/** Valid, activated account and existing reservation for provider/lifecycle tests.
 * Negative quota cases are covered by quota + the rollback Postgres test;
 * an unactivated account by the trial-activation tests. */
export function dispatchReservationFixture(sql: string): unknown[] | undefined {
  if(/\bas allowed\s+from app\.workspaces w\s/.test(sql)) return [{allowed:true}];
  if(sql.startsWith('select s.id from app.sessions s')) return [{id:'reserved-session'}];
  if(sql.includes('quota_meetings as meetings_limit')) return [{meetings_limit:null,used:0}];
  if(sql.startsWith('select -h.seconds as seconds')) return [{seconds:3600}];
  if(sql.includes('as balance,') && sql.includes('as own_hold')) return [{balance:0,own_hold:3600}];
  if(sql.startsWith('update app.sessions set capture_budget_seconds')) return [];
  if(sql.includes('pg_advisory_xact_lock')) return [];
  if(sql.startsWith('select p.max_session_seconds from app.workspaces')) return [{max_session_seconds:3600}];
  if(sql.startsWith('select kind::text as kind, seconds, period, hold_id')) return [{kind:'hold',seconds:-3600,period:'2026-10',hold_id:'reservation'}];
  return undefined;
}
