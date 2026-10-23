import "server-only";
import { lockWorkspace, withServiceTx, type Db } from "./db";
import { mayCancelSharedSession } from "./calendar-rules";
import { problem, type FailureCode } from "./problem";
import { enqueue, idempotencyKey, QUEUES } from "./jobs";
import { hasConsumed, hold as holdQuota, release as releaseHold } from "./quota";
import { audit } from "./audit";
import { notify } from "./notify";
import { bot } from "./adapters/bot";
import { env } from "./env";
import { log } from "./log";

/**
 * The session state machine. §7
 *
 * All four capture paths converge on one lifecycle. There is exactly one state
 * machine in the system; if a path needs a state the others do not, that is a
 * signal the path is wrong, not that the machine needs a branch.
 */

export const STATUSES = [
  "scheduled",
  "dispatching",
  "joining",
  "waiting_room",
  "capturing",
  "captured",
  "transcribing",
  "transcribed",
  "summarising",
  "ready",
  "failed",
  "cancelled",
  "deleted",
] as const;

export type SessionStatus = (typeof STATUSES)[number];

const TERMINAL: SessionStatus[] = ["ready", "failed", "cancelled", "deleted"];

/**
 * Forward-only. §7.1 "Monotonic": the only backward edge is `failed` returning
 * to the last successful state on an explicit retry. There is no path back from
 * `ready` — regenerating a summary writes a new summaries row at version+1 and
 * does not move the session.
 */
const FORWARD: Record<SessionStatus, SessionStatus[]> = {
  scheduled: ["dispatching", "capturing", "cancelled", "failed"],
  dispatching: ["joining", "cancelled", "failed"],
  // A bot the provider reports finished before we saw it admitted still has
  // a recording (or its own transcript) to collect — joining → captured.
  joining: ["waiting_room", "capturing", "captured", "cancelled", "failed"],
  waiting_room: ["capturing", "captured", "cancelled", "failed"],
  capturing: ["captured", "failed"],
  captured: ["transcribing", "failed"],
  transcribing: ["transcribed", "failed"],
  transcribed: ["summarising", "ready", "failed"],
  summarising: ["ready", "failed"],
  ready: ["deleted"],
  failed: ["deleted", "dispatching", "captured", "transcribing", "summarising"],
  cancelled: ["deleted"],
  deleted: [],
};

/** `cancelled` is reachable from these states only. §7 figure 7.1 */
export const CANCELLABLE: SessionStatus[] = ["scheduled", "dispatching", "joining", "waiting_room"];

export function canTransition(from: SessionStatus, to: SessionStatus): boolean {
  if (to === "cancelled") return CANCELLABLE.includes(from);
  return FORWARD[from]?.includes(to) ?? false;
}

export interface SessionRow {
  id: string;
  workspace_id: string;
  owner_user_id: string;
  title: string;
  source: "bot" | "browser" | "upload";
  platform: string | null;
  language: "he" | "en";
  status: SessionStatus;
  failure_code: FailureCode | null;
  failure_detail: string | null;
  scheduled_at: Date | null;
  started_at: Date | null;
  ended_at: Date | null;
  capture_budget_seconds?: number | null;
  duration_seconds: number | null;
  billable_seconds: number | null;
  has_video: boolean;
  media_key: string | null;
  media_bytes: number | null;
  media_sha256: string | null;
  canonical_key: string | null;
  playback_key: string | null;
  external_bot_id: string | null;
  live_transcript_enabled: boolean;
  join_url: string | null;
  folder_id: string | null;
  calendar_event_id: string | null;
  assistant_enabled: boolean;
  summary_stale: boolean;
  status_changed_at: Date;
  created_at: Date;
  // 0020
  assistant_override: Record<string, unknown> | null;
  sweep_count: number;
  diarized: boolean | null;
  transcript_provenance: Record<string, unknown> | null;
  provider_transcript_key: string | null;
  delayed_at: Date | null;
  chunk_mime: string | null;
  chunks_signed: number;
  chunk_count: number | null;
  last_chunk_at: Date | null;
  provider_last_segment_at: Date | null;
  provider_last_segment_end_ms: number | null;
  leave_requested_at: Date | null;
  provider_completed_at: Date | null;
  /** Migration 0051; absent until it has run. */
  humans_seen_at?: Date | null;
}

