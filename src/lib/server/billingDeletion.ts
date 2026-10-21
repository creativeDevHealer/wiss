import "server-only";
import type { Db } from "./db";
import type { PaymentProvider } from "./adapters/psp";

/**
 * End billing for a deleted personal workspace. Shared teams transferred to
 * another owner are not deleted and must keep their subscriptions.
 *
 * The provider is confirmed first. A timeout leaves the local subscription
 * live so the scoped deletion job retries; it must never merely hide a future charge.
 */
export async function cancelDeletedWorkspaceSubscription(
  db: Db,
  provider: Pick<PaymentProvider, "getSubscription" | "cancelSubscriptionNow">,
  workspaceId: string,
): Promise<boolean> {
  const row = await db.maybe<{ psp_subscription_id: string }>(
    `select s.psp_subscription_id
       from app.subscriptions s join app.workspaces w on w.id = s.workspace_id
      where s.workspace_id = $1 and w.deleted_at is not null
        and s.psp_subscription_id is not null
        and s.status not in ('canceled', 'incomplete_expired')`,
    [workspaceId],
  );
  if (!row) return false;

  const remote = await provider.getSubscription(row.psp_subscription_id);
  if (remote && !["canceled", "incomplete_expired"].includes(remote.status)) {
    const ended = await provider.cancelSubscriptionNow(
      row.psp_subscription_id,
      `workspace-deleted:${workspaceId}:${row.psp_subscription_id}`,
    );
    if (ended.status !== "canceled") throw new Error("Deleted workspace subscription cancellation not confirmed");
  }
  await db.query(
    `update app.subscriptions s set status = 'canceled', cancel_at_period_end = false, updated_at = now()
      where workspace_id = $1 and psp_subscription_id = $2
        and exists (select 1 from app.workspaces w where w.id = s.workspace_id and w.deleted_at is not null)`,
    [workspaceId, row.psp_subscription_id],
  );
  return true;
}
