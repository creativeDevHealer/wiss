-- 0010_search_path.sql
-- Pins the search_path of every function this codebase defines.
--
-- app.ulid() calls gen_random_bytes(), which pgcrypto installs into the
-- `extensions` schema on Supabase rather than into public. Under the owner role
-- that schema is on the search_path and the call resolved; under `wiss_api` --
-- the role every API transaction assumes (§5.3) -- it was not, so every insert
-- that defaulted its primary key failed with
-- "function gen_random_bytes(integer) does not exist".
--
-- Pinning the path on the function rather than widening the role's is the
-- correct fix twice over: it is immune to a caller's search_path, and a
-- SECURITY DEFINER function with a caller-controlled search_path is a
-- privilege-escalation primitive. §20.
--
-- `pg_catalog` is listed explicitly so the built-ins cannot be shadowed either.

alter function app.ulid() set search_path = extensions, public, pg_catalog;

alter function app.quota_balance(char, char) set search_path = app, pg_catalog;
alter function app.quota_period(timestamptz) set search_path = app, pg_catalog;
alter function app.plan_seat_limit(text) set search_path = app, pg_catalog;
alter function app.ensure_month_partition(regclass, date) set search_path = app, pg_catalog;
alter function app.search_embeddings(char, char[], vector, int)
  set search_path = app, public, pg_catalog;
alter function app.current_user_id() set search_path = app, pg_catalog;
alter function app.readable_session_ids() set search_path = app, pg_catalog;

-- The queue functions run as the owner from the worker pool, but pinning them
-- costs nothing and removes the same class of surprise.
alter function jobs.claim(text, text, int) set search_path = jobs, pg_catalog;
alter function jobs.complete(bigint) set search_path = jobs, pg_catalog;
alter function jobs.fail(bigint, text, int) set search_path = jobs, pg_catalog;

-- wiss_api needs to resolve the vector and trigram operators used by retrieval,
-- and citext for the email columns. All three are in public.
grant usage on schema public to wiss_api;
grant usage on schema extensions to wiss_api;
grant execute on function extensions.gen_random_bytes(integer) to wiss_api;
