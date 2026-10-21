/** Run with production env and server-only loader. No subscription mutation. */
import { writeFile } from "node:fs/promises";
import { withService, withServiceTx, closePools } from "../../src/lib/server/db";
import { psp } from "../../src/lib/server/adapters/psp";
import { stripe } from "../../src/lib/server/stripe";
import { classifyItems } from "../../src/lib/server/plan-price-items";
import type { Plan } from "../../src/lib/server/quota";

const revision = "20261021";
const amounts = { pro: { monthly: 17900, annual: 14900 }, business: { monthly: 34900, annual: 29900 } };
const apply = process.argv.includes("--apply");
const prepare = process.argv.includes("--prepare");
async function main() {
  const account = await stripe<{ id: string }>("account");
  if (account.id !== "acct_1UGeyBL5jFpzkpxX") throw Error("Wrong Stripe account");
  const before = await withService(db => db.query<Plan>("select * from app.plans where code = any($1) order by code", [Object.keys(amounts)]));
  if (before.rows.length !== 2) throw Error("Expected two plans");
  await writeFile(`/tmp/wiss-plans-before-${revision}.json`, JSON.stringify(before.rows, null, 2));
  if (!prepare && !apply) { console.log(JSON.stringify({ before: before.rows, proposed: amounts })); return; }
  const ready: { code: string; monthly: number; annual: number; monthlyId: string; annualId: string }[] = [];
  for (const plan of before.rows) {
    const price = amounts[plan.code as keyof typeof amounts];
    const ids: string[] = [];
    for (const slot of ["monthly", "annual"] as const) {
      const id = await psp().ensureRecurringPrice({
        lookupKey: `wiss_${plan.code}_${slot}_${revision}`,
        productId: `wiss_plan_${plan.code}`, productName: plan.display_name,
        unitAmount: price[slot] * (slot === "annual" ? 12 : 1), currency: "ILS",
        interval: slot === "annual" ? "year" : "month",
      });
      const actual = await stripe<{ unit_amount: number; currency: string; active: boolean; tax_behavior: string; recurring: { interval: string; interval_count: number } }>(`prices/${id}`);
      if (actual.unit_amount !== price[slot] * (slot === "annual" ? 12 : 1) || actual.currency !== "ils" || !actual.active || actual.tax_behavior !== "inclusive" || actual.recurring.interval !== (slot === "annual" ? "year" : "month") || actual.recurring.interval_count !== 1) throw Error("Price verification failed");
      ids.push(id);
    }
    ready.push({ code: plan.code, ...price, monthlyId: ids[0], annualId: ids[1] });
  }
  await writeFile(`/tmp/wiss-prices-ready-${revision}.json`, JSON.stringify(ready, null, 2));
  if (apply) await withServiceTx(async db => {
    for (const next of ready) {
      const old = before.rows.find(p => p.code === next.code)!;
      const changed = await db.query(`update app.plans set monthly_price_cents=$1, annual_price_cents=$2,
        psp_price_monthly=$3, psp_price_annual=$4 where code=$5
        and monthly_price_cents=$6 and annual_price_cents=$7
        and psp_price_monthly is not distinct from $8 and psp_price_annual is not distinct from $9 returning code`,
      [next.monthly, next.annual, next.monthlyId, next.annualId, next.code, old.monthly_price_cents, old.annual_price_cents, old.psp_price_monthly, old.psp_price_annual]);
      if (changed.rowCount !== 1) throw Error("Catalogue changed concurrently; no updates committed");
      // Verify both old base prices remain resolvable after rotation, before commit.
      for (const id of [old.psp_price_monthly, old.psp_price_annual].filter(Boolean)) {
        const found = await classifyItems(db, [{ id: "verification", priceId: id, quantity: 1 }]);
        if (found.base?.planCode !== next.code) throw Error("Historical price lost");
      }
    }
  });
  console.log(JSON.stringify({ applied: apply, prices: ready }));
}
main().finally(closePools).catch(() => { console.error("Pricing operation failed; inspect safe audit files. No subscription was changed."); process.exitCode=1; });
