-- 0048_summary_run_detail.sql
-- Why a summary run failed, in the run's own row.
--
-- A run that ends in llm_invalid_output carried only that code; the validator's
-- sentence — which claim, which check — went to the process log and was gone
-- with the invocation. Two sales-template runs on a real meeting failed that
-- way on 21 September 2026 with nothing to read afterwards. The detail is the
-- validator's own message: never the model's output, never the transcript.
alter table app.summary_runs add column if not exists error_detail text;
