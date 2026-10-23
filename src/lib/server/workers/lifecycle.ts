import "server-only";
import { withService, withServiceTx } from "../db";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { DWELL, failSession, HARD_CEILING_SECONDS, type SessionRow } from "../sessions";
import { bot, BotError, type BotState } from "../adapters/bot";
import { release as releaseHold } from "../quota";
import { env } from "../env";
import { log } from "../log";
import { applyBotState, finalizeBotCapture } from "./capture";
import type { Handler, HandlerMap } from "./types";
import { forcedCollectAction } from "../calendar-rules";

/**
 * Session lifecycle: the dwell-limit sweep. §7.1
 *
 * This is what makes principle 5 real: nothing can sit in `processing`
 * indefinitely. What changed from the first version, each a way sessions were
 * lost or looped:
 *
 *   The re-enqueue counter is `sessions.sweep_count`, reset by every
 *   transition. It used to count `session.failed` audit rows — which a
 *   re-enqueue never writes — so a stuck stage was re-enqueued forever.
 *
 *   An overrunning bot capture is asked to leave and then collected through
 *   the same path as any finished meeting (recording, or the provider's own
 *   transcript) — it used to jump to `captured` with no media and no ingest
 *   job, which lost the recording.
 *
 *   A browser recording whose tab never came back is finalised from the chunks
 *   that reached storage (§8.3), instead of advancing with nothing.
 *
 *   Summaries fail `llm_timeout` and transcription `asr_timeout` (appendix
 *   25.1), and a stage past the §5.3 hard ceiling is marked `delayed_at` so the
 *   interface can say so before the dwell limit fails it (NFR-010).
 */

type SweepRow = SessionRow & { plan_cap: number; features: Record<string, boolean> | null };

/** A browser recording with no chunk for this long has lost its tab. */
const BROWSER_ORPHAN_SECONDS = 45 * 60;
/** An upload reserved and never completed gives its hold back after this. */
const UPLOAD_ABANDONED_SECONDS = 6 * 3600;
/** A bot session never dispatched this long after its start is over. */
const SCHEDULED_BOT_STALE_SECONDS = 30 * 60;

async function finaliseBrowser(session: SweepRow): Promise<string> {
  if (session.chunks_signed > 0 || session.media_key) {
    // Tenant predicate: the session id from the sweep row; the job carries its workspace.
    const moved = await withServiceTx(async (db) => {
      const row = await db.maybe(
        `update app.sessions
            set status = 'captured', status_changed_at = now(), sweep_count = 0,
                chunk_count = coalesce(chunk_count, nullif(chunks_signed, 0)),
                ended_at = coalesce(ended_at, last_chunk_at, now())
          where id = $1 and status = 'capturing'
          returning id`,
        [session.id],
      );
      if (row) {
        await enqueue(
          db,
          QUEUES.ingestFinalise,
          { session_id: session.id, workspace_id: session.workspace_id },
          { key: idempotencyKey(QUEUES.ingestFinalise, [session.id, "sweep", session.chunks_signed]) },
        );
      }
      return !!row;
    });
    return moved ? "finalised_from_chunks" : "moved";
  }
  await failSession(session.id, "media_empty", "the browser recording never reached storage");
  return "failed:media_empty";
}

/**
 * A lobby state past its dwell limit, checked with the provider before it is
 * failed: a lost webhook or a scan that missed the admission must not remove a
 * bot that is in the meeting. Returns the outcome when the provider's state
 * moved the session on, or null when the bot is still not admitted and the
 * dwell limit stands.
 */
async function lobbyCheck(session: SweepRow, overdue: boolean): Promise<string | null> {
  let state: BotState;
  try {
    state = await bot(session.external_bot_id).status(session.external_bot_id!);
  } catch (err) {
    // Asked again on the next sweep, but not for ever: past twice the limit
    // the session fails as it would have without the check.
    if (err instanceof BotError && err.retryable && !overdue) {
      log.warn("bot status unavailable at the lobby dwell limit", { session_id: session.id, status: session.status, error: err.message });
      return "provider_unavailable";
    }
    return null;
  }
  if (state.state === "joining" || (state.state === "waiting_room" && session.status === "waiting_room")) return null;
  // Admitted, finished or refused; or it only now reached the lobby, whose
  // own dwell limit starts with the transition.
  return `provider:${await applyBotState(session, state)}`;
}

