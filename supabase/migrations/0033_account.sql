-- 0033_account.sql
-- [account] Identity, onboarding, teams and the account lifecycle.
--
--   FR-AUTH-002  application-side email verification gate (auth_tokens reused)
--   FR-AUTH-005  one-time recovery codes, stored hashed
--   FR-AUTH-008  30-day deletion grace; workspace ownership survives a purge
--   FR-ONB-008   resumable onboarding (step + answers, server-side)
--   FR-ONB-012   the plan choice offered after the first summary
--   FR-TEA-003   invitations to people who have no account yet
--   FR-TEA-004   domain auto-join, one workspace per domain
--   FR-SET-005   the asynchronous account archive (§21.3)
--   C4, C9       profile and preference columns other areas read
--
-- Forward-only and idempotent: every statement is safe to run twice.

-- ---------------------------------------------------------------------------
-- Profile (C4). What the assistant and the summary prompts may read about the
-- person. Written only from Settings → General and onboarding.
-- ---------------------------------------------------------------------------
alter table app.users add column if not exists company_name        text;
alter table app.users add column if not exists company_description text;
alter table app.users add column if not exists recurring_topics    text[] not null default '{}';

-- FR-ONB-008: the step reached and the answers given so far. A person who
-- leaves for an OAuth consent screen, or closes the tab, resumes at the same
-- step with the same answers — on any device. Cleared when onboarding ends.
-- Never holds a phone number: WhatsApp consent is applied the moment it is
-- given, not parked here.
alter table app.users add column if not exists onboarding_state jsonb not null default '{}'::jsonb;

-- FR-ONB-012/013: Free or the paid trial, chosen after the first summary rather
-- than on a card wall before the first transcript.
alter table app.users add column if not exists plan_choice    text;
alter table app.users add column if not exists plan_choice_at timestamptz;
do $$ begin
  alter table app.users add constraint users_plan_choice_known
    check (plan_choice is null or plan_choice in ('free','trial'));
exception when duplicate_object then null; end $$;

-- FR-AUTH-005: signing in with a recovery code removes the authenticator
-- (Supabase cannot be asked to grant aal2 from application code), so the
-- account is asked to enrol a new one until it does.
alter table app.users add column if not exists mfa_reenroll_required boolean not null default false;

-- FR-AUTH-008, NFR-042: deleted_at records the request (sign-in refused from
-- then on); purge_after is when personal data is destroyed — 30 days later.
alter table app.users add column if not exists purge_after timestamptz;
create index if not exists users_purge_due_idx on app.users (purge_after)
  where deleted_at is not null;

-- ---------------------------------------------------------------------------
-- Preferences (C9). Other areas read these: announce_on_join (pipeline),
-- reminders_* (assistant-delivery), summary_length and default_summary_template
-- (meetings), dismissed_prompts (every dismissible prompt; the dashboard's
-- calendar prompt is "calendar_connect").
-- ---------------------------------------------------------------------------
alter table app.user_preferences add column if not exists dismissed_prompts        text[] not null default '{}';
alter table app.user_preferences add column if not exists announce_on_join         boolean not null default true;
alter table app.user_preferences add column if not exists reminders_enabled        boolean not null default false;
alter table app.user_preferences add column if not exists reminder_minutes         int not null default 10;
alter table app.user_preferences add column if not exists summary_length           text not null default 'standard';
alter table app.user_preferences add column if not exists default_summary_template text;
do $$ begin
  alter table app.user_preferences add constraint prefs_reminder_minutes_sane
    check (reminder_minutes between 1 and 1440);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table app.user_preferences add constraint prefs_summary_length_known
    check (summary_length in ('brief','standard','detailed'));
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- Invitations to people without an account (FR-TEA-003).
--
-- memberships.user_id was NOT NULL, and an invitation to an address with no
-- account inserted NULL: every such invite was a 500. A pending invitation is
-- now a row with invited_email and no user yet; it is bound to the account when
-- that address is proven (auth.ts) and accepted from the dashboard.
--
-- The old unique (workspace_id, user_id) becomes two partial indexes: one per
-- person once there is a person, and one open invitation per address.
-- ---------------------------------------------------------------------------
alter table app.memberships alter column user_id drop not null;
alter table app.memberships drop constraint if exists memberships_workspace_id_user_id_key;
create unique index if not exists memberships_workspace_user_key
  on app.memberships (workspace_id, user_id)
  where user_id is not null;
-- invited_email is citext, so this is already case-insensitive.
create unique index if not exists memberships_pending_email_key
  on app.memberships (workspace_id, invited_email)
  where user_id is null and accepted_at is null and revoked_at is null;
create index if not exists memberships_invited_email_idx
  on app.memberships (invited_email)
  where user_id is null and revoked_at is null;
do $$ begin
  alter table app.memberships add constraint memberships_has_subject
    check (user_id is not null or invited_email is not null);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- Domain auto-join (FR-TEA-004). One live workspace per domain, or a new
-- account at that domain would have to be told which of several it joined.
-- ---------------------------------------------------------------------------
create unique index if not exists workspaces_autojoin_domain_key
  on app.workspaces (lower(domain_autojoin))
  where domain_autojoin is not null and deleted_at is null;

