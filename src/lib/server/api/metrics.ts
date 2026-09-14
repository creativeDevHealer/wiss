import "server-only";
import { NextResponse } from "next/server";
import { withService } from "../db";
import { cronGuard } from "../http";
import { renderRequestMetrics } from "../metrics";
import { errorFields, log } from "../log";

/**
 * GET /metrics — Prometheus text. §19.2, §19.3.
 *
 * Bearer CRON_SECRET, like /jobs/run: metrics disclose volumes and failure
 * rates, which are nobody's business but the operator's.
 *
 * Every §19.2 indicator is here, and every §19.3 alert condition has a series
 * to fire on (ops/alerts.yml holds the rules):
 *
 *   SLI                      series                                        source
 *   capture success          wiss_capture_success_ratio{window}            sessions
 *   join punctuality         wiss_join_punctuality_ratio                   sessions
 *   pipeline latency p95     wiss_pipeline_latency_p95_seconds             sessions
 *   transcription ratio p95  wiss_transcription_ratio_p95                  sli_samples (asr.batch jobs)
 *   assistant latency p95    wiss_assistant_latency_p95_ms                 suggestions.latency_ms
 *   delivery success         wiss_delivery_success_ratio                   deliveries
 *   API latency p95          wiss_api_read_latency_p95_ms                  this process
 *   availability (capture)   wiss_capture_availability_ratio               this process
 *
 * The database indicators are computed on each scrape rather than counted in
 * memory, so every instance agrees and a restart loses nothing. A value is NaN
 * when there was nothing to measure in the window — which an alert rule can
 * tell apart from 0.
 */
export async function GET_metrics(request: Request): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;

  let body = renderRequestMetrics();
  try {
    body += await databaseMetrics();
  } catch (err) {
    // The in-process half is still worth serving; the missing half is itself a signal.
    log.error("metrics: database indicators unavailable", { err: errorFields(err) });
    body += gauge("wiss_metrics_database_up", "Whether the database indicators could be computed.", 0);
  }

  return new NextResponse(body, {
    status: 200,
    headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
  });
}

interface Sli {
  capture_success_24h: number | null;
  capture_success_30m: number | null;
  join_punctuality_ratio: number | null;
  pipeline_p95_seconds: number | null;
  transcription_ratio_p95: number | null;
  assistant_latency_p95_ms: number | null;
  delivery_success_ratio: number | null;
  stuck_sessions: number;
  dead_letters: number;
  missed_dispatches: number;
  ingest_failures: number;
  schema_failure_ratio: number | null;
  citation_failure_ratio: number | null;
  llm_invalid_output_ratio: number | null;
  null_price_served_1h: number;
  plans_without_price: number;
  api_role_bypasses_rls: number;
  api_readable_tables_without_rls: number;
}

const CAPTURED = `(s.media_key is not null or s.canonical_key is not null
                   or s.status in ('captured','transcribing','transcribed','summarising','ready'))`;