export interface TransitionPatch {
  live_transcript_enabled: boolean;
  failure_code: FailureCode;
  failure_detail: string | null;
  started_at: Date;
  ended_at: Date;
  duration_seconds: number;
  billable_seconds: number;
  media_key: string;
  media_bytes: number;
  media_sha256: string;
  canonical_key: string;
  playback_key: string;
  external_bot_id: string | null;
  has_video: boolean;
  diarized: boolean;
  transcript_provenance: Record<string, unknown>;
  provider_transcript_key: string;
  chunk_count: number;
  leave_requested_at: Date | null;
  provider_completed_at: Date | null;
}

/**
 * Applies a transition, guarded on the state we believe the session is in. §7.1
 *
 * `update ... where id = $1 and status = $expected`. A zero-row result means
 * someone else moved it; the caller treats that as success and exits, which is
 * what makes redelivery harmless [ADR-08]. That is why this returns null rather
 * than throwing — "already moved on" is the normal case under at-least-once
 * delivery, not an error.
 *
 * Every transition resets `sweep_count`: the sweeper's re-enqueue budget is
 * per state, not per session.
 */
export async function transition(
  db: Db,
  sessionId: string,
  from: SessionStatus | SessionStatus[],
  to: SessionStatus,
  patch: Partial<TransitionPatch> = {},
): Promise<SessionRow | null> {
  const requested = Array.isArray(from) ? from : [from];

  // `from` is a set of states the caller will accept, not an assertion that the
  // edge exists from each. Callers legitimately pass a mixed set — a handler
  // that runs both on the happy path and after a retry accepts `transcribing`
  // or `failed` — and only one of them may have the edge.
  //
  // So filter to the states the machine actually permits and guard on those.
  // An illegal pair is then simply not matched by the update, rather than
  // throwing and dead-lettering a job that was about to do the right thing.
  const expected = requested.filter((state) => canTransition(state, to));
  if (expected.length === 0) {
    // No legal edge from any accepted state: that is a programming error, and
    // failing here gives a stack trace pointing at the caller.
    throw new Error(`Illegal transition ${requested.join("|")} -> ${to}`);
  }
  if (to === "failed" && !patch.failure_code) {
    // §7.1 "Reasoned". The database constraint enforces this too; catching it
    // here gives a stack trace pointing at the handler that forgot.
    throw new Error("Entering failed requires a failure_code from appendix 25.1");
  }

  const sets = ["status = $3", "status_changed_at = now()", "sweep_count = 0"];
  const values: unknown[] = [sessionId, expected, to];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${key} = $${values.length}`);
  }
  // Leaving `failed` on retry clears the reason, so a stale code cannot be read
  // as the state of a session that is running again.
  if (to !== "failed") sets.push("failure_code = null", "failure_detail = null");

  const row = await db.maybe<SessionRow>(
    `update app.sessions set ${sets.join(", ")}
      where id = $1 and status = any($2::app.session_status[])
      returning *`,
    values,
  );
  return row;
}

/** States in which a provider bot may still be in (or on its way to) the meeting. */
const BOT_LIVE: SessionStatus[] = ["dispatching", "joining", "waiting_room", "capturing"];

/**
 * Moves a session to `failed` from wherever it is, gives back quota it was not
 * charged for, removes a bot that is still in the meeting, and tells the user.
 * Every failure is persisted with a code — principle 5, "failure is a state,
 * not an exception".
 *
 * The quota rule (FR-BIL-007): a session is charged exactly once, when a
 * usable transcript exists (workers/transcribe.ts). So a failure releases the
 * hold whenever no consume entry exists — a failed join, an unreadable file, a
 * recogniser that gave up — and never otherwise: a summary that fails after the
 * transcript landed was still a transcribed meeting.
 */
export async function failSession(
  sessionId: string,
  code: FailureCode,
  detail?: string,
): Promise<void> {
  const row = await withServiceTx(async (db) => {
    // Tenant predicate is the primary key. §5.3 rule 3.
    //
    // The CTE exists to carry the *prior* status out: `returning` on an update
    // yields the new row, so reading `status` from it would always say
    // 'failed' — and the bot rule below turns on where the session was when
    // it broke, not where it ended up.
    const session = await db.maybe<SessionRow & { prior_status: SessionStatus }>(
      `with prior as (
         select id, status from app.sessions
          where id = $1 and status not in ('ready','failed','cancelled','deleted')
          for update)
       update app.sessions s
          set status = 'failed', failure_code = $2, failure_detail = $3,
              status_changed_at = now(), sweep_count = 0
         from prior
        where s.id = prior.id
       returning s.*, prior.status as prior_status`,
      [sessionId, code, detail?.slice(0, 1000) ?? null],
    );
    if (!session) return null;
    const charged = await hasConsumed(db, session.workspace_id, sessionId);
    return { session, charged };
  });
  if (!row) return; // already terminal; redelivery is harmless
  const { session, charged } = row;

  if (!charged) await releaseHold(session.workspace_id, sessionId);

  // A bot left in a meeting whose session has failed would keep recording for
  // nobody — visible to every participant and billed by the provider.
  if (session.external_bot_id && BOT_LIVE.includes(session.prior_status)) {
    log.info("bot leave requested", { session_id: sessionId, reason: `failed:${code}` });
    await bot(session.external_bot_id)
      .leave(session.external_bot_id)
      .catch((err) => console.warn(`[session] leave after failure ${sessionId}:`, (err as Error).message));
  }

  await audit({
    workspaceId: session.workspace_id,
    action: "session.failed",
    targetType: "session",
    targetId: sessionId,
    metadata: { failure_code: code, prior_status: session.prior_status, charged },
  });
  await notify(session.owner_user_id, {
    kind: "failed",
    title: "session.failed",
    body: code,
    sessionId,
    workspaceId: session.workspace_id,
  });
}

/**
 * Cancels a session that has not started capturing. FR-CAP-003, §8.1
 *
 * The user skipping a meeting, a reschedule that needs a fresh dispatch, a
 * declined invitation. The bot, if one was sent, is told to leave; the hold is
 * given back. Returns the cancelled row, or null when the session had already
 * moved past the point where cancelling means anything.
 */
export async function cancelSession(
  sessionId: string,
  input: { reason: "user" | "reschedule" | "declined" | "removed"; actorUserId?: string | null },
): Promise<SessionRow | null> {
  // Tenant predicate: the session's primary key; every caller has authorised it (RLS read, or its own calendar row).
  const row = await withServiceTx((db) => transition(db, sessionId, CANCELLABLE, "cancelled"));
  if (!row) return null;
  await afterCancel(row, sessionId, input);
  return row;
}

/**
 * As cancelSession, but refuses while any OTHER calendar event actively
 * rides the session (join intent on, not cancelled) — one member's decline,
 * delete or move must never recall a bot the rest still need.
 *
 * Atomic against dispatch: the riders count and the cancel transition run in
 * ONE transaction under the same workspace advisory lock the dispatch scan
 * takes before it links an event, so a link committed first is seen here and
 * a cancel committed first is seen there. Any error leaves the session
 * untouched — verification that cannot run is a reason to keep the bot,
 * never to cancel it (fail closed; the caller decides whether to rethrow).
 */
export async function cancelSessionIfUnshared(
  sessionId: string,
  exceptEventId: string | null,
  input: { reason: "user" | "reschedule" | "declined" | "removed"; actorUserId?: string | null },
): Promise<{ row: SessionRow | null; blocked: boolean }> {
  // Tenant predicate: the session's primary key; riders are its own workspace's calendar rows.
  const out = await withServiceTx(async (db) => {
    const s = await db.maybe<{ workspace_id: string }>("select workspace_id from app.sessions where id = $1", [sessionId]);
    if (!s) return { row: null, blocked: false };
    // Same lock, same order as the dispatch scan (lock first, then rows).
    await lockWorkspace(db, s.workspace_id);
    const riders = await db.one<{ n: number }>(
      `select count(*)::int as n from app.calendar_events e
        where e.dispatched_session_id = $1 and ($2::char(26) is null or e.id <> $2)
          and e.join_intent and e.join_cancelled_at is null`,
      [sessionId, exceptEventId],
    );
    if (!mayCancelSharedSession(riders.n)) return { row: null, blocked: true };
    return { row: await transition(db, sessionId, CANCELLABLE, "cancelled"), blocked: false };
  });
  if (out.row) await afterCancel(out.row, sessionId, input);
  return out;
}

/** What every cancel does once the transition committed: recall, refund, record. */
async function afterCancel(
  row: SessionRow,
  sessionId: string,
  input: { reason: "user" | "reschedule" | "declined" | "removed"; actorUserId?: string | null },
): Promise<void> {
  if (row.external_bot_id) {
    log.info("bot leave requested", { session_id: sessionId, reason: `cancelled:${input.reason}` });
    await bot(row.external_bot_id)
      .leave(row.external_bot_id)
      .catch((err) => console.warn(`[session] leave after cancel ${sessionId}:`, (err as Error).message));
  }
  await releaseHold(row.workspace_id, sessionId);
  await audit({
    workspaceId: row.workspace_id,
    actorUserId: input.actorUserId ?? null,
    action: "session.cancelled",
    targetType: "session",
    targetId: sessionId,
    metadata: { reason: input.reason },
  });
}

/**
 * Re-enters the pipeline at the last successful state. §7.1
 *
 * The only backward edge in the machine, and it is explicit: a user or an
 * operator asks for it. Which stage to resume at is derived from what the
 * session already has, not from a stored history — utterances mean ASR
 * succeeded, a canonical copy means ingest did, raw media means capture did.
 */
export async function retrySession(sessionId: string): Promise<SessionStatus | null> {
  // Tenant predicate: the session id; POST /sessions/:id/retry authorises it as writable first.
  return withServiceTx(async (db) => {
    const row = await db.maybe<SessionRow & { utterance_count: number }>(
      `select s.*, (select count(*) from app.utterances u where u.session_id = s.id)::int
                as utterance_count
         from app.sessions s where s.id = $1 and s.status = 'failed'`,
      [sessionId],
    );
    if (!row) return null;
    // A calendar meeting opened after the fact was never recorded. Its link
    // belongs to a meeting that is over, so no bot may be sent back to it.
    if (row.failure_code === "not_recorded") return null;
    const job = { session_id: sessionId, workspace_id: row.workspace_id };
    // Unique per retry, and a number the bot dispatch can carry (below).
    const retriedAt = Date.now();
    const attempt = `retry-${retriedAt}`;

    if (row.utterance_count > 0) {
      await transition(db, sessionId, "failed", "summarising");
      await enqueue(db, QUEUES.summarise, job, { key: idempotencyKey(QUEUES.summarise, [sessionId, attempt]) });
      return "summarising";
    }
    // Raw media without a canonical copy: ingest never finished (or refused on
    // quota, and has been topped up since). Ingest re-checks everything.
    if ((row.media_key && !row.canonical_key) || (!row.media_key && row.source === "browser" && row.chunks_signed > 0)) {
      await transition(db, sessionId, "failed", "captured");
      await enqueue(db, QUEUES.ingestFinalise, job, { key: idempotencyKey(QUEUES.ingestFinalise, [sessionId, attempt]) });
      return "captured";
    }
    if (row.media_key || row.provider_transcript_key) {
      await transition(db, sessionId, "failed", "transcribing");
      await enqueue(db, QUEUES.asrBatch, job, { key: idempotencyKey(QUEUES.asrBatch, [sessionId, attempt]) });
      return "transcribing";
    }
    if (row.source === "bot" && row.join_url) {
      const plan = await db.one<{max_session_seconds:number}>(
        "select p.max_session_seconds from app.workspaces w join app.plans p on p.code=w.plan_code where w.id=$1",[row.workspace_id]);
      await holdQuota(db,row.workspace_id,sessionId,plan.max_session_seconds,true);
      // A fresh bot: the old handle belongs to a meeting that is over.
      await transition(db, sessionId, "failed", "dispatching", {
        external_bot_id: null,
        live_transcript_enabled: false,
        leave_requested_at: null,
        provider_completed_at: null,
      });
      // dispatch_attempt gives the new bot its own provider deduplication key.
      // With the session's first one, MeetStream handed back the bot that had
      // already finished, and the retry recorded nothing.
      await enqueue(db, QUEUES.captureDispatch, { ...job, dispatch_attempt: retriedAt }, {
        key: idempotencyKey(QUEUES.captureDispatch, [sessionId, attempt]),
      });
      return "dispatching";
    }
    // Nothing to resume from: media was never made durable, and principle 1
    // means there is no second copy to fall back on.
    return null;
  });
}

// ---------------------------------------------------------------------------
// Dwell limits. §7.1 "Timeout-swept"
//
// Every non-terminal state carries a maximum dwell time. This table is what
// makes principle 5 real: nothing can sit in `processing` indefinitely. The
// numbers are §7.1's table; the codes are appendix 25.1's.
// ---------------------------------------------------------------------------
interface Dwell {
  /** Seconds, or a function of the session for the states that scale with length. */
  seconds: number | ((row: SessionRow, planCapSeconds: number) => number);
  /** What the sweeper does once the limit is passed. */
  action: "fail" | "advance" | "requeue";
  code?: FailureCode;
  /** For `requeue`: how many re-enqueues before failing. */
  sweepsBeforeFail?: number;
  queue?: (typeof QUEUES)[keyof typeof QUEUES];
}

/**
 * How long a bot may take to be let in: the calendar lead before the start,
 * the provider's own lobby timeout (BOT_WAITING_ROOM_SECONDS, sent at
 * dispatch), and two minutes for its outcome to be reported. 1200 s with the
 * defaults. A shorter limit removed bots the provider was still letting wait
 * (the sweep fails, and failSession removes the bot).
 */
export const LOBBY_SECONDS = Math.max(0, env.botJoinLeadSeconds) + env.botWaitingRoomSeconds + 120;

export const DWELL: Partial<Record<SessionStatus, Dwell>> = {
  // capture.dispatch retries for about five minutes (jobs.ts), each attempt at
  // the next tick. At 120 s the sweep failed sessions whose dispatch was still
  // retrying, and the late success then removed the bot it had just sent. The
  // sweep also waits for a dispatch job still queued (lifecycle.ts).
  dispatching: { seconds: 300, action: "fail", code: "dispatch_timeout" },
  // Both lobby states: the sweep asks the provider before failing either.
  joining: { seconds: LOBBY_SECONDS, action: "fail", code: "join_timeout" },
  waiting_room: { seconds: LOBBY_SECONDS, action: "fail", code: "not_admitted" },
  // Force leave and advance with what exists rather than failing: a capture
  // that overran is still a recording, and principle 1 says not to lose it.
  capturing: {
    seconds: (_row, planCap) => planCap + 600,
    action: "advance",
  },
  captured: {
    seconds: 1800,
    action: "requeue",
    queue: QUEUES.ingestFinalise,
    sweepsBeforeFail: 3,
    code: "stage_timeout",
  },
  transcribing: {
    seconds: (row) => 2 * (row.duration_seconds ?? 0) + 1800,
    action: "requeue",
    queue: QUEUES.asrBatch,
    sweepsBeforeFail: 2,
    code: "asr_timeout",
  },
  summarising: {
    seconds: 600,
    action: "requeue",
    queue: QUEUES.summarise,
    sweepsBeforeFail: 3,
    code: "llm_timeout",
  },
};

/**
 * Requirements §5.3 hard ceilings, measured from the end of capture. A session
 * past its ceiling but not yet at its dwell limit gets `delayed_at`, so the
 * interface can say "taking longer than usual" instead of appearing to hang
 * (NFR-010). Summaries have their own ceiling from the transcript.
 */
export const HARD_CEILING_SECONDS = {
  bot: 600,
  browser: 600,
  upload: 1800,
  summary: 180,
} as const;

export function isTerminal(status: SessionStatus): boolean {
  return TERMINAL.includes(status);
}

/**
 * Estimates a session's duration before it has one, for the quota hold. §14.2
 *
 * The calendar event's length where there is one, otherwise a conservative
 * default. The estimate is deliberately generous: an under-estimate lets a
 * workspace overdraw, and §14.3 accepts that only up to the plan cap.
 */
export function estimateSeconds(
  scheduledStart: Date | null,
  scheduledEnd: Date | null,
  planCapSeconds: number,
): number {
  if (scheduledStart && scheduledEnd) {
    const span = Math.round((scheduledEnd.getTime() - scheduledStart.getTime()) / 1000);
    if (span > 0) return Math.min(span, planCapSeconds);
  }
  return Math.min(3600, planCapSeconds);
}

/** Loads a session through RLS. Absent means "not readable", which is a 404 by design. */
export async function readSession(db: Db, sessionId: string): Promise<SessionRow> {
  const row = await db.maybe<SessionRow>("select * from app.sessions where id = $1", [sessionId]);
  // Deliberately 404 and not 403: distinguishing "exists but forbidden" from
  // "does not exist" tells an attacker which session ids are real.
  if (!row) throw problem.notFound("session");
  return row;
}

/** Live assistance is personal, even when an admin or recipient can read the meeting. */
export function assertSessionOwner(session: Pick<SessionRow, "owner_user_id">, userId: string): void {
  if (session.owner_user_id !== userId) throw problem.notFound("session");
}

export async function readOwnedSession(db: Db, sessionId: string, userId: string): Promise<SessionRow> {
  const session = await readSession(db, sessionId);
  assertSessionOwner(session, userId);
  return session;
}

/** The next job for a session that has just become durable. */
export async function advanceAfterCapture(db: Db, session: SessionRow): Promise<void> {
  await enqueue(
    db,
    QUEUES.ingestFinalise,
    { session_id: session.id, workspace_id: session.workspace_id },
    {
      key: idempotencyKey(QUEUES.ingestFinalise, [session.id, session.media_sha256]),
    },
  );
}
