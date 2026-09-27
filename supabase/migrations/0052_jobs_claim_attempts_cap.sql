-- 0052_jobs_claim_attempts_cap.sql
-- A claim no longer revives a job whose attempts are spent. §17.4
--
-- max_attempts was enforced only in jobs.fail. A job whose process is killed
-- (the function's duration limit, running out of memory) never reaches it, and
-- jobs.claim took it back after every lease, counting another attempt each
-- time without limit: a poison job, re-run every five minutes forever, taking
-- a worker down each time.
--
-- Now a job whose lease expired on its last attempt goes to jobs.dead with
-- last_error 'exceeded max_attempts (lease expired)', followed by the last
-- error jobs.fail recorded, if any; the same claim then takes the next job.
-- Only a lease-expired job is buried. An unlocked one with its attempts spent
-- (replayDeadLetter over a key still queued) keeps its one more run, as
-- before, and jobs.fail dead-letters it if that run fails.
--
-- Everything else is 0006's: the signature and default, run_at ordering,
-- `for update skip locked`, and the returned row. CREATE OR REPLACE resets a
-- function's settings, so the search_path 0010 pinned is restated here.
--
-- A job buried here never reaches the runner's dead-letter handling (the
-- session's failure code). Stuck sessions are the session sweep's to fail
-- (DWELL, sessions.ts), and wiss_dead_letters counts these like any other.

create or replace function jobs.claim(q text, worker text, lease_seconds int default 300)
returns setof jobs.queue
language sql volatile
set search_path = jobs, pg_catalog
as $fn$
  with exhausted as (
    delete from jobs.queue
     where id in (
       select id from jobs.queue
        where queue = q
          and run_at <= now()
          and locked_by is not null
          and locked_at < now() - make_interval(secs => lease_seconds)
          and attempts >= max_attempts
        for update skip locked)
    returning *
  ), buried as (
    insert into jobs.dead (id, queue, payload, idempotency_key, attempts, last_error, created_at)
    select id, queue, payload, idempotency_key, attempts,
           left('exceeded max_attempts (lease expired)' || coalesce('; last error: ' || last_error, ''), 2000),
           created_at
      from exhausted
    on conflict (id) do nothing
  )
  -- The CTEs above run to completion whether or not this reads them. It sees
  -- the same snapshot, so its predicate leaves the rows they bury alone.
  update jobs.queue
     set locked_by = worker, locked_at = now(), attempts = attempts + 1
   where id = (
     select id from jobs.queue
      where queue = q
        and run_at <= now()
        and (locked_by is null
             or (locked_at < now() - make_interval(secs => lease_seconds) and attempts < max_attempts))
      order by run_at
      limit 1
      for update skip locked)
  returning *
$fn$;
