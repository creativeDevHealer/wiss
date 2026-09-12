-- 0023_pipeline_schedules.sql
-- Schedules for the capture pipeline. §17.5
--
-- capture.scan moves from 60 s to 30 s. The provider's webhooks are the fast
-- path; this poll is the fallback that still has to meet FR-CAP-012 ("report
-- join status within 30 seconds") when a webhook is lost. It is an upper bound
-- on a scan that reads a handful of rows — cheap at this cadence.
--
-- vocabulary.harvest turns corrected transcripts into vocabulary suggestions
-- (FR-ASR-006) hourly.

update jobs.schedules set interval_seconds = 30
 where name = 'capture.scan' and interval_seconds = 60;

insert into jobs.schedules (name, queue, interval_seconds, next_run_at) values
  ('vocabulary.harvest', 'maintenance.vocabulary_harvest', 3600, now())
on conflict (name) do nothing;
