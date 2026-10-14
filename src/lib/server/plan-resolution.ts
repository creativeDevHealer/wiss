/**
 * Which plan and cycle a provider subscription is on, for the local mirror.
 *
 * The price being billed decides. A plan switch that charges is made as a
 * pending update (api/billing.ts, changePlan): its items change only once the
 * invoice is paid, and a pending update takes no metadata — so the
 * subscription's `metadata.plan_code` still names the plan it was opened with.
 * Read first, it mirrored a paid switch as the old plan, and an unpaid one
 * could never be told from a paid one. The billed price cannot be ahead of the
 * money: it changes when the payment lands, not before.
 *
 * Metadata is the fallback, for a price this database does not know (one
 * replaced since the subscription started); the mirror's own row the last.
 *
 * Shared by every path that mirrors a subscription — the webhook, POST
 * /billing/sync and the reconcile sweep all go through mirrorSubscription.
 */
export function resolveMirroredPlan(input: {
  /** The plan the billed base price belongs to (classifyItems), if known. */
  billed: { planCode: string; interval: "monthly" | "annual" } | null;
  metadata: Record<string, string>;
  existing: { plan_code: string; interval: string } | null;
}): { planCode: string | null; interval: string } {
  const { billed, metadata, existing } = input;
  return {
    planCode: billed?.planCode ?? metadata.plan_code ?? existing?.plan_code ?? null,
    interval: billed?.interval ?? metadata.interval ?? existing?.interval ?? "monthly",
  };
}
