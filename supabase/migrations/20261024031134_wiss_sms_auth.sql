-- Wiss: SMS4Free delivery budget, service role only.
-- Atomic cross-instance budget + hashed recipient throttles. Service-role only.
create schema if not exists private;
create table if not exists private.phone_sms_reservations (
  request_id text primary key,
  phone_hash text not null,
  reserved_at timestamptz not null default now()
);
create index if not exists phone_sms_reserved_at on private.phone_sms_reservations(reserved_at);
alter table private.phone_sms_reservations enable row level security;
revoke all on private.phone_sms_reservations from public, anon, authenticated;
create or replace function private.reserve_phone_sms(phone_hash text, request_id text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then return false; end if;
  if phone_hash is null or request_id is null or phone_hash !~ '^[a-f0-9]{64}$' or length(request_id) < 5 then return false; end if;
  perform pg_advisory_xact_lock(783961024);
  delete from private.phone_sms_reservations where reserved_at < now() - interval '2 days';
  if exists (select 1 from private.phone_sms_reservations r where r.request_id = reserve_phone_sms.request_id) then return false; end if;
  -- Pilot budget: 500/day (20 ILS before VAT at the 1,000-credit price).
  if (select count(*) from private.phone_sms_reservations where reserved_at > now() - interval '24 hours') >= 500 then return false; end if;
  if exists (select 1 from private.phone_sms_reservations r where r.phone_hash = reserve_phone_sms.phone_hash and reserved_at > now() - interval '60 seconds') then return false; end if;
  if (select count(*) from private.phone_sms_reservations r where r.phone_hash = reserve_phone_sms.phone_hash and reserved_at > now() - interval '1 hour') >= 5 then return false; end if;
  insert into private.phone_sms_reservations (request_id, phone_hash) values (reserve_phone_sms.request_id, reserve_phone_sms.phone_hash);
  return true;
end;
$$;
revoke all on function private.reserve_phone_sms(text,text) from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.reserve_phone_sms(text,text) to service_role;
create or replace function public.reserve_phone_sms(phone_hash text, request_id text)
returns boolean language sql security invoker set search_path = '' as $$
  select private.reserve_phone_sms(phone_hash, request_id);
$$;
revoke all on function public.reserve_phone_sms(text,text) from public, anon, authenticated;
grant execute on function public.reserve_phone_sms(text,text) to service_role;

