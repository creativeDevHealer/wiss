-- Preserve historical price identity when the public catalogue changes.
-- No customer or subscription data; only the privileged billing service reads it.
create table if not exists app.plan_price_history (
  price_id text primary key,
  plan_code text not null references app.plans(code),
  slot text not null check (slot in ('monthly','annual','seat_monthly','seat_annual')),
  recorded_at timestamptz not null default now()
);
alter table app.plan_price_history enable row level security;
revoke all on app.plan_price_history from public, anon, authenticated, wiss_api;

insert into app.plan_price_history(price_id, plan_code, slot)
select v.price_id, p.code, v.slot from app.plans p
cross join lateral (values
  (p.psp_price_monthly, 'monthly'), (p.psp_price_annual, 'annual'),
  (p.psp_price_seat_monthly, 'seat_monthly'), (p.psp_price_seat_annual, 'seat_annual')
) v(price_id, slot) where v.price_id is not null
on conflict (price_id) do nothing;

create or replace function app.remember_plan_prices() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare p jsonb; s text; price text;
begin
  for p in select value from jsonb_array_elements(
    case when TG_OP = 'UPDATE' then jsonb_build_array(to_jsonb(OLD), to_jsonb(NEW))
         else jsonb_build_array(to_jsonb(NEW)) end)
  loop
    foreach s in array array['monthly','annual','seat_monthly','seat_annual'] loop
      price := p ->> ('psp_price_' || s);
      if price is not null then
        insert into app.plan_price_history(price_id, plan_code, slot)
        values(price, p ->> 'code', s) on conflict (price_id) do nothing;
      end if;
    end loop;
  end loop;
  return NEW;
end $$;
revoke all on function app.remember_plan_prices() from public, anon, authenticated, wiss_api;
drop trigger if exists remember_plan_prices on app.plans;
create trigger remember_plan_prices after insert or update on app.plans
for each row execute function app.remember_plan_prices();
