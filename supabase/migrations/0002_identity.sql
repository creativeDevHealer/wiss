-- 0002_identity.sql
-- Identity, tenancy, credentials and auth sessions. §4.2
-- Every tenant-owned row carries workspace_id directly; a personal account is a
-- workspace with one membership, so there is no second code path for solo users.

create table if not exists app.users (
  id                 char(26) primary key default app.ulid(),
  email              citext not null unique,
  email_verified_at  timestamptz,
  display_name       text not null default '',
  avatar_path        text,
  ui_locale          text not null default 'he',     -- independent of transcript language
  theme              text not null default 'system',
  role_tag           text,                           -- onboarding answer; seeds the assistant
  onboarding_done_at timestamptz,
  tour_done_at       timestamptz,
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  constraint theme_known check (theme in ('light','dark','system')),
  constraint locale_known check (ui_locale in ('he','en'))
);

-- Password credentials live apart from the profile so that a profile read can
-- never accidentally serialise a hash.
create table if not exists app.user_credentials (
  user_id            char(26) primary key references app.users(id) on delete cascade,
  password_hash      text not null,                  -- scrypt, salt embedded
  password_set_at    timestamptz not null default now(),
  failed_attempts    int not null default 0,
  locked_until       timestamptz
);

create table if not exists app.user_identities (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  provider           text not null,                  -- 'google'
  subject            text not null,                  -- provider account id
  created_at         timestamptz not null default now(),
  unique (provider, subject)
);

-- Login sessions. The API issues a JWT; this row is what makes it revocable.
create table if not exists app.auth_sessions (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  token_hash         text not null unique,           -- sha256 of the opaque refresh handle
  user_agent         text,
  ip                 inet,
  created_at         timestamptz not null default now(),
  last_seen_at       timestamptz not null default now(),
  expires_at         timestamptz not null,
  revoked_at         timestamptz
);
create index if not exists auth_sessions_user_idx on app.auth_sessions (user_id)
  where revoked_at is null;

-- Single-use tokens: email verification and password reset.
create table if not exists app.auth_tokens (
  id                 char(26) primary key default app.ulid(),
  user_id            char(26) not null references app.users(id) on delete cascade,
  purpose            text not null,                  -- 'verify_email' | 'reset_password'
  token_hash         text not null unique,
  expires_at         timestamptz not null,
  consumed_at        timestamptz,
  created_at         timestamptz not null default now(),
  constraint purpose_known check (purpose in ('verify_email','reset_password'))
);

create table if not exists app.workspaces (
  id                 char(26) primary key default app.ulid(),
  name               text not null,
  owner_user_id      char(26) not null references app.users(id),
  plan_code          text not null default 'free',
  seat_limit         int not null default 1,
  domain_autojoin    text,                           -- verified email domain, null = disabled
  default_recipients text not null default 'owner_only',
  retention_days     int,                            -- null = keep indefinitely, §21.1
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  constraint seat_limit_sane check (seat_limit between 1 and 500),
  constraint recipients_known check (default_recipients in
    ('owner_only','owner_and_organiser','all_participants'))
);
create index if not exists workspaces_owner_idx on app.workspaces (owner_user_id);

create table if not exists app.memberships (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  user_id            char(26) not null references app.users(id) on delete cascade,
  role               app.member_role not null default 'member',
  invited_by         char(26) references app.users(id),
  invited_email      citext,
  invited_at         timestamptz not null default now(),
  accepted_at        timestamptz,
  revoked_at         timestamptz,
  unique (workspace_id, user_id)
);
create index if not exists memberships_user_idx on app.memberships (user_id)
  where revoked_at is null;

-- Folders and their grants. §5.1 rule A3.
create table if not exists app.folders (
  id                 char(26) primary key default app.ulid(),
  workspace_id       char(26) not null references app.workspaces(id) on delete cascade,
  name               text not null,
  created_by         char(26) not null references app.users(id),
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz
);

create table if not exists app.folder_grants (
  id                 char(26) primary key default app.ulid(),
  folder_id          char(26) not null references app.folders(id) on delete cascade,
  membership_id      char(26) not null references app.memberships(id) on delete cascade,
  can_write          boolean not null default false,
  granted_at         timestamptz not null default now(),
  unique (folder_id, membership_id)
);

-- ---------------------------------------------------------------------------
-- Request-scoped identity. §5.2
-- Set by the API on every connection checkout; never defaulted.
-- ---------------------------------------------------------------------------
create or replace function app.current_user_id() returns char(26)
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::char(26)
$$;

create or replace function app.member_workspaces() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $$
  select workspace_id from app.memberships
   where user_id = app.current_user_id()
     and accepted_at is not null and revoked_at is null
$$;

create or replace function app.admin_workspaces() returns setof char(26)
language sql stable security definer set search_path = app, pg_catalog as $$
  select workspace_id from app.memberships
   where user_id = app.current_user_id()
     and role = 'admin'
     and accepted_at is not null and revoked_at is null
$$;
