import "server-only";
import { after } from "next/server";
import { withService, withServiceTx, type Db } from "./db";

/**
 * Background jobs. §17
 *
 * Postgres-backed, claimed with `for update skip locked`. No broker, because
 * the queue and the data it mutates are then in one transaction: a job that
 * enqueues work as part of a state change cannot half-commit.
 */

export const QUEUES = {
  captureDispatch: "capture.dispatch",
  captureAnnounce: "capture.announce",
  captureScan: "maintenance.capture_scan",
  /** A delayed re-check that the bot is alone before it is asked to leave. */
  captureEmptyCheck: "capture.empty_check",
  ingestFinalise: "ingest.finalise",
  asrBatch: "asr.batch",
  summarise: "understand.summarise",
  embed: "understand.embed",
  deliverEmail: "deliver.email",
  deliverWhatsapp: "deliver.whatsapp",
  exportRun: "export.run",
  webhookApply: "webhook.apply",
  calendarSync: "maintenance.calendar_sync",
  sessionSweep: "maintenance.session_sweep",
  quotaRollover: "maintenance.quota_rollover",
  retentionSweep: "maintenance.retention_sweep",
  purge: "maintenance.purge",
  billingReconcile: "maintenance.billing_reconcile",
  /** Scoped cancellation created only by a new account-deletion request. */
  billingDeletedWorkspace: "billing.deleted_workspace",
  integrationHealth: "maintenance.integration_health",
  partitions: "maintenance.partitions",
  /** Signed bot-provider webhook events, applied off the request path. §8.2, §15.4 */
  captureBotEvent: "capture.bot_event",
  /** Event notifications by email (FR-NOT-003), distinct from summary delivery. */
  notifyEmail: "deliver.notification",
  /** Pre-meeting reminders (FR-NOT-004) and trial charge reminders (FR-BIL-016). */
  reminders: "maintenance.reminders",
  /** Self-service account archive, §21.3. */
  accountExport: "export.account",
  /** Expired idempotency keys and webhook events. §16.1, §21.1 */
  housekeeping: "maintenance.housekeeping",
  /** [account] Account purges past their 30-day grace and expired archives. §21.2, §21.3 */
  accountLifecycle: "maintenance.account_lifecycle",
  // [meetings]
  /** FR-MTG-007: cuts a clip share's excerpt into the exports bucket. */
  clipRender: "export.clip",
  /** FR-MTG-002: silence detection for skip-silence, computed once and cached. */
  mediaSilences: "media.silences",
  // [pipeline]
  /** Signed Zoom deauthorisations and WhatsApp STOP replies, applied off the request path. §15.4 */
  integrationWebhook: "integrations.webhook",
  /** FR-ASR-006: vocabulary suggestions from corrected transcripts. */
  vocabularyHarvest: "maintenance.vocabulary_harvest",
  // [billing]
  /** Off-session top-up charge when the balance runs low. FR-BIL-004 */
  autoRecharge: "billing.auto_recharge",
  /** Trial-ending reminders at least 48 h before the first charge. FR-BIL-016 */
  billingTrials: "maintenance.billing_trials",
  // [ops]
  /** Re-encrypts stored secrets under the active KMS key. On demand: POST /ops/rotate-keys. §4.5 */
  kmsRotate: "maintenance.kms_rotate",
  /** The recogniser bake-off: cut a meeting's windows, then run each engine on each. POST /ops/asr-bakeoff */
  opsAsrBakeoff: "ops.asr_bakeoff",
  /** Operator diagnostics (live snapshots, bake-off windows) past their retention. Hourly. */
  diagnosticsPurge: "maintenance.diagnostics_purge",
  // [growth]
  /** One consented conversion to the Meta Conversions API (lib/server/metaCapi.ts). */
  metaCapi: "marketing.meta_capi",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * Per-queue retry policy. §17.2
 *
 * The backoff shapes encode what the queue is for. `capture.dispatch` retries
 * fast and gives up within minutes because the meeting is starting and a slow
 * retry is pointless. `ingest.finalise` is the durability boundary and is retried
 * hardest. `understand.embed` is not user-visible and can wait.
 */
interface Policy {
  maxAttempts: number;
  /** Seconds to wait before attempt n (1-based). */
  backoff: (attempt: number) => number;
}

const FIXED = (seconds: number) => () => seconds;
const EXPONENTIAL = (capSeconds: number) => (attempt: number) =>
  Math.min(capSeconds, 2 ** attempt * 5) + Math.floor(Math.random() * 5); // jitter

const POLICIES: Record<string, Policy> = {
  // Three tries 10 s apart gave up inside a minute on a provider hiccup, with
  // the meeting about to start. Six, each at the first tick 15 s on, span about
  // five minutes, as does the dispatching dwell limit (sessions.ts).
  [QUEUES.captureDispatch]: { maxAttempts: 6, backoff: FIXED(15) },
  // MeetStream answers 503 delivery_timeout while the bot's chat is not ready
  // yet; four tries 30 s apart gave up inside two minutes. About six minutes now.
  [QUEUES.captureAnnounce]: { maxAttempts: 8, backoff: FIXED(45) },
  // An empty room is re-checked on the next scan anyway; a stale retry is pointless.
  [QUEUES.captureEmptyCheck]: { maxAttempts: 3, backoff: FIXED(20) },
  [QUEUES.ingestFinalise]: { maxAttempts: 6, backoff: EXPONENTIAL(600) },
  [QUEUES.asrBatch]: { maxAttempts: 3, backoff: EXPONENTIAL(900) },
  [QUEUES.summarise]: { maxAttempts: 3, backoff: EXPONENTIAL(300) },
  [QUEUES.embed]: { maxAttempts: 5, backoff: EXPONENTIAL(1800) },
  [QUEUES.deliverEmail]: { maxAttempts: 5, backoff: EXPONENTIAL(3600) },
  [QUEUES.deliverWhatsapp]: { maxAttempts: 5, backoff: EXPONENTIAL(3600) },
  [QUEUES.exportRun]: { maxAttempts: 3, backoff: EXPONENTIAL(300) },
  [QUEUES.webhookApply]: { maxAttempts: 5, backoff: EXPONENTIAL(3600) },
  [QUEUES.captureBotEvent]: { maxAttempts: 5, backoff: EXPONENTIAL(120) },
  [QUEUES.notifyEmail]: { maxAttempts: 5, backoff: EXPONENTIAL(3600) },
  [QUEUES.accountExport]: { maxAttempts: 3, backoff: EXPONENTIAL(600) },
  // [meetings] media work is slow and not urgent; a transcoder failure is
  // recorded on the row rather than retried forever.
  [QUEUES.clipRender]: { maxAttempts: 3, backoff: EXPONENTIAL(300) },
  [QUEUES.mediaSilences]: { maxAttempts: 3, backoff: EXPONENTIAL(900) },
  // [pipeline] a deauthorisation or STOP must land; retried like the bot events.
  [QUEUES.integrationWebhook]: { maxAttempts: 5, backoff: EXPONENTIAL(300) },
  // [billing] A charge is keyed per workspace, period and block, so a retry
  // cannot charge twice; after three tries the switch is turned off and said so.
  [QUEUES.autoRecharge]: { maxAttempts: 3, backoff: EXPONENTIAL(900) },
  [QUEUES.billingDeletedWorkspace]: { maxAttempts: 8, backoff: EXPONENTIAL(3600) },
  // [ops] An operator is waiting on the bake-off; a rerun skips what is stored.
  [QUEUES.opsAsrBakeoff]: { maxAttempts: 3, backoff: FIXED(60) },
  // [growth] Meta throttling or an outage: about a day of retries, well inside
  // Meta's seven-day window. The row's event id makes a retry a duplicate Meta drops.
  [QUEUES.metaCapi]: { maxAttempts: 8, backoff: EXPONENTIAL(14_400) },
};

const MAINTENANCE_POLICY: Policy = { maxAttempts: 3, backoff: FIXED(3600) };

export function policyFor(queue: string): Policy {
  return POLICIES[queue] ?? MAINTENANCE_POLICY;
}

export interface JobRow {
  id: number;
  queue: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  attempts: number;
  max_attempts: number;
}

/**
 * Idempotency keys derive from content, not from time. §17.3
 *
 * A retry collapses onto the same key while a legitimate re-run — new media, an
 * edited transcript, an upgraded prompt — produces a new one. Including
 * `prompt_version` means deploying an improved prompt naturally permits
 * regeneration without a manual cache flush.
 */
export function idempotencyKey(queue: QueueName, parts: (string | number | null | undefined)[]): string {
  return [queue, ...parts.map((p) => p ?? "-")].join("|");
}

/**
 * Enqueues, deduplicating on (queue, idempotency_key).
 *
 * Takes a `Db` so it can join the caller's transaction: a state change and the
 * job that acts on it commit together or not at all.
 */
export async function enqueue(
  db: Db,
  queue: QueueName,
  payload: Record<string, unknown>,
  options: { key?: string; delaySeconds?: number } = {},
): Promise<boolean> {
  const policy = policyFor(queue);
  const key = options.key ?? idempotencyKey(queue, [JSON.stringify(payload)]);
  const res = await db.query(
    `insert into jobs.queue (queue, payload, idempotency_key, run_at, max_attempts)
     values ($1, $2, $3, now() + make_interval(secs => $4), $5)
     on conflict (queue, idempotency_key) do nothing`,
    [queue, JSON.stringify(payload), key, options.delaySeconds ?? 0, policy.maxAttempts],
  );
  return res.rowCount > 0;
}

/** Enqueues outside any caller transaction. */
export async function enqueueNow(
  queue: QueueName,
  payload: Record<string, unknown>,
  options: { key?: string; delaySeconds?: number } = {},
): Promise<boolean> {
  // tenancy: exempt — job queue internals; the payload's tenancy is the caller's.
  return withService((db) => enqueue(db, queue, payload, options));
}

/**
 * Claims one job. Ordering by run_at with `skip locked` means N workers never
 * contend for the same row, and a slow handler cannot block the queue behind it.
 * The lease reclaims jobs whose worker died holding them.
 */
export async function claim(queue: QueueName, worker: string, leaseSeconds = 300): Promise<JobRow | null> {
  // tenancy: exempt — job claim, queue internals.
  return withService(async (db) => {
    const row = await db.maybe<JobRow>("select * from jobs.claim($1, $2, $3)", [
      queue,
      worker,
      leaseSeconds,
    ]);
    return row;
  });
}

export async function complete(jobId: number): Promise<void> {
  // tenancy: exempt — job completion by job id.
  await withService((db) => db.query("select jobs.complete($1)", [jobId]));
}

/**
 * Records a failure. Returns true if the job was dead-lettered.
 *
 * §17.4: a dead letter that never reaches a user-visible failure state is a bug
 * in the handler, not an acceptable outcome — so callers that map to a session
 * must fail that session with a code when this returns true.
 */
export async function fail(job: JobRow, error: unknown): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  const backoff = policyFor(job.queue).backoff(job.attempts);
  // tenancy: exempt — job failure bookkeeping by job id.
  return withService(async (db) => {
    const row = await db.one<{ fail: boolean }>("select jobs.fail($1, $2, $3) as fail", [
      job.id,
      message.slice(0, 2000),
      backoff,
    ]);
    return row.fail;
  });
}

