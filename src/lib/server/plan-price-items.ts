import "server-only";
import type { Db } from "./db";
import type { PspSubscriptionItem } from "./adapters/psp";
type Interval = "monthly" | "annual";

// tenancy: exempt — immutable shared price reference data; contains no customer data.
/** Which of a subscription's items is the plan and which the extra seats, by price id. */
export async function classifyItems(
  db: Db,
  items: PspSubscriptionItem[],
): Promise<{
  base: (PspSubscriptionItem & { planCode: string; interval: Interval }) | null;
  seat: (PspSubscriptionItem & { planCode: string; interval: Interval }) | null;
}> {
  const priceIds = items.map((i) => i.priceId).filter((p): p is string => !!p);
  if (!priceIds.length) return { base: null, seat: null };
  const rows = await db.query<{
    code: string;
    psp_price_monthly: string | null;
    psp_price_annual: string | null;
    psp_price_seat_monthly: string | null;
    psp_price_seat_annual: string | null;
  }>(
    `select code, psp_price_monthly, psp_price_annual, psp_price_seat_monthly, psp_price_seat_annual
       from app.plans
      where psp_price_monthly = any($1) or psp_price_annual = any($1)
         or psp_price_seat_monthly = any($1) or psp_price_seat_annual = any($1)
      union all
      select plan_code as code,
             case when slot = 'monthly' then price_id end,
             case when slot = 'annual' then price_id end,
             case when slot = 'seat_monthly' then price_id end,
             case when slot = 'seat_annual' then price_id end
        from app.plan_price_history where price_id = any($1)`,
    [priceIds],
  );
  let base = null;
  let seat = null;
  for (const item of items) {
    if (!item.priceId) continue;
    for (const p of rows.rows) {
      if (item.priceId === p.psp_price_monthly) base = { ...item, planCode: p.code, interval: "monthly" as const };
      else if (item.priceId === p.psp_price_annual) base = { ...item, planCode: p.code, interval: "annual" as const };
      else if (item.priceId === p.psp_price_seat_monthly) seat = { ...item, planCode: p.code, interval: "monthly" as const };
      else if (item.priceId === p.psp_price_seat_annual) seat = { ...item, planCode: p.code, interval: "annual" as const };
    }
  }
  return { base, seat };
}


/** The subscribed prices, never today's catalogue. Unknown data fails closed. */
export function subscribedTotal(items: PspSubscriptionItem[], currency = "ils"): number | null {
  if (!items.length || items.some(i => i.unitAmount == null || !Number.isSafeInteger(i.unitAmount) || i.unitAmount < 0 ||
      i.currency?.toLowerCase() !== currency.toLowerCase() || !Number.isSafeInteger(i.quantity) || i.quantity < 0)) return null;
  return items.reduce((sum, i) => sum + i.unitAmount! * i.quantity, 0);
}
