-- 0006_jobs.sql
-- Background job queue. §17
-- Postgres-backed, claimed with `for update skip locked`, which gives safe
-- concurrent consumption without external coordination. [ADR-06]

create table if not exists jobs.queue (
  id                bigserial primary key,
  queue             text not null,
  payload           jsonb not null,
  idempotency_key   text not null,
  run_at            timestamptz not null default now(),
  attempts          int not null default 0,
  max_attempts      int not null default 5,
  locked_by         text,
  locked_at         timestamptz,
  last_error        text,
  created_at        timestamptz not null default now(),
  unique (queue, idempotency_key)
);

create index if not exists queue_ready_idx on jobs.queue (queue, run_at) where locked_by is null;
create index if not exists queue_stuck_idx on jobs.queue (locked_at) where locked_by is not null;

-- A job exhausting max_attempts moves here with its final error and full
-- payload. Dead letters are alerted on, inspectable, and individually
-- replayable after a fix. A dead letter that never reaches a user-visible
-- failure state is a bug in the handler, not an acceptable outcome. §17.4
create table if not exists jobs.dead (
  id                bigint primary key,
  queue             text not null,
  payload           jsonb not null,
  idempotency_key   text not null,
  attempts          int not null,
  last_error        text,
  created_at        timestamptz not null,
  died_at           timestamptz not null default now(),
  replayed_at       timestamptz
);

-- Claim one job. Ordering by run_at with skip locked means N workers never
-- contend for the same row and a slow handler cannot block the queue behind it.
create or replace function jobs.claim(q text, worker text, lease_seconds int default 300)
returns setof jobs.queue
language sql volatile as $fn$
  update jobs.queue
     set locked_by = worker, locked_at = now(), attempts = attempts + 1
   where id = (
     select id from jobs.queue
      where queue = q
        and run_at <= now()
        and (locked_by is null or locked_at < now() - make_interval(secs => lease_seconds))
      order by run_at
      limit 1
      for update skip locked)
  returning *
$fn$;

create or replace function jobs.complete(job_id bigint)
returns void language sql volatile as $fn$
  delete from jobs.queue where id = job_id
$fn$;

-- Reschedule with backoff, or dead-letter once max_attempts is spent.
create or replace function jobs.fail(job_id bigint, err text, backoff_seconds int)
returns boolean language plpgsql volatile as $fn$
declare
  j jobs.queue;
begin
  select * into j from jobs.queue where id = job_id for update;
  if not found then return false; end if;

  if j.attempts >= j.max_attempts then
    insert into jobs.dead (id, queue, payload, idempotency_key, attempts, last_error, created_at)
    values (j.id, j.queue, j.payload, j.idempotency_key, j.attempts, err, j.created_at)
    on conflict (id) do nothing;
    delete from jobs.queue where id = job_id;
    return true;                      -- dead-lettered
  end if;

  update jobs.queue
     set locked_by = null,
         locked_at = null,
         last_error = err,
         run_at = now() + make_interval(secs => backoff_seconds)
   where id = job_id;
  return false;                       -- retrying
end $fn$;

-- Cron-style schedules for §17.5, so the cadence lives with the queue rather
-- than in a platform-specific scheduler config.
create table if not exists jobs.schedules (
  name              text primary key,
  queue             text not null,
  payload           jsonb not null default '{}',
  interval_seconds  int not null,
  last_run_at       timestamptz,
  next_run_at       timestamptz not null default now(),
  enabled           boolean not null default true
);

insert into jobs.schedules (name, queue, interval_seconds) values
  ('calendar.sync',      'maintenance.calendar_sync',    300),
  ('capture.scan',       'maintenance.capture_scan',      60),
  ('session.sweep',      'maintenance.session_sweep',     60),
  ('quota.rollover',     'maintenance.quota_rollover',  3600),
  ('retention.sweep',    'maintenance.retention_sweep', 86400),
  ('purge.run',          'maintenance.purge',           86400),
  ('billing.reconcile',  'maintenance.billing_reconcile', 86400),
  ('integration.health', 'maintenance.integration_health', 3600),
  ('partitions.ensure',  'maintenance.partitions',      86400)
on conflict (name) do nothing;
