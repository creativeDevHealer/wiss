import "server-only";
import { claim, complete, fail, QUEUES, type QueueName } from "../jobs";
// [ops] a span per job (session_id, workspace_id attributes), job metrics, redacted failure logs. §19.1
import { traceJob } from "../metrics";
import { errorFields, log } from "../log";
import { failSession } from "../sessions";
import type { HandlerMap, Payload } from "./types";
import { captureHandlers } from "./capture";
import { transcribeHandlers } from "./transcribe";
import { understandHandlers } from "./understand";
import { deliverHandlers } from "./deliver";
import { exportHandlers } from "./export";
import { billingHandlers } from "./billing";
import { calendarHandlers, scanDispatchDue } from "./calendar";
import { lifecycleHandlers } from "./lifecycle";
import { retentionHandlers } from "./retention";
import { integrationHandlers } from "./integrations";
import { accountHandlers } from "./account";
import { remindersHandlers } from "./reminders";
// [pipeline] FR-ASR-006 vocabulary harvest.
import { vocabularyHandlers } from "./vocabulary";
// [ops] the recogniser bake-off and the diagnostics purge.
import { diagnosticsHandlers } from "./diagnostics";
// [growth] Meta Conversions API sends.
import { marketingHandlers } from "./marketing";

/**
 * Job handlers. §17
 *
 * Two rules hold everywhere in this file:
 *
 *   Every handler is idempotent. Delivery is at-least-once, so a handler that
 *   is not safe to run twice is a bug. Guarded transitions (§7.1) and the
 *   ledger's partial unique index (§14.2) are what make that cheap.
 *
 *   Every dead letter reaches a user-visible failure state. §17.4 is explicit
 *   that a dead letter which does not is a bug in the handler, not an
 *   acceptable outcome — so `HANDLERS` declares the failure code each queue
 *   maps to, and the runner applies it.
 */

/**
 * Each queue's handler and the session failure code its dead letters map to.
 *
 * §17.4: "A dead letter that never reaches a user-visible failure state is a bug
 * in the handler, not an acceptable outcome." Declaring the code here means the
 * runner enforces that rather than each handler remembering to.
 *
 * Order matters: runOnce round-robins in this order, so capture comes first.
 */
const HANDLERS: HandlerMap = {
  ...captureHandlers,
  ...transcribeHandlers,
  ...understandHandlers,
  ...deliverHandlers,
  ...exportHandlers,
  ...billingHandlers,
  ...calendarHandlers,
  ...lifecycleHandlers,
  ...retentionHandlers,
  ...integrationHandlers,
  ...accountHandlers,
  ...remindersHandlers,
  ...vocabularyHandlers,
  ...marketingHandlers,
  // Last: an operator's bake-off never goes ahead of a meeting's own work.
  ...diagnosticsHandlers,
};

const WORKER_ID = `w-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

export interface RunReport {
  queue: string;
  job_id: number;
  outcome: "ok" | "retry" | "dead";
  detail?: unknown;
}

/**
 * Drains up to `budget` jobs across every queue, once.
 *
 * Round-robin rather than queue-at-a-time, so a deep `understand.embed` backlog
 * cannot starve `capture.dispatch` — where the meeting is starting now.
 */
export async function runOnce(
  budget = 25,
  options: {
    /**
     * Epoch ms after which no new job is claimed. A serverless platform ends the
     * invocation at its duration limit; stopping early leaves unclaimed work for
     * the next tick instead of a job cut off mid-run (whose lease would then
     * have to expire before anyone retried it).
     */
    deadline?: number;
    /** Only these queues, and none of the tick's own sweeps (drainSoon). */
    queues?: QueueName[];
  } = {},
): Promise<RunReport[]> {
  const reports: RunReport[] = [];
  const queues = options.queues ?? (Object.keys(HANDLERS) as QueueName[]);
  const inTime = () => options.deadline === undefined || Date.now() < options.deadline;

  let processed = 0;

  // Calendar dispatch comes first. The scan used to run at the end of the tick,
  // behind whatever else the tick held (a long transcription holds it for
  // minutes), and it only queues capture.dispatch — so create_bot waited for
  // the next minute's tick, and the bot reached the meeting after it began.
  // Now what it queues is sent here, before any other queue is looked at. The
  // scanner rides the capture_scan cadence rather than its own schedule row,
  // so a minute's tick always checks both.
  if (!options.queues && queues.length) {
    const scan = await scanDispatchDue().catch((err) => {
      console.error("[dispatch_scan]", err);
      return null;
    });
    if (scan?.outcomes.dispatched) {
      const sent = await runOnce(budget, {
        queues: [QUEUES.captureDispatch],
        deadline: Math.min(options.deadline ?? Infinity, Date.now() + DISPATCH_DRAIN_MS),
      });
      reports.push(...sent);
      processed += sent.length;
    }
  }

  let madeProgress = true;

  while (processed < budget && madeProgress && inTime()) {
    madeProgress = false;
    for (const queue of queues) {
      if (processed >= budget || !inTime()) break;
      const job = await claim(queue, WORKER_ID);
      if (!job) continue;

      madeProgress = true;
      processed++;
      const handler = HANDLERS[queue];

      try {
        const detail = await traceJob(queue, job, () => handler.run(job.payload as Payload, job));
        await complete(job.id);
        reports.push({ queue, job_id: job.id, outcome: "ok", detail });
      } catch (err) {
        const deadLettered = await fail(job, err);
        if (deadLettered) {
          const sessionId = (job.payload as Payload).session_id;
          if (sessionId && handler.deadLetterCode) {
            await failSession(
              sessionId,
              handler.deadLetterCode,
              err instanceof Error ? err.message : String(err),
            );
          }
          if (handler.onDeadLetter) {
            await handler.onDeadLetter(job.payload as Payload, err).catch((hookErr: unknown) =>
              log.error("dead letter hook failed", { queue, job_id: job.id, err: errorFields(hookErr) }),
            );
          }
          log.error("dead letter", { queue, job_id: job.id, session_id: sessionId ?? null, err: errorFields(err) });
        }
        reports.push({
          queue,
          job_id: job.id,
          outcome: deadLettered ? "dead" : "retry",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return reports;
}

/** How long a tick spends sending the bots its dispatch scan queued: as drainSoon. */
const DISPATCH_DRAIN_MS = 60_000;

export { HANDLERS };
