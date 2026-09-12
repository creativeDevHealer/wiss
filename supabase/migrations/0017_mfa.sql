-- 0017_mfa.sql
-- Two-step verification (TOTP through Supabase Auth). §20, NFR-032.
--
-- Supabase holds the factors and stamps each access token with its assurance
-- level (aal1 after a password or Google, aal2 after a code). What it does not
-- do is refuse an aal1 token from an account that has a factor — that policy is
-- the application's. This flag is how the API knows, inside the one query that
-- already resolves every request's principal, that an aal1 token is not enough
-- for this account.
--
-- Written only after Supabase confirms a factor was verified or removed.

alter table app.users add column if not exists mfa_enabled boolean not null default false;
