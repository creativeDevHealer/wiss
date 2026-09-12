-- 0011_supabase_auth.sql
-- Delegates identity to Supabase Auth. §5.2
--
-- What moves: accounts, password hashing, the OAuth dance, email confirmation
-- and reset, session issue and refresh. Supabase owns `auth.users` and the
-- session cookies.
--
-- What does NOT move: workspaces, memberships, roles, quota, and every policy
-- written in 0007. Authorization stays exactly where principle 2 puts it — in
-- the database, keyed on `app.user_id`. This migration adds one column and one
-- index; it changes no policy, because the thing policies are keyed on is
-- unchanged. That is the test of whether the boundary was drawn correctly.

-- The link between the two identities. Nullable, because rows created under the
-- previous scheme predate it and are adopted on first sign-in (see below).
alter table app.users
  add column if not exists auth_user_id uuid;

-- One Supabase account maps to at most one app user. Partial, so the many
-- not-yet-adopted legacy rows do not collide with one another on null.
create unique index if not exists users_auth_user_id_key
  on app.users (auth_user_id)
  where auth_user_id is not null;

comment on column app.users.auth_user_id is
  'auth.users.id in Supabase Auth. Null on rows created before 0011; those are '
  'adopted by confirmed-email match on first sign-in. No foreign key: the auth '
  'schema is owned by Supabase and its lifecycle is not ours to cascade.';

-- No FK to auth.users on purpose. A hard reference would make every local
-- restore and every `supabase db reset` depend on the auth schema being
-- populated in the same order, and would let a Supabase-side delete cascade
-- into workspace data that other members still need. Account deletion is a
-- deliberate, audited path (§21), not a cascade.

-- ---------------------------------------------------------------------------
-- Superseded tables
-- ---------------------------------------------------------------------------
-- app.user_credentials, app.auth_sessions and app.auth_tokens are no longer
-- written or read: Supabase holds the password hash, the session and the
-- single-use tokens respectively.
--
-- They are kept, not dropped. Dropping them in the same migration that stops
-- using them makes the change irreversible the moment it ships, and the rows
-- in them are the only record of who had an account before the cutover. Drop
-- them in a later migration once sign-in has been proven in production.
comment on table app.user_credentials is
  'SUPERSEDED by Supabase Auth in 0011. No longer read or written. Retained '
  'for rollback and for the record of pre-cutover accounts; drop once sign-in '
  'is proven in production.';
comment on table app.auth_sessions is
  'SUPERSEDED by Supabase Auth in 0011. Sessions and their refresh now live in '
  'Supabase. Retained for rollback.';
comment on table app.auth_tokens is
  'SUPERSEDED by Supabase Auth in 0011. Email confirmation and password reset '
  'are issued by Supabase. Retained for rollback.';
