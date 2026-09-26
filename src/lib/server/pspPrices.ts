import "server-only";
import { withService } from "./db";
import { psp } from "./adapters/psp";
import type { Plan } from "./quota";

/**
 * Processor prices, created on first use from the plan row. §14.4
 *
 * app.plans stays the one source of what a plan costs: when a slot has no
 * processor price id yet, the processor is asked for one at the plan's own
 * amount and the id is written back, so webhooks classify subscription items by
 * it exactly as they would a hand-configured id. An id already in the row is
 * never replaced here.
 */

export type PriceSlot = "monthly" | "annual" | "seat_monthly" | "seat_annual";

const COLUMN: Record<PriceSlot, "psp_price_monthly" | "psp_price_annual" | "psp_price_seat_monthly" | "psp_price_seat_annual"> = {
  monthly: "psp_price_monthly",
  annual: "psp_price_annual",
  seat_monthly: "psp_price_seat_monthly",
  seat_annual: "psp_price_seat_annual",
};

/** The slot's price id, created at the processor when missing. Null when the plan sells nothing in that slot. */
export async function ensurePlanPrice(plan: Plan, slot: PriceSlot): Promise<string | null> {
  const column = COLUMN[slot];
  if (plan[column]) return plan[column];
  const seat = slot === "seat_monthly" || slot === "seat_annual";
  const annual = slot === "annual" || slot === "seat_annual";
  // Every amount in the row is per month; an annual price bills twelve of them at once.
  const perMonth = seat ? plan.extra_seat_cents : annual ? plan.annual_price_cents : plan.monthly_price_cents;
  if (perMonth === null || perMonth <= 0) return null;

  const created = await psp().ensureRecurringPrice({
    lookupKey: `wiss_${plan.code}_${slot}`,
    productId: seat ? `wiss_seat_${plan.code}` : `wiss_plan_${plan.code}`,
    productName: seat ? `${plan.display_name} extra seat` : plan.display_name,
    unitAmount: perMonth * (annual ? 12 : 1),
    currency: plan.currency,
    interval: annual ? "year" : "month",
  });
  // tenancy: exempt — plan reference data, shared by every workspace. A
  // concurrent request may have filled the slot first;
  // both asked for the same lookup key, so either id bills the same amount.
  const stored = await withService((db) =>
    db.one<{ id: string }>(
      `update app.plans set ${column} = coalesce(${column}, $1) where code = $2 returning ${column} as id`,
      [created, plan.code],
    ),
  );
  plan[column] = stored.id;
  return stored.id;
}