-- ---------------------------------------------------------------------------
-- Workspace ownership survives the owner's purge (FR-AUTH-008, §21.2).
--
-- The purge keeps a personal workspace's row as a tombstone — its quota ledger,
-- subscription and audit rows are the financial and access record §21.2 says
-- to keep — while the person it pointed at is destroyed. A NOT NULL,
-- no-action reference would block that delete outright.
-- ---------------------------------------------------------------------------
alter table app.workspaces alter column owner_user_id drop not null;
alter table app.workspaces drop constraint if exists workspaces_owner_user_id_fkey;
alter table app.workspaces add constraint workspaces_owner_user_id_fkey
  foreign key (owner_user_id) references app.users(id) on delete set null;

-- ---------------------------------------------------------------------------
-- Recovery codes (FR-AUTH-005, §20.2). Ten per enrolment, shown once, stored
-- as salted scrypt hashes, each usable once.
--
-- User-scoped rather than tenant-scoped, like credentials: no workspace owns a
-- person's second factor. Never reachable through the API role — verification
-- runs on the service pool, before the session has its second factor.
-- ---------------------------------------------------------------------------
create table if not exists app.mfa_recovery_codes (
  id          char(26) primary key default app.ulid(),
  user_id     char(26) not null references app.users(id) on delete cascade,
  code_hash   text not null,
  created_at  timestamptz not null default now(),
  used_at     timestamptz
);
create index if not exists mfa_recovery_codes_user_idx
  on app.mfa_recovery_codes (user_id) where used_at is null;

alter table app.mfa_recovery_codes enable row level security;
alter table app.mfa_recovery_codes force row level security;
drop policy if exists mfa_recovery_codes_own on app.mfa_recovery_codes;
create policy mfa_recovery_codes_own on app.mfa_recovery_codes for all
  using (user_id = app.current_user_id())
  with check (user_id = app.current_user_id());
revoke all on app.mfa_recovery_codes from wiss_api;

-- ---------------------------------------------------------------------------
-- Account archives (FR-SET-005, §21.3). Built asynchronously by
-- export.account (workers/account.ts): sessions JSON with transcripts and
-- summaries, action items CSV, original media, manifest. Stored in the exports
-- bucket, downloadable by signed URL for 24 hours, then removed.
-- ---------------------------------------------------------------------------
create table if not exists app.account_exports (
  id            char(26) primary key default app.ulid(),
  user_id       char(26) not null references app.users(id) on delete cascade,
  -- The workspace the request was made from: the archive's object lives under
  -- that workspace's prefix, so a workspace purge removes it too.
  workspace_id  char(26) not null references app.workspaces(id) on delete cascade,
  status        text not null default 'queued',
  storage_key   text,
  bytes         bigint,
  manifest      jsonb not null default '{}'::jsonb,
  error_code    text,
  requested_at  timestamptz not null default now(),
  completed_at  timestamptz,
  expires_at    timestamptz,
  constraint account_export_status_known
    check (status in ('queued','running','ready','failed','expired'))
);
create index if not exists account_exports_user_idx
  on app.account_exports (user_id, requested_at desc);

alter table app.account_exports enable row level security;
alter table app.account_exports force row level security;
drop policy if exists account_exports_read on app.account_exports;
create policy account_exports_read on app.account_exports for select
  using (user_id = app.current_user_id());
drop policy if exists account_exports_insert on app.account_exports;
create policy account_exports_insert on app.account_exports for insert
  with check (user_id = app.current_user_id()
              and workspace_id in (select app.member_workspaces()));
-- Status is the worker's to write; the API role reads and requests only.
grant select, insert on app.account_exports to wiss_api;
revoke update, delete on app.account_exports from wiss_api;

-- ---------------------------------------------------------------------------
-- Email verification tokens (FR-AUTH-002).
--
-- Supabase's "Confirm email" is a dashboard toggle; with it off, every address
-- arrives already "confirmed" and nothing proves the mailbox. The application
-- therefore keeps its own gate: an address counts as verified only when a
-- confirmation, recovery or application link sent to it was followed, or an
-- OAuth provider vouched for it. The application links use this table again.
-- ---------------------------------------------------------------------------
create index if not exists auth_tokens_user_purpose_idx
  on app.auth_tokens (user_id, purpose) where consumed_at is null;
comment on table app.auth_tokens is
  'Single-use tokens. Since 0033 used for purpose = verify_email: the '
  'application-side verification gate (FR-AUTH-002), which holds even when '
  'Supabase auto-confirms addresses. Reset links are issued by Supabase; no '
  'reset_password rows are written. Never readable through the API role.';

-- ---------------------------------------------------------------------------
-- Scheduled lifecycle work: purges accounts past their grace window and
-- removes account archives past their 24-hour window.
-- ---------------------------------------------------------------------------
insert into jobs.schedules (name, queue, payload, interval_seconds, next_run_at)
values ('account.lifecycle', 'maintenance.account_lifecycle', '{}'::jsonb, 3600, now())
on conflict (name) do nothing;