/** Whether a capture.dispatch job for the session is still queued, or running. */
async function dispatchQueued(sessionId: string): Promise<boolean> {
  const row = await withService((db) =>
    // Tenant predicate: the session id from the sweep row, matched in the job's payload.
    db.maybe("select 1 from jobs.queue where queue = $1 and payload->>'session_id' = $2 limit 1", [
      QUEUES.captureDispatch,
      sessionId,
    ]),
  );
  return !!row;
}

async function sweepOne(session: SweepRow): Promise<string | null> {
  const now = Date.now();
  const dwelled = (now - new Date(session.status_changed_at).getTime()) / 1000;

  // Requirements §5.3: surface a slow stage before its dwell limit fails it.
  if (!session.delayed_at && ["captured", "transcribing", "summarising"].includes(session.status)) {
    const ceiling = session.status === "summarising" ? HARD_CEILING_SECONDS.summary : HARD_CEILING_SECONDS[session.source];
    const since = session.status === "summarising" ? session.status_changed_at : (session.ended_at ?? session.status_changed_at);
    if (now - new Date(since).getTime() > ceiling * 1000) {
      await withService((db) =>
        // Tenant predicate: the session id from the sweep row.
        db.query("update app.sessions set delayed_at = now() where id = $1 and delayed_at is null", [session.id]),
      );
    }
  }

  if (session.status === "scheduled") {
    if (session.source === "upload" && dwelled > UPLOAD_ABANDONED_SECONDS) {
      await failSession(session.id, "media_empty", "upload reserved but never completed");
      return "failed:abandoned_upload";
    }
    if (
      session.source === "bot" &&
      dwelled > SCHEDULED_BOT_STALE_SECONDS &&
      (!session.scheduled_at || now - new Date(session.scheduled_at).getTime() > SCHEDULED_BOT_STALE_SECONDS * 1000)
    ) {
      await failSession(session.id, "dispatch_timeout", "never dispatched");
      return "failed:dispatch_timeout";
    }
    return null;
  }

  if (session.status === "capturing" && session.source === "browser") {
    const lastActivity = new Date(session.last_chunk_at ?? session.started_at ?? session.status_changed_at).getTime();
    const orphaned = now - lastActivity > BROWSER_ORPHAN_SECONDS * 1000;
    const overran = dwelled > session.plan_cap + 600;
    return orphaned || overran ? finaliseBrowser(session) : null;
  }

  // [pipeline] A bot that already asked to leave (everyone left, the host
  // ended early, a manual stop) must not wait for the plan cap before it is
  // collected — that read as "saving…" for up to two hours after a short
  // meeting. Once the recording grace has passed since the leave request,
  // collect now, whatever the dwell says.
  if (session.status === "capturing" && session.external_bot_id && session.leave_requested_at) {
    const sinceLeave = now - new Date(session.leave_requested_at).getTime();
    if (forcedCollectAction(sinceLeave, env.botRecordingGraceSeconds) !== "wait") {
      return forceCollect(session, sinceLeave);
    }
  }

  const rule = DWELL[session.status];
  if (!rule) return null;
  const limit = typeof rule.seconds === "function" ? rule.seconds(session, session.plan_cap) : rule.seconds;
  if (dwelled < limit) return null;

  if (rule.action === "fail") {
    // A dispatch still retrying is failed by its own dead letter when it gives
    // up. Failing it here first meant a late success was removed as the bot of
    // a failed session. Not past twice the limit: a job can be stuck too.
    if (session.status === "dispatching" && dwelled <= 2 * limit && (await dispatchQueued(session.id))) {
      return "dispatch_pending";
    }
    if ((session.status === "joining" || session.status === "waiting_room") && session.external_bot_id) {
      const checked = await lobbyCheck(session, dwelled > 2 * limit);
      if (checked) return checked;
    }
    // failSession also tells a bot still in the meeting to leave.
    await failSession(session.id, rule.code!, `dwell limit ${limit}s exceeded in ${session.status}`);
    return `failed:${rule.code}`;
  }

  if (rule.action === "advance") {
    // A bot capture past the plan cap: ask it to leave, then collect through
    // the normal path — a capture that overran is still a recording.
    if (!session.external_bot_id) {
      await failSession(session.id, "internal_error", "capturing bot session without a bot handle");
      return "failed:internal_error";
    }
    if (!session.leave_requested_at) {
      log.info("bot leave requested", { session_id: session.id, reason: "capture_dwell_limit" });
      await bot(session.external_bot_id).leave(session.external_bot_id);
      await withService((db) =>
        // Tenant predicate: the session id from the sweep row.
        db.query("update app.sessions set leave_requested_at = coalesce(leave_requested_at, now()) where id = $1", [session.id]),
      );
      return "leave_requested";
    }
    const sinceLeave = now - new Date(session.leave_requested_at).getTime();
    if (forcedCollectAction(sinceLeave, env.botRecordingGraceSeconds) !== "wait") {
      return forceCollect(session, sinceLeave);
    }
    return "awaiting_provider";
  }

  // requeue
  if (session.sweep_count >= (rule.sweepsBeforeFail ?? 3)) {
    await failSession(session.id, rule.code ?? "stage_timeout", `re-queued ${session.sweep_count} times in ${session.status}`);
    return `failed:${rule.code}`;
  }
  const attempt = session.sweep_count + 1;
  // Tenant predicate: the session id from the sweep row; the job carries its workspace.
  await withServiceTx(async (db) => {
    const row = await db.maybe(
      `update app.sessions set sweep_count = sweep_count + 1, status_changed_at = now()
        where id = $1 and status = $2 and sweep_count = $3
        returning id`,
      [session.id, session.status, session.sweep_count],
    );
    if (!row) return;
    await enqueue(
      db,
      rule.queue!,
      { session_id: session.id, workspace_id: session.workspace_id },
      { key: idempotencyKey(rule.queue!, [session.id, "sweep", session.status, attempt]) },
    );
  });
  return `requeued:${attempt}`;
}