/**
 * Runs `queues` as soon as this response is sent, instead of at the next cron
 * tick — up to a minute away, which is a bot left outside the meeting or a page
 * still saying "joining" after the host admitted it. Call it after the
 * transaction that enqueued the work has committed.
 *
 * Only an accelerator: the job is already durable, and the tick drains
 * whatever this misses. Outside a request (tests, scripts) it does nothing.
 */
export function drainSoon(queues: QueueName[]): void {
  try {
    after(async () => {
      const { runOnce } = await import("./workers");
      await runOnce(5, { queues, deadline: Date.now() + 60_000 }).catch((err: unknown) =>
        console.warn("[jobs] drainSoon:", err instanceof Error ? err.message : err),
      );
    });
  } catch {
    // No request scope to run after.
  }
}

// ---------------------------------------------------------------------------
// Scheduled work. §17.5
// ---------------------------------------------------------------------------

/**
 * Enqueues every schedule whose next run is due, and advances it. One row per
 * schedule with a conditional update, so two processes racing produce one job.
 */
export async function tickSchedules(): Promise<string[]> {
  // tenancy: exempt — scheduler tick over jobs.schedules.
  return withServiceTx(async (db) => {
    const due = await db.query<{ name: string; queue: string; payload: Record<string, unknown> }>(
      `update jobs.schedules
          set last_run_at = now(),
              next_run_at = now() + make_interval(secs => interval_seconds)
        where enabled and next_run_at <= now()
        returning name, queue, payload`,
    );
    const fired: string[] = [];
    for (const row of due.rows) {
      // The key carries the minute, so a schedule firing twice in one minute
      // deduplicates while the next minute's run is a distinct job.
      const minute = new Date().toISOString().slice(0, 16);
      await enqueue(db, row.queue as QueueName, row.payload, {
        key: idempotencyKey(row.queue as QueueName, [minute]),
      });
      fired.push(row.name);
    }
    return fired;
  });
}

