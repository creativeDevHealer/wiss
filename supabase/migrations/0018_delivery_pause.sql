-- 0018_delivery_pause.sql
-- A per-workspace hold on outbound summaries. §24, "summary sent to the wrong
-- recipients": suppress further sends for that workspace while the incident is
-- investigated. Set and cleared with `scripts/ops.mjs pause-deliveries` /
-- `resume-deliveries`; the delivery workers read it before every send.

alter table app.workspaces add column if not exists deliveries_paused_at timestamptz;
alter table app.workspaces add column if not exists deliveries_paused_reason text;
