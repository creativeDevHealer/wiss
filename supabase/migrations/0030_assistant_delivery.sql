-- 0030_assistant_delivery.sql
-- [assistant-delivery] Recipients, suppression, confirmation, encrypted
-- WhatsApp recipients, notification de-duplication, knowledge-base status and
-- the pre-meeting reminder schedule. §12, §13, FR-DLV-001–004/024, FR-NOT-003/004,
-- FR-RTA-012/020.
--
-- Forward-only and idempotent. Every new tenant table carries workspace_id or
-- user_id, enables and forces RLS, and reaches app.sessions only through
-- readable_session_ids() / writable_session_ids() (0009), so §5.1 is still
-- stated exactly once.

-- ---------------------------------------------------------------------------
-- FR-DLV-002 / C20: the per-session recipient override. §13.1 reads it first.
-- ---------------------------------------------------------------------------
alter table app.sessions add column if not exists recipient_override text;

do $$ begin
  alter table app.sessions add constraint sessions_recipient_override_known
    check (recipient_override is null
           or recipient_override in ('owner_only','owner_and_organiser','all_participants'));
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- FR-DLV-001: precedence is session override → the user's own default → the
-- workspace default. The user column was NOT NULL with a default, so the
-- workspace default could never apply to anyone. Null now means "inherit the
-- workspace's". Existing rows keep the value they hold (every one of them is
-- an explicit owner_only, which is the safe reading); onboarding still writes
-- its answer explicitly (FR-ONB-005).
-- ---------------------------------------------------------------------------
alter table app.user_preferences alter column recipients drop not null;
alter table app.user_preferences alter column recipients drop default;

-- ---------------------------------------------------------------------------
-- FR-DLV-024: WhatsApp recipients are stored encrypted. `recipient` keeps a
-- masked form for display (•••1234); `recipient_enc` is the envelope-encrypted
-- E.164 number and `recipient_hash` its keyed lookup hash (src/lib/server/
-- phone.ts), so a deletion request can find the rows without decrypting them.
-- Rows written before this migration are sealed by the reminders tick.
--
-- summary_version records which summary a delivery carried, so a held
-- delivery released later sends the version it was scheduled for.
-- ---------------------------------------------------------------------------
alter table app.deliveries add column if not exists recipient_enc bytea;
alter table app.deliveries add column if not exists recipient_hash text;
alter table app.deliveries add column if not exists summary_version int;

create index if not exists deliveries_provider_message_idx
  on app.deliveries (provider_message_id) where provider_message_id is not null;
create index if not exists deliveries_recipient_hash_idx
  on app.deliveries (recipient_hash) where recipient_hash is not null;
create index if not exists deliveries_held_idx
  on app.deliveries (session_id) where status = 'awaiting_confirmation';

comment on column app.deliveries.recipient is
  'Email address, or for WhatsApp a masked number (•••1234). Never a plaintext phone.';
comment on column app.deliveries.recipient_enc is
  'WhatsApp only: envelope-encrypted E.164 number (crypto.ts).';

-- ---------------------------------------------------------------------------
-- FR-DLV-004: the workspace suppression list. Written by admins by hand, and
-- automatically on a hard bounce, a complaint, or a recipient's unsubscribe.
-- ---------------------------------------------------------------------------
create table if not exists app.suppressions (
  id                  char(26) primary key default app.ulid(),
  workspace_id        char(26) not null references app.workspaces(id) on delete cascade,
  email               citext not null,
  reason              text not null default 'manual',
  note                text,
  created_by          char(26) references app.users(id) on delete set null,
  source_delivery_id  char(26) references app.deliveries(id) on delete set null,
  created_at          timestamptz not null default now(),
  unique (workspace_id, email),
  constraint suppression_reason_known
    check (reason in ('manual','hard_bounce','complaint','unsubscribed'))
);