export interface QueueDepth {
  queue: string;
  ready: number;
  locked: number;
  oldest_seconds: number | null;
}

/** Queue depth and age, for §19's alert conditions and the health endpoint. */
export async function queueDepths(): Promise<{ queues: QueueDepth[]; dead: number }> {
  // tenancy: exempt — queue depth metrics.
  return withService(async (db) => {
    const queues = await db.query<QueueDepth>(
      `select queue,
              count(*) filter (where locked_by is null and run_at <= now())::int as ready,
              count(*) filter (where locked_by is not null)::int                 as locked,
              extract(epoch from now() - min(run_at))::int                       as oldest_seconds
         from jobs.queue group by queue order by queue`,
    );
    const dead = await db.one<{ count: number }>(
      "select count(*)::int as count from jobs.dead where replayed_at is null",
    );
    return { queues: queues.rows, dead: dead.count };
  });
}

/** Puts a dead letter back on its queue after a fix. §17.4 */
export async function replayDeadLetter(id: number): Promise<boolean> {
  // tenancy: exempt — operator dead-letter replay by id.
  return withServiceTx(async (db) => {
    const row = await db.maybe<{
      queue: string;
      payload: Record<string, unknown>;
      idempotency_key: string;
    }>("select queue, payload, idempotency_key from jobs.dead where id = $1 and replayed_at is null", [
      id,
    ]);
    if (!row) return false;
    await db.query(
      `insert into jobs.queue (queue, payload, idempotency_key, max_attempts)
       values ($1, $2, $3, $4)
       on conflict (queue, idempotency_key) do update set run_at = now(), locked_by = null`,
      [row.queue, JSON.stringify(row.payload), row.idempotency_key, policyFor(row.queue).maxAttempts],
    );
    await db.query("update jobs.dead set replayed_at = now() where id = $1", [id]);
    return true;
  });
}
