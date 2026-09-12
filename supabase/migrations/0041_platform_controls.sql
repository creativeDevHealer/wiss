-- 0041_platform_controls.sql                                             [ops]
--
-- Platform controls that every request path depends on:
--
--   1. A shared rate limiter (NFR-035, §20.2). The previous limiter lived in
--      one process's memory, so N instances admitted N times the limit and a
--      deploy reset every window. Counters now live here, one row per
--      (bucket, subject, window), incremented by a single atomic upsert.
--   2. Idempotency-Key hardening (§16.1). Keys are scoped to the user rather
--      than to (user, endpoint) so a key replayed against a different request
--      is detected, expiry is enforced at claim time, and the table moves under
--      row-level security so the API path no longer needs the service pool.
--   3. Per-workspace feature flags (§22.3).
--   4. Durable SLI samples (§19.2) for the indicators that are measured in a
--      worker or a request rather than derivable from existing tables.
--   5. Partitions stop inheriting the API role's table grants — see below.
--   6. The hourly housekeeping schedule (§16.1, §21.1).
--
-- Forward-only and idempotent: every statement can run twice.

-- ---------------------------------------------------------------------------
-- 1. Rate limits
-- ---------------------------------------------------------------------------
-- Not tenant content: subjects are opaque strings ('u:<ulid>', 'w:<ulid>',
-- 'ip:<address>', 'e:<sha256 of an email>'), never an email in clear. The API
-- role gets no access; the limiter runs on the service pool (http.ts says why).
create table if not exists app.rate_limits (
  bucket        text        not null,
  subject       text        not null,
  window_start  timestamptz not null,
  hits          int         not null default 0,
  primary key (bucket, subject, window_start)
);
create index if not exists rate_limits_window_idx on app.rate_limits (window_start);
revoke all on app.rate_limits from wiss_api;

-- Counts one hit against every subject in one statement and returns, for each,
-- the hits in the current fixed window and in the one before it. The caller
-- turns the pair into a sliding-window estimate (http.ts, slidingEstimate), which
-- removes the double-burst a plain fixed window allows at its boundary.
create or replace function app.rate_limit_hit(p_bucket text, p_subjects text[], p_window_seconds int)
returns table (subject text, current_hits int, previous_hits int, window_start timestamptz)
language sql
volatile
set search_path = app, pg_catalog
as $fn$
  with w as (
    select to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds) as start
  ),
  hit as (
    insert into app.rate_limits as r (bucket, subject, window_start, hits)
    select p_bucket, s.subject, w.start, 1
      from (select distinct unnest(p_subjects) as subject) s, w
    on conflict (bucket, subject, window_start) do update set hits = r.hits + 1
    returning r.subject, r.hits, r.window_start
  )
  select h.subject, h.hits, coalesce(p.hits, 0), h.window_start
    from hit h
    left join app.rate_limits p
      on p.bucket = p_bucket
     and p.subject = h.subject
     and p.window_start = h.window_start - make_interval(secs => p_window_seconds)
$fn$;
revoke all on function app.rate_limit_hit(text, text[], int) from wiss_api;

-- ---------------------------------------------------------------------------
-- 2. Idempotency keys
-- ---------------------------------------------------------------------------
-- A key is one request, for one user, for 24 hours (§16.1). Keying the row by
-- (key, user, endpoint) let the same key be reused on another endpoint as a
-- brand-new request, which is exactly the client bug the mismatch error exists
-- to surface. Collapse any such pairs (keep the newest) before the unique index.
delete from app.idempotency_keys a
 using app.idempotency_keys b
 where a.user_id = b.user_id
   and a.key = b.key
   and (a.created_at < b.created_at or (a.created_at = b.created_at and a.ctid < b.ctid));
delete from app.idempotency_keys where expires_at <= now();
create unique index if not exists idempotency_user_key_uidx on app.idempotency_keys (user_id, key);

-- Under RLS: a user sees and writes only their own keys. The replay cache is
-- then reachable from withUser, and the service pool leaves this API path.
alter table app.idempotency_keys enable row level security;
alter table app.idempotency_keys force row level security;
drop policy if exists idempotency_keys_own on app.idempotency_keys;
create policy idempotency_keys_own on app.idempotency_keys for all
  using (user_id = app.current_user_id())
  with check (user_id = app.current_user_id());

-- Claims a key for the current user in one round trip (security invoker, so the
-- policy above applies to every statement inside).
--
--   * an expired row is removed first — expiry is enforced here, not merely swept;
--   * a fresh claim inserts and returns claimed = true;
--   * an in-flight claim older than the lease (its process died) is taken over,
--     but only by the identical request;
--   * otherwise the stored row is returned for the caller to replay or reject.
create or replace function app.idempotency_claim(
  p_key           text,
  p_endpoint      text,
  p_hash          text,
  p_ttl_seconds   int,
  p_lease_seconds int
)
returns table (claimed boolean, endpoint text, request_hash text, status_code int, response_body jsonb)
language plpgsql
volatile
set search_path = app, pg_catalog
as $fn$
#variable_conflict use_column
declare
  uid      char(26) := app.current_user_id();
  existing app.idempotency_keys;
