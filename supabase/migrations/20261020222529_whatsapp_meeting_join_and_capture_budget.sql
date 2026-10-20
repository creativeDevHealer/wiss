-- WhatsApp commands have their own proof-of-phone binding. Summary opt-in
-- alone is NOT proof of number ownership. These tables are server-only.
alter table app.sessions add column if not exists capture_budget_seconds integer
  check (capture_budget_seconds is null or capture_budget_seconds > 0);
update app.plans set max_session_seconds = 7200 where code = 'trial';

create table app.whatsapp_join_bindings (
  phone_hash text primary key,
  user_id char(26) not null unique references app.users(id) on delete cascade,
  workspace_id char(26) not null references app.workspaces(id) on delete cascade,
  phone_enc bytea not null,
  linked_at timestamptz not null default now()
);
create table app.whatsapp_join_challenges (
  token_hash text primary key,
  user_id char(26) not null unique references app.users(id) on delete cascade,
  workspace_id char(26) not null references app.workspaces(id) on delete cascade,
  expires_at timestamptz not null
);
alter table app.whatsapp_join_bindings enable row level security;
alter table app.whatsapp_join_bindings force row level security;
alter table app.whatsapp_join_challenges enable row level security;
alter table app.whatsapp_join_challenges force row level security;
revoke all on app.whatsapp_join_bindings, app.whatsapp_join_challenges from public, anon, authenticated, wiss_api;

-- A failed, uncharged recording can be retried with a new reservation.
-- Keep its original hold/release history; consumption stays exactly once.
drop index if exists app.quota_ledger_once_per_session;
create unique index quota_ledger_once_per_reservation on app.quota_ledger (hold_id,kind)
  where kind in ('hold','release');
create unique index quota_ledger_consume_once_per_session on app.quota_ledger(session_id)
  where kind = 'consume';
