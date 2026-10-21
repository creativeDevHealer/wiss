/** Default for new offers and checkout links; never used to reinterpret existing subscriptions. */
export const DEFAULT_BILLING_CYCLE = "annual" as const;

export function billingCycleFromQuery(value: string | null): "monthly" | "annual" {
  return value === "monthly" ? "monthly" : DEFAULT_BILLING_CYCLE;
}