begin
  if uid is null then
    raise exception 'idempotency_claim requires app.user_id';
  end if;

  delete from app.idempotency_keys k
   where k.user_id = uid and k.key = p_key and k.expires_at <= now();

  insert into app.idempotency_keys (key, user_id, endpoint, request_hash, expires_at)
  values (p_key, uid, p_endpoint, p_hash, now() + make_interval(secs => p_ttl_seconds))
  on conflict (user_id, key) do nothing;
  if found then
    return query select true, p_endpoint, p_hash, null::int, null::jsonb;
    return;
  end if;

  select * into existing
    from app.idempotency_keys k
   where k.user_id = uid and k.key = p_key
   for update;

  if existing.status_code is null
     and existing.endpoint = p_endpoint
     and existing.request_hash = p_hash
     and existing.created_at < now() - make_interval(secs => p_lease_seconds) then
    update app.idempotency_keys k
       set created_at = now()
     where k.user_id = uid and k.key = p_key;
    return query select true, p_endpoint, p_hash, null::int, null::jsonb;
    return;
  end if;

  return query
    select false, existing.endpoint, existing.request_hash, existing.status_code, existing.response_body;
end
$fn$;
grant execute on function app.idempotency_claim(text, text, text, int, int) to wiss_api;

-- ---------------------------------------------------------------------------
-- 3. Feature flags (§22.3)
-- ---------------------------------------------------------------------------
-- Absence of a row means "the default" (flags.ts: registry default, overridable
-- deployment-wide by FEATURE_FLAGS). Members read their workspace's flags;
-- only operators write them (scripts/ops.mjs, service credential).
create table if not exists app.feature_flags (
  workspace_id  char(26)    not null references app.workspaces(id) on delete cascade,
  flag          text        not null,
  enabled       boolean     not null,
  note          text,
  updated_by    text,
  updated_at    timestamptz not null default now(),
  primary key (workspace_id, flag),
  constraint feature_flag_name check (flag ~ '^[a-z][a-z0-9_.]{1,62}$')
);
alter table app.feature_flags enable row level security;
alter table app.feature_flags force row level security;
drop policy if exists feature_flags_read on app.feature_flags;
create policy feature_flags_read on app.feature_flags for select
  using (workspace_id in (select app.member_workspaces()));
revoke all on app.feature_flags from wiss_api;
grant select on app.feature_flags to wiss_api;

-- ---------------------------------------------------------------------------
-- 4. SLI samples (§19.2)
-- ---------------------------------------------------------------------------
-- Numbers only — a metric name, a value, and the ids needed to slice by
-- tenant. Never content. Swept after 35 days by maintenance.housekeeping.
create table if not exists app.sli_samples (
  id            bigserial   primary key,
  metric        text        not null,
  value         double precision not null,
  workspace_id  char(26),
  session_id    char(26),
  recorded_at   timestamptz not null default now()
);
create index if not exists sli_samples_metric_idx on app.sli_samples (metric, recorded_at desc);
revoke all on app.sli_samples from wiss_api;
revoke all on sequence app.sli_samples_id_seq from wiss_api;

-- ---------------------------------------------------------------------------
-- 5. Partitions do not carry the API role's grants
-- ---------------------------------------------------------------------------
-- 0007's default privileges grant wiss_api full rights on every new table in
-- `app` — and a monthly partition is a new table. A partition has no policies
-- of its own (they live on the parent), so `select * from app.utterances_202609`
-- as wiss_api would have read every tenant's transcript lines. Nothing queries
-- a partition by name today; this closes the door before something does.
-- Access through the parent is unaffected: Postgres checks privileges on the
-- partitioned table only.
do $$
declare r record;
begin
  for r in
    select n.nspname, c.relname
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_namespace n on n.oid = c.relnamespace
     where i.inhparent in ('app.utterances'::regclass, 'app.audit_log'::regclass)
  loop
    execute format('revoke all on table %I.%I from wiss_api', r.nspname, r.relname);
  end loop;
end $$;

-- Same function as 0019, plus the revoke for every partition it creates.
create or replace function app.ensure_month_partition(tbl regclass, month date)
returns void
language plpgsql
set search_path = app, pg_catalog
as $fn$
declare
  start_ts date := date_trunc('month', month)::date;
  end_ts   date := (date_trunc('month', month) + interval '1 month')::date;
  base     text;
  nsp      text;
  part     text;
begin
  select c.relname, n.nspname into base, nsp
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.oid = tbl;
  part := format('%s_%s', base, to_char(start_ts, 'YYYYMM'));
  execute format(
    'create table if not exists %I.%I partition of %I.%I for values from (%L) to (%L)',
    nsp, part, nsp, base, start_ts, end_ts);
  if exists (select 1 from pg_roles where rolname = 'wiss_api') then
    execute format('revoke all on table %I.%I from wiss_api', nsp, part);
  end if;
end
$fn$;

-- The migration ledger is operator state, not something a request reads.
do $$
begin
  if to_regclass('app.schema_migrations') is not null then
    revoke all on app.schema_migrations from wiss_api;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Housekeeping schedule (§16.1, §21.1)
-- ---------------------------------------------------------------------------
-- Hourly: expired idempotency keys, spent rate-limit windows, webhook events
-- past 30 days, SLI samples past 35 days. See workers/retention.ts.
insert into jobs.schedules (name, queue, interval_seconds, next_run_at)
values ('housekeeping', 'maintenance.housekeeping', 3600, now())
on conflict (name) do nothing;
