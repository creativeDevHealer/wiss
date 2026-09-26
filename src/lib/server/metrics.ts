import "server-only";
import { SpanStatusCode, context as otelContext, propagation, trace } from "@opentelemetry/api";
import { withService } from "./db";
import { errorFields, log, redactString } from "./log";

/**
 * Metrics and job instrumentation. §19.1–19.3
 *
 * Two kinds of number live in this system, and the split is deliberate:
 *
 *   in-process   request latency, job runs, provider outcomes, validation
 *                results — counters and histograms kept on globalThis, rendered
 *                as Prometheus text. Per process by nature: a fleet scrapes
 *                every instance and sums. `rate()` over them is what the alert
 *                rules in ops/alerts.yml use.
 *
 *   durable      the service-level indicators of §19.2, computed from the
 *                database on each scrape (api/metrics.ts) — so a restart cannot
 *                lose them and every instance reports the same value. Where an
 *                indicator is only observable in a worker or a request (ASR
 *                wall time, a validation failure, a price served null), it is
 *                written to app.sli_samples with `recordSample`.
 *
 * Kept on globalThis so a hot reload in development does not reset them.
 */

const BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 120000];

interface Series {
  count: number;
  sumMs: number;
  buckets: number[];
}

interface Store {
  requests: Map<string, Series>;
  statuses: Map<string, number>;
  jobs: Map<string, Series>;
  counters: Map<string, number>;
  started: number;
}

const holder = globalThis as { __wissMetrics?: Store };
const store: Store = (holder.__wissMetrics ??= {
  requests: new Map(),
  statuses: new Map(),
  jobs: new Map(),
  counters: new Map(),
  started: Date.now(),
});
// A store created by an earlier version of this module lacks the newer maps.
store.jobs ??= new Map();
store.counters ??= new Map();

/**
 * One route, one series. Ids, tokens and storage paths are collapsed — a
 * series per session would be unbounded cardinality, which is how a metrics
 * backend is taken down.
 */
export function routeLabel(path: string): string {
  return (
    path
      .replace(/^\/api\/v1/, "")
      .replace(/\/public\/shares\/[^/]+/, "/public/shares/:token")
      .replace(/\/media\/.*/, "/media/:path")
      .replace(/\/[0-9A-HJKMNP-TV-Z]{26}(?=\/|$)/g, "/:id")
      .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:id")
      .replace(/\/\d+(?=\/|$)/g, "/:n")
      .replace(/\/(google_calendar|zoom|whatsapp|microsoft|teams|outlook)(?=\/|$)/, "/:kind") || "/"
  );
}

function observe(map: Map<string, Series>, key: string, ms: number): void {
  let s = map.get(key);
  if (!s) {
    s = { count: 0, sumMs: 0, buckets: BUCKETS_MS.map(() => 0) };
    map.set(key, s);
  }
  s.count++;
  s.sumMs += ms;
  // Prometheus buckets are cumulative: an observation counts in every bucket
  // whose bound it does not exceed.
  for (let i = 0; i < BUCKETS_MS.length; i++) if (ms <= BUCKETS_MS[i]) s.buckets[i]++;
}

function bump(key: string, by = 1): void {
  store.counters.set(key, (store.counters.get(key) ?? 0) + by);
}

export function recordRequest(method: string, path: string, status: number, ms: number): void {
  const key = `${method} ${routeLabel(path)}`;
  observe(store.requests, key, ms);
  const statusKey = `${key} ${Math.floor(status / 100)}xx`;
  store.statuses.set(statusKey, (store.statuses.get(statusKey) ?? 0) + 1);
}

/**
 * A quantile from a cumulative histogram, interpolating linearly inside the
 * bucket that contains it — the same estimate Prometheus's
 * histogram_quantile() makes. Null with no observations; the top bound when
 * the quantile falls past the last finite bucket.
 */
