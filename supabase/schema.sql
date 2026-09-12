create table if not exists public.app_state (
  id text primary key,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.app_state enable row level security;

drop policy if exists "Server service role manages app state" on public.app_state;
create policy "Server service role manages app state"
  on public.app_state
  for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

insert into public.app_state (id, state)
values ('default', '{}'::jsonb)
on conflict (id) do nothing;
