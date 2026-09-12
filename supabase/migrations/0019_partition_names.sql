-- 0019_partition_names.sql
-- Fixes monthly partition creation. §4.3
--
-- ensure_month_partition named the partition from split_part(tbl::text, '.', 2).
-- It runs with search_path = app, and under that path a regclass prints without
-- its schema ("utterances", not "app.utterances"), so the split returned '' and
-- every run tried to create a partition called "_YYYYMM" — which collides with
-- the real one and fails. The maintenance.partitions job had dead-lettered on
-- every run since it was scheduled; the only reason nothing broke is that the
-- migrations had created partitions through October. November would have had
-- nowhere to put a transcript line or an audit entry.
--
-- The name now comes from pg_class, which does not depend on search_path, and
-- both sides of the statement are schema-qualified.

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
begin
  select c.relname, n.nspname into base, nsp
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.oid = tbl;
  execute format(
    'create table if not exists %I.%I partition of %I.%I for values from (%L) to (%L)',
    nsp, format('%s_%s', base, to_char(start_ts, 'YYYYMM')), nsp, base, start_ts, end_ts);
end
$fn$;

-- Catch up now instead of waiting for the next scheduled run: this month and
-- the two after it, as the job keeps them.
select app.ensure_month_partition(t::regclass, (now() + make_interval(months => m))::date)
  from unnest(array['app.utterances', 'app.audit_log']) as t, generate_series(0, 2) as m;