export function histogramQuantile(cumulative: number[], bounds: number[], count: number, q: number): number | null {
  if (count <= 0) return null;
  const rank = q * count;
  let prevCount = 0;
  let prevBound = 0;
  for (let i = 0; i < bounds.length; i++) {
    if (cumulative[i] >= rank) {
      const inBucket = cumulative[i] - prevCount;
      const fraction = inBucket > 0 ? (rank - prevCount) / inBucket : 0;
      return prevBound + (bounds[i] - prevBound) * fraction;
    }
    prevCount = cumulative[i];
    prevBound = bounds[i];
  }
  return bounds[bounds.length - 1];
}

/** §19.2 "API latency": p95 over read endpoints, this process. */
export function apiReadLatencyP95(): number | null {
  const merged = BUCKETS_MS.map(() => 0);
  let count = 0;
  for (const [key, s] of store.requests) {
    if (!key.startsWith("GET ") || key.includes("/metrics") || key.includes("/health")) continue;
    s.buckets.forEach((n, i) => (merged[i] += n));
    count += s.count;
  }
  return histogramQuantile(merged, BUCKETS_MS, count, 0.95);
}

const CAPTURE_ROUTES = /^(POST) \/sessions\/(dispatch|upload|record|:id\/upload-complete|:id\/live)$/;

/** §19.2 "Availability, capture path" (NFR-025): non-5xx ÷ all responses on the capture endpoints, this process. */
export function captureAvailability(): number | null {
  let total = 0;
  let failed = 0;
  for (const [key, n] of store.statuses) {
    const cls = key.slice(key.lastIndexOf(" ") + 1);
    const route = key.slice(0, key.lastIndexOf(" "));
    if (!CAPTURE_ROUTES.test(route)) continue;
    total += n;
    if (cls === "5xx") failed += n;
  }
  return total ? (total - failed) / total : null;
}

// ---------------------------------------------------------------------------
// Providers, validation, prices — the §19.3 alert inputs.
// ---------------------------------------------------------------------------

/** Which provider a queue's handler calls, so job outcomes double as provider outcomes. */
const QUEUE_PROVIDER: Record<string, string> = {
  "capture.dispatch": "bot",
  "capture.bot_event": "bot",
  "capture.empty_check": "bot",
  "ingest.finalise": "storage",
  "asr.batch": "asr",
  "understand.summarise": "llm",
  "understand.embed": "embeddings",
  "deliver.email": "email",
  "deliver.notification": "email",
  "deliver.whatsapp": "whatsapp",
  "billing.auto_recharge": "psp",
  "maintenance.billing_reconcile": "psp",
  "maintenance.calendar_sync": "calendar",
};

/**
 * One call to an external provider. Adapters may call this directly for a
 * finer grain than the job; the job runner records every job whose queue maps
 * to a provider either way.
 */
export function recordProviderCall(provider: string, ok: boolean): void {
  bump(`provider ${provider} ${ok ? "ok" : "error"}`);
}

/**
 * A §10.2 validation step's outcome for one generation: "schema" (step 1) or
 * "citation" (steps 2–3). Feeds the schema > 2% and citation > 1% alerts.
 */
export function recordValidation(
  kind: "schema" | "citation",
  ok: boolean,
  ctx: { workspaceId?: string | null; sessionId?: string | null } = {},
): void {
  bump(`validation ${kind} ${ok ? "pass" : "fail"}`);
  void recordSample(`${kind}_validation_failure`, ok ? 0 : 1, ctx);
}

/** FR-BIL-011: a plan was about to be shown without a price. Should never happen; pages when it does. */
export function recordNullPrice(planCode: string): void {
  bump(`null_price ${planCode.replace(/[^a-z0-9_-]/gi, "")}`);
  void recordSample("null_price_served", 1);
}

/**
 * Writes a durable SLI sample. Never throws: a metric that fails to record
 * must not fail the work it measures.
 */