alter table app.suppressions enable row level security;
alter table app.suppressions force row level security;
drop policy if exists suppressions_read on app.suppressions;
drop policy if exists suppressions_write on app.suppressions;
create policy suppressions_read on app.suppressions for select
  using (workspace_id in (select app.member_workspaces()));
create policy suppressions_write on app.suppressions for all
  using (workspace_id in (select app.admin_workspaces()))
  with check (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- FR-DLV-003: the one-time confirmation per workspace. `addresses` is the exact
-- list the confirming user was shown, kept as evidence of what they approved.
-- Any member who can write the session being confirmed may confirm; only an
-- admin may clear it (which re-arms the gate).
-- ---------------------------------------------------------------------------
create table if not exists app.delivery_confirmations (
  workspace_id   char(26) primary key references app.workspaces(id) on delete cascade,
  confirmed_by   char(26) references app.users(id) on delete set null,
  confirmed_at   timestamptz not null default now(),
  session_id     char(26) references app.sessions(id) on delete set null,
  addresses      jsonb not null default '[]'
);

alter table app.delivery_confirmations enable row level security;
alter table app.delivery_confirmations force row level security;
drop policy if exists delivery_confirmations_read on app.delivery_confirmations;
drop policy if exists delivery_confirmations_insert on app.delivery_confirmations;
drop policy if exists delivery_confirmations_delete on app.delivery_confirmations;
create policy delivery_confirmations_read on app.delivery_confirmations for select
  using (workspace_id in (select app.member_workspaces()));
create policy delivery_confirmations_insert on app.delivery_confirmations for insert
  with check (workspace_id in (select app.member_workspaces())
              and confirmed_by = app.current_user_id()
              and session_id in (select app.writable_session_ids()));
create policy delivery_confirmations_delete on app.delivery_confirmations for delete
  using (workspace_id in (select app.admin_workspaces()));

-- ---------------------------------------------------------------------------
-- Notification de-duplication (FR-NOT-002/004). A reminder for one calendar
-- event, the task-assignment notice for one summary version: each goes out
-- once, however many times the job that raises it runs. The queue's own key
-- cannot do this — a completed job row is deleted, freeing its key.
-- ---------------------------------------------------------------------------
create table if not exists app.notification_log (
  user_id     char(26) not null references app.users(id) on delete cascade,
  dedupe_key  text not null,
  created_at  timestamptz not null default now(),
  primary key (user_id, dedupe_key)
);

alter table app.notification_log enable row level security;
alter table app.notification_log force row level security;
drop policy if exists notification_log_own on app.notification_log;
create policy notification_log_own on app.notification_log for all
  using (user_id = app.current_user_id())
  with check (user_id = app.current_user_id());

-- FR-NOT-001: the unread count is computed on the server, over every row.
create index if not exists notifications_unread_idx
  on app.notifications (user_id) where read_at is null;

-- ---------------------------------------------------------------------------
-- Knowledge base (FR-RTA-020/021): the detected format, and whether the text
-- was recovered heuristically (legacy .doc), so the screen can say so.
-- ---------------------------------------------------------------------------
alter table app.kb_documents add column if not exists format text;
alter table app.kb_documents add column if not exists approximate boolean not null default false;

-- FR-RTA-012: the free-text description when the meeting type is "custom".
alter table app.assistant_profiles
  add column if not exists custom_meeting_type text not null default '';

-- ---------------------------------------------------------------------------
-- FR-NOT-004: pre-meeting reminders, once a minute. The handler is idempotent
-- per calendar event through app.notification_log.
-- ---------------------------------------------------------------------------
insert into jobs.schedules (name, queue, interval_seconds, next_run_at)
values ('notify.reminders', 'maintenance.reminders', 60, now())
on conflict (name) do nothing;

-- 0007's default privileges already cover tables created here; stated anyway
-- so this file reads complete on its own.
grant select, insert, update, delete on app.suppressions, app.delivery_confirmations,
  app.notification_log to wiss_api;
