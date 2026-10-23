-- 20261023210000_integration_sync_attempt.sql
-- [pipeline] Sync fairness without lying to the screen.
--
-- The calendar sweep takes the 25 integrations synced longest ago. A failed
-- sync must also rotate to the back of that queue, or 25 permanently-failing
-- integrations occupy every tick and starve everyone behind them — but
-- last_sync_at is what the product shows as "last successful sync", so
-- advancing it on failure would be a lie. The ATTEMPT gets its own column;
-- success keeps setting both.
--
-- The worker probes for this column and falls back to the old ordering until
-- the migration runs, so deploy order is free.
--
-- NOTE [launch]: prepared as a FILE ONLY — not applied anywhere by the task
-- that wrote it. Apply with the ordinary `npm run migrate` when approved.

alter table app.integrations
  add column if not exists last_sync_attempt_at timestamptz;

comment on column app.integrations.last_sync_attempt_at is
  'When a sync last STARTED finishing (success or failure), for sweep rotation. '
  'last_sync_at remains the last successful sync, which the product shows.';