export async function recordSample(
  metric: string,
  value: number,
  ctx: { workspaceId?: string | null; sessionId?: string | null } = {},
): Promise<void> {
  if (!Number.isFinite(value)) return;
  try {
    // tenancy: exempt — a metric sample: a number and the ids it describes; wiss_api has no grant on app.sli_samples.
    await withService((db) =>
      db.query("insert into app.sli_samples (metric, value, workspace_id, session_id) values ($1, $2, $3, $4)", [
        metric,
        value,
        ctx.workspaceId ?? null,
        ctx.sessionId ?? null,
      ]),
    );
  } catch (err) {
    log.warn("sli sample not recorded", { metric, err: errorFields(err) });
  }
}

// ---------------------------------------------------------------------------
// Job tracing. §19.1 — "one trace follows a session from dispatch to delivery,
// crossing every worker, with session_id and workspace_id as span attributes".
// ---------------------------------------------------------------------------
const tracer = trace.getTracer("wiss.worker");

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * Runs one job inside a span, and records its duration and outcome.
 *
 * The span carries `session_id` and `workspace_id` whenever the payload names
 * them, so every stage of one meeting can be found together in the trace
 * backend. A payload carrying a W3C `traceparent` (see `traceparentFor`)
 * continues that trace; without one, the session id is the join key.
 */
