import "server-only";
import type { Db } from "./db";
import { ProblemError } from "./problem";

/**
 * Whether the workspace aliased `w` may record: its owner finished onboarding
 * (existing accounts keep their allowance), or it has a provider-confirmed
 * running trial or paid period. One SQL fragment, so the gate below and the
 * calendar dispatch scan (workers/calendar.ts) can never disagree.
 */
export function workspaceActivatedSql(w: string): string {
  return `(exists (select 1 from app.users ou where ou.id = ${w}.owner_user_id and ou.onboarding_done_at is not null)
    or exists (
       select 1 from app.subscriptions s where s.workspace_id = ${w}.id
        and s.psp_subscription_id is not null
        and ((s.status = 'trialing' and s.trial_end > now())
          or (s.status = 'active' and s.current_period_end > now()))))`;
}

/** Existing completed accounts retain their allowance. New accounts activate
 * the provider-confirmed trial before completing onboarding or recording. */
export async function requireTrialActivation(db: Db, workspaceId: string): Promise<void> {
  const row = await db.one<{ allowed: boolean }>(
    `select ${workspaceActivatedSql("w")} as allowed
       from app.workspaces w
      where w.id = $1`, [workspaceId],
  );
  if (!row?.allowed) throw new ProblemError("payment_required", "Activate your trial to get started.", { upgrade_url: "/onboarding" });
}