async function databaseMetrics(): Promise<string> {
  // tenancy: exempt — platform-wide aggregates by definition; only numbers leave.
  const { sli, queues } = await withService(async (db) => {
    const sli = await db.one<Sli>(
      `select
         -- §19.2 capture success: bot sessions that reached captured ÷ those whose
         -- capture attempt has concluded. In-flight and user-cancelled ones are
         -- neither; a failure after capture (ASR, LLM) still counts as captured.
         (select (count(*) filter (where ${CAPTURED}))::float8
                 / nullif(count(*) filter (where ${CAPTURED}
                           or (s.status = 'failed' and coalesce(s.failure_code, '') <> 'cancelled_by_user')), 0)
            from app.sessions s
           where s.source = 'bot' and s.created_at > now() - interval '24 hours') as capture_success_24h,
         (select (count(*) filter (where ${CAPTURED}))::float8
                 / nullif(count(*) filter (where ${CAPTURED}
                           or (s.status = 'failed' and coalesce(s.failure_code, '') <> 'cancelled_by_user')), 0)
            from app.sessions s
           where s.source = 'bot' and s.status_changed_at > now() - interval '30 minutes') as capture_success_30m,
         (select (count(*) filter (where s.started_at <= s.scheduled_at + interval '1 minute'))::float8
                 / nullif(count(*), 0)
            from app.sessions s
           where s.source = 'bot' and s.started_at is not null
             and s.scheduled_at > now() - interval '7 days') as join_punctuality_ratio,
         (select percentile_cont(0.95) within group (
                   order by extract(epoch from s.status_changed_at - s.ended_at)::float8)
            from app.sessions s
           where s.status = 'ready' and s.ended_at is not null
             and s.status_changed_at > now() - interval '24 hours') as pipeline_p95_seconds,
         (select percentile_cont(0.95) within group (order by x.value)
            from app.sli_samples x
           where x.metric = 'transcription_ratio' and x.recorded_at > now() - interval '24 hours') as transcription_ratio_p95,
         (select percentile_cont(0.95) within group (order by v)
            from (select g.latency_ms::float8 as v from app.suggestions g
                   where g.latency_ms is not null and g.shown_at > now() - interval '24 hours'
                  union all
                  select x.value from app.sli_samples x
                   where x.metric = 'assistant_latency_ms' and x.recorded_at > now() - interval '24 hours') l
         ) as assistant_latency_p95_ms,
         (select (count(*) filter (where d.status in ('sent','delivered')))::float8
                 / nullif(count(*) filter (where d.status in ('sent','delivered','failed')), 0)
            from app.deliveries d
           where d.created_at > now() - interval '24 hours') as delivery_success_ratio,
         (select count(*)::int from app.sessions s
           where s.deleted_at is null
             and s.status in ('captured','transcribing','transcribed','summarising')
             and s.status_changed_at < now() - interval '1 hour') as stuck_sessions,
         (select count(*)::int from jobs.dead j where j.replayed_at is null) as dead_letters,
         -- §19.3 missed dispatch: an event with join intent passed its start with no session.
         -- Only one Wiss knew about in time: the past the sync imports is not a miss (0046).
         (select count(*)::int from app.calendar_events e
           where e.join_intent and e.join_cancelled_at is null and e.dispatched_session_id is null
             and e.hidden_at is null and e.start_known_at <= e.starts_at + interval '5 minutes'
             and e.starts_at < now() - interval '2 minutes'
             and e.starts_at > now() - interval '24 hours') as missed_dispatches,
         -- §19.3 ingest failure: the durability boundary gave up, or a capture is stuck before it.
         ((select count(*)::int from jobs.dead j
            where j.queue = 'ingest.finalise' and j.replayed_at is null
              and j.died_at > now() - interval '24 hours')
          + (select count(*)::int from app.sessions s
              where s.deleted_at is null and s.status = 'captured'
                and s.status_changed_at < now() - interval '30 minutes')) as ingest_failures,
         (select avg(x.value) from app.sli_samples x
           where x.metric = 'schema_validation_failure' and x.recorded_at > now() - interval '1 hour') as schema_failure_ratio,
         (select avg(x.value) from app.sli_samples x
           where x.metric = 'citation_validation_failure' and x.recorded_at > now() - interval '1 hour') as citation_failure_ratio,
         (select (count(*) filter (where s.status = 'failed' and s.failure_code = 'llm_invalid_output'))::float8
                 / nullif(count(*) filter (where s.status = 'ready'
                           or (s.status = 'failed' and s.failure_code in ('llm_invalid_output','llm_failed'))), 0)
            from app.sessions s
           where s.status_changed_at > now() - interval '24 hours') as llm_invalid_output_ratio,
         (select count(*)::int from app.sli_samples x
           where x.metric = 'null_price_served' and x.recorded_at > now() - interval '1 hour') as null_price_served_1h,
         -- FR-BIL-011: a public, purchasable plan without a price.
         (select count(*)::int from app.plans p
           where p.is_public and p.code not in ('free','trial') and p.monthly_price_cents is null) as plans_without_price,
         -- §19.3 RLS bypass in API path, as a runtime assertion on the database itself:
         -- the API role must not bypass RLS, and must not be able to read any
         -- table that has no policies.
         (select coalesce(max(r.rolbypassrls::int), 1) from pg_roles r where r.rolname = 'wiss_api') as api_role_bypasses_rls,
         (select count(*)::int
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'app' and c.relkind in ('r','p') and not c.relrowsecurity
             and exists (select 1 from pg_roles r where r.rolname = 'wiss_api')
             and has_table_privilege('wiss_api', c.oid, 'SELECT')) as api_readable_tables_without_rls`,
    );
    const queues = await db.query<{ queue: string; ready: number; running: number; oldest_ready_seconds: number | null }>(
      `select queue,
              count(*) filter (where locked_by is null and run_at <= now())::int as ready,
              count(*) filter (where locked_by is not null)::int as running,
              extract(epoch from now() - min(run_at) filter (where locked_by is null and run_at <= now()))::float8
                as oldest_ready_seconds
         from jobs.queue group by queue order by queue`,
    );
    return { sli, queues: queues.rows };
  });

  let out = "";
  out += gauge("wiss_metrics_database_up", "Whether the database indicators could be computed.", 1);
  out += labelled(
    "wiss_capture_success_ratio",
    "Bot sessions reaching captured ÷ capture attempts concluded (§19.2 objective 98%).",
    [
      ['window="24h"', sli.capture_success_24h],
      ['window="30m"', sli.capture_success_30m],
    ],
  );
  out += gauge("wiss_join_punctuality_ratio", "Bots in the call by the scheduled start, last 7 days (objective 95%).", sli.join_punctuality_ratio);
  out += gauge("wiss_pipeline_latency_p95_seconds", "Session end to ready, p95, last 24h (objective 600 s).", sli.pipeline_p95_seconds);
  out += gauge("wiss_transcription_ratio_p95", "ASR wall time ÷ media duration, p95, last 24h (objective 0.15).", sli.transcription_ratio_p95);
  out += gauge("wiss_assistant_latency_p95_ms", "Final utterance to suggestion, p95, last 24h (objective 3000 ms).", sli.assistant_latency_p95_ms);
  out += gauge("wiss_delivery_success_ratio", "Summaries delivered ÷ attempted, last 24h (objective 99%).", sli.delivery_success_ratio);
  out += gauge("wiss_stuck_sessions", "Sessions in a pipeline state for over an hour.", sli.stuck_sessions);
  out += gauge("wiss_dead_letters", "Dead-lettered jobs not yet replayed.", sli.dead_letters);
  out += gauge("wiss_missed_dispatches", "Calendar events with join intent past their start and no session, last 24h.", sli.missed_dispatches);
  out += gauge("wiss_ingest_failures", "Ingest dead letters (24h) plus captures stuck before ingest over 30 min.", sli.ingest_failures);
  out += gauge("wiss_schema_validation_failure_ratio", "§10.2 step 1 failures ÷ generations, last hour.", sli.schema_failure_ratio);
  out += gauge("wiss_citation_validation_failure_ratio", "§10.2 steps 2–3 failures ÷ generations, last hour.", sli.citation_failure_ratio);
  out += gauge("wiss_llm_invalid_output_ratio", "Summaries failed with llm_invalid_output ÷ summaries concluded, last 24h.", sli.llm_invalid_output_ratio);
  out += gauge("wiss_null_price_served_1h", "Plans served without a price in the last hour (FR-BIL-011).", sli.null_price_served_1h);
  out += gauge("wiss_plans_without_price", "Public purchasable plans with no monthly price.", sli.plans_without_price);
  out += gauge("wiss_api_role_bypasses_rls", "1 if the API role can bypass row-level security. Must be 0.", sli.api_role_bypasses_rls);
  out += gauge(
    "wiss_api_readable_tables_without_rls",
    "Tables in app the API role can read that have no row-level security. Must be 0.",
    sli.api_readable_tables_without_rls,
  );
  out += labelled(
    "wiss_queue_ready_jobs",
    "Jobs due and unclaimed, by queue.",
    queues.map((q) => [`queue="${esc(q.queue)}"`, q.ready] as [string, number]),
  );
  out += labelled(
    "wiss_queue_running_jobs",
    "Jobs claimed by a worker, by queue.",
    queues.map((q) => [`queue="${esc(q.queue)}"`, q.running] as [string, number]),
  );
  out += labelled(
    "wiss_queue_oldest_ready_seconds",
    "Age of the oldest due, unclaimed job, by queue.",
    queues.map((q) => [`queue="${esc(q.queue)}"`, q.oldest_ready_seconds ?? 0] as [string, number]),
  );
  return out;
}

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const fmt = (v: number | null) => (v === null || v === undefined || Number.isNaN(v) ? "NaN" : String(v));

function gauge(name: string, help: string, value: number | null): string {
  return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${fmt(value)}\n`;
}

function labelled(name: string, help: string, series: [string, number | null][]): string {
  let out = `# HELP ${name} ${help}\n# TYPE ${name} gauge\n`;
  for (const [labels, value] of series) out += `${name}{${labels}} ${fmt(value)}\n`;
  return out;
}