export async function traceJob<T>(
  queue: string,
  job: { id: number; attempts: number; payload: Record<string, unknown> },
  run: () => Promise<T>,
): Promise<T> {
  const sessionId = str(job.payload.session_id);
  const workspaceId = str(job.payload.workspace_id);
  const traceparent = str(job.payload.traceparent);
  const parent = traceparent
    ? propagation.extract(otelContext.active(), { traceparent })
    : otelContext.active();
  const started = performance.now();

  return tracer.startActiveSpan(
    `job ${queue}`,
    {
      attributes: {
        "wiss.queue": queue,
        "wiss.job_id": job.id,
        "wiss.attempt": job.attempts,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
      },
    },
    parent,
    async (span) => {
      const provider = QUEUE_PROVIDER[queue];
      try {
        const result = await run();
        const ms = performance.now() - started;
        span.setStatus({ code: SpanStatusCode.OK });
        observe(store.jobs, queue, ms);
        bump(`job ${queue} ok`);
        if (provider) recordProviderCall(provider, true);
        if (queue === "asr.batch" && sessionId) void recordTranscriptionRatio(sessionId, ms);
        return result;
      } catch (err) {
        const ms = performance.now() - started;
        // The span gets the redacted message only: exported spans leave the
        // process, and a provider error can quote what it was sent.
        span.setStatus({ code: SpanStatusCode.ERROR, message: redactString(err instanceof Error ? err.message : String(err)) });
        observe(store.jobs, queue, ms);
        bump(`job ${queue} error`);
        if (provider) recordProviderCall(provider, false);
        log.warn("job attempt failed", {
          queue,
          job_id: job.id,
          attempt: job.attempts,
          session_id: sessionId ?? null,
          workspace_id: workspaceId ?? null,
          err: errorFields(err),
        });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

/** The W3C traceparent of the active span, for a producer to put in a job payload. */
export function traceparentFor(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(otelContext.active(), carrier);
  return carrier.traceparent;
}

/** §19.2 "Transcription ratio": ASR wall time ÷ media duration, one sample per completed asr.batch job. */
async function recordTranscriptionRatio(sessionId: string, wallMs: number): Promise<void> {
  try {
    // Tenant predicate: the session id from the job that just completed.
    const row = await withService((db) =>
      db.maybe<{ duration_seconds: number | null; workspace_id: string }>(
        "select duration_seconds, workspace_id from app.sessions where id = $1",
        [sessionId],
      ),
    );
    if (!row?.duration_seconds) return;
    await recordSample("transcription_ratio", wallMs / 1000 / row.duration_seconds, {
      workspaceId: row.workspace_id,
      sessionId,
    });
  } catch (err) {
    log.warn("transcription ratio not recorded", { session_id: sessionId, err: errorFields(err) });
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

function histogram(lines: string[], name: string, labels: string, s: Series): void {
  BUCKETS_MS.forEach((b, i) => lines.push(`${name}_bucket{${labels},le="${b}"} ${s.buckets[i]}`));
  lines.push(`${name}_bucket{${labels},le="+Inf"} ${s.count}`);
  lines.push(`${name}_sum{${labels}} ${Math.round(s.sumMs)}`);
  lines.push(`${name}_count{${labels}} ${s.count}`);
}

export function renderRequestMetrics(): string {
  const lines = [
    "# HELP wiss_http_request_duration_ms API request latency, by route.",
    "# TYPE wiss_http_request_duration_ms histogram",
  ];
  for (const [key, s] of store.requests) {
    const [method, route] = key.split(" ");
    histogram(lines, "wiss_http_request_duration_ms", `method="${esc(method)}",route="${esc(route)}"`, s);
  }
  lines.push(
    "# HELP wiss_http_requests_total API responses, by route and status class.",
    "# TYPE wiss_http_requests_total counter",
  );
  for (const [key, n] of store.statuses) {
    const [method, route, cls] = key.split(" ");
    lines.push(`wiss_http_requests_total{method="${esc(method)}",route="${esc(route)}",status="${cls}"} ${n}`);
  }

  lines.push("# HELP wiss_job_duration_ms Job handler wall time, by queue.", "# TYPE wiss_job_duration_ms histogram");
  for (const [queue, s] of store.jobs) histogram(lines, "wiss_job_duration_ms", `queue="${esc(queue)}"`, s);

  const counters: Record<string, string[]> = {
    wiss_job_runs_total: ["# HELP wiss_job_runs_total Job attempts, by queue and outcome.", "# TYPE wiss_job_runs_total counter"],
    wiss_provider_calls_total: [
      "# HELP wiss_provider_calls_total External provider calls, by provider and outcome.",
      "# TYPE wiss_provider_calls_total counter",
    ],
    wiss_llm_validation_total: [
      "# HELP wiss_llm_validation_total §10.2 validation results, by step kind.",
      "# TYPE wiss_llm_validation_total counter",
    ],
    wiss_null_price_served_total: [
      "# HELP wiss_null_price_served_total Plans served without a resolvable price (FR-BIL-011).",
      "# TYPE wiss_null_price_served_total counter",
    ],
  };
  for (const [key, n] of store.counters) {
    const [kind, a, b] = key.split(" ");
    if (kind === "job") counters.wiss_job_runs_total.push(`wiss_job_runs_total{queue="${esc(a)}",outcome="${esc(b)}"} ${n}`);
    else if (kind === "provider")
      counters.wiss_provider_calls_total.push(`wiss_provider_calls_total{provider="${esc(a)}",outcome="${esc(b)}"} ${n}`);
    else if (kind === "validation")
      counters.wiss_llm_validation_total.push(`wiss_llm_validation_total{kind="${esc(a)}",result="${esc(b)}"} ${n}`);
    else if (kind === "null_price")
      counters.wiss_null_price_served_total.push(`wiss_null_price_served_total{plan="${esc(a)}"} ${n}`);
  }
  for (const block of Object.values(counters)) lines.push(...block);

  const read = apiReadLatencyP95();
  const availability = captureAvailability();
  lines.push(
    "# HELP wiss_api_read_latency_p95_ms p95 latency of read endpoints, this process (§19.2 objective 400 ms).",
    "# TYPE wiss_api_read_latency_p95_ms gauge",
    `wiss_api_read_latency_p95_ms ${read === null ? "NaN" : Math.round(read)}`,
    "# HELP wiss_capture_availability_ratio Non-5xx share of capture-path responses, this process (§19.2 objective 99.9%).",
    "# TYPE wiss_capture_availability_ratio gauge",
    `wiss_capture_availability_ratio ${availability === null ? "NaN" : availability}`,
    "# HELP wiss_process_uptime_seconds Seconds since this process began recording.",
    "# TYPE wiss_process_uptime_seconds gauge",
    `wiss_process_uptime_seconds ${Math.round((Date.now() - store.started) / 1000)}`,
  );
  return lines.join("\n") + "\n";
}