/**
 * The forced collection of a capture whose bot already left — and the exit
 * when even that keeps failing. finalizeBotCapture asks the provider for the
 * bot's details, and a bot the provider has purged (404 on every call) used
 * to throw here on every sweep, leaving the session in `capturing` forever
 * and holding a slot in the polling scan. One grace window of retries is
 * allowed; past twice the window the session fails honestly with
 * internal_error (any provider-transcript snapshot already saved stays).
 */
async function forceCollect(session: SweepRow, sinceLeaveMs: number): Promise<string> {
  const action = forcedCollectAction(sinceLeaveMs, env.botRecordingGraceSeconds);
  try {
    return `forced:${await finalizeBotCapture(session, { force: true })}`;
  } catch (err) {
    if (action === "fail_if_force_throws") {
      await failSession(session.id, "internal_error", "forced finalise kept failing; provider bot unreachable");
      return "failed:internal_error";
    }
    // Logged by the sweep loop; retried on the next sweep until the hard exit.
    throw err;
  }
}

const sweepSessions: Handler = async () => {
  // tenancy: exempt — dwell-limit sweep across all workspaces; each row carries its own tenant.
  const stuck = await withService((db) =>
    db.query<SweepRow>(
      `select s.*, p.max_session_seconds as plan_cap, p.features
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
        where s.deleted_at is null
          and s.status in ('scheduled','dispatching','joining','waiting_room','capturing','captured',
                           'transcribing','summarising')
        order by s.status_changed_at
        limit 200`,
    ),
  );

  const swept: string[] = [];
  for (const session of stuck.rows) {
    try {
      const outcome = await sweepOne(session);
      if (outcome) swept.push(`${session.id}:${outcome}`);
    } catch (err) {
      // One session's failure must not stop the sweep for the rest.
      console.error(`[session_sweep] ${session.id}`, err instanceof Error ? err.message : err);
    }
  }

  // FR-BIL-007: a session deleted before it was ever charged — an abandoned
  // upload, a discarded browser recording — gives its hold back. Deletion does
  // not go through failSession, so without this the estimate stayed reserved
  // until the period ended. Runs well inside the purge grace window, while the
  // ledger rows still name the session.
  const orphaned = await withService((db) =>
    // tenancy: exempt — ledger sweep across workspaces; each row carries its own workspace for the release.
    db.query<{ id: string; workspace_id: string }>(
      `select s.id, s.workspace_id
         from app.sessions s
        where s.deleted_at is not null
          and exists (select 1 from app.quota_ledger l
                       where l.session_id = s.id and l.workspace_id = s.workspace_id and l.kind = 'hold')
          and not exists (select 1 from app.quota_ledger l
                           where l.session_id = s.id and l.kind in ('release','consume'))
        limit 100`,
    ),
  );
  for (const row of orphaned.rows) {
    await releaseHold(row.workspace_id, row.id).catch((err) =>
      console.error(`[session_sweep] release ${row.id}`, err instanceof Error ? err.message : err),
    );
  }

  return { examined: stuck.rows.length, swept, holds_released: orphaned.rows.length };
};

export const lifecycleHandlers: HandlerMap = {
  [QUEUES.sessionSweep]: { run: sweepSessions },
};
