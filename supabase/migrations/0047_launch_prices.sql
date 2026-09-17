-- 0047_launch_prices.sql
-- [billing] The launch price schedule. Owner decision, 17 September 2026:
-- Fireflies' prices converted to ILS at the Bank of Israel rate of the day
-- (USD 1 = ILS 3.038) and rounded to the nearest whole shekel ending in 9.
-- The amounts are the final prices shown to a customer, VAT-inclusive where
-- tax applies (splitVat derives net and VAT from them).
--
--              monthly   yearly, per month   billed yearly
--   Pro          ₪59           ₪29               ₪348
--   Business     ₪89           ₪59               ₪708
--
-- Per workspace, not per seat — the owner's call: Pro keeps its 3 included
-- seats and Business its 10. The decision covers prices only, so hours,
-- session length, seats and features are unchanged here.
--
-- annual_price_cents is the per-month amount when billed yearly (usePlans.ts);
-- the yearly charge is twelve times it.
--
-- Basic is withdrawn from sale. No workspace was on it when this was written,
-- and it is hidden rather than deleted so any history that names it still
-- resolves.
--
-- Enterprise is not a plan row: it is sold by contact, annual only, and the
-- landing page offers it that way until the product supports it as a plan.
--
-- Stripe price ids (psp_price_*) are not set here — they do not exist yet.
-- Each must be created at these amounts before live checkout.
--
-- Forward-only and idempotent: every statement can run twice.

update app.plans
   set monthly_price_cents = 5900,
       annual_price_cents  = 2900
 where code = 'pro';

update app.plans
   set monthly_price_cents = 8900,
       annual_price_cents  = 5900
 where code = 'business';

update app.plans
   set is_public = false
 where code = 'basic';
