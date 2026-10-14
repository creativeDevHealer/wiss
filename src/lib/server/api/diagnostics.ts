import "server-only";
import { NextResponse } from "next/server";
import { withService } from "../db";
import { cronGuard } from "../http";
import { env } from "../env";
import { drainSoon, QUEUES } from "../jobs";
import { audit } from "../audit";
import { isUlid } from "../crypto";
import { log } from "../log";
import { problem, problemResponse } from "../problem";
import { listSnapshots, loadSnapshots, readSnapshot, resetLiveCaptureCache } from "../diagnostics/live-capture";
import { analyseSnapshots } from "../diagnostics/snapshots";
import { bakeoffReport, listBakeoffs, saveRatings, saveReference, startBakeoff } from "../diagnostics/bakeoff";

/**
 * Operator diagnostics for Hebrew transcription. docs/runbooks.md
 *
 *   /ops/live-capture             arm, list and disarm raw live-snapshot capture
 *   /ops/live-capture/{session}   a session's snapshots; ?seq= one of them, raw
 *   /ops/live-capture/{session}/analysis   do segments change after they appear?
 *   /ops/asr-bakeoff              start a bake-off, list runs
 *   /ops/asr-bakeoff/{run}        the report: blind, or ?reveal=1
 *   /ops/asr-bakeoff/{run}/ratings, /reference   a reviewer's input
 *
 * Every handler is Bearer CRON_SECRET (cronGuard) and runs on the service
 * pool: these read meetings across tenants for an operator, and nothing here
 * is reachable with a user's session. What they return is meeting content —
 * shown to the operator who asked, and kept nowhere but Wiss's own storage.
 */

type Context<T> = { params: Promise<T> };

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw problem.validation("Body is not a JSON object.");
  }
}

function int(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw problem.validation(`${field} must be a whole number from ${min} to ${max}.`, { field });
  return n;
}

function email(value: unknown): string | null {
  return typeof value === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(value.trim()) ? value.trim().toLowerCase() : null;
}

/** Runs an operator handler: the guard, then problems as RFC 9457 responses. */
async function operator(request: Request, fn: (path: string) => Promise<Response>): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;
  const path = new URL(request.url).pathname;
  try {
    return await fn(path);
  } catch (err) {
    return problemResponse(err, path);
  }
}

// ---------------------------------------------------------------------------
// Live-snapshot capture
// ---------------------------------------------------------------------------

/**
 * POST /ops/live-capture {owner_email | session_id, minutes?, max_snapshots?, retention_days?}
 *
 * Arms capture: every Skribby live snapshot Wiss reads for that meeting (or
 * for any meeting of that owner that runs in the next `minutes`) is kept, up
 * to `max_snapshots` per meeting. Running instances pick it up within 30 s.
 */
export async function POST_liveCapture(request: Request): Promise<Response> {
  return operator(request, async () => {
    const input = await body(request);
    const sessionId = isUlid(input.session_id) ? input.session_id : null;
    const ownerEmail = email(input.owner_email);
    if (!sessionId && !ownerEmail) throw problem.validation("Give owner_email or session_id.", { fields: ["owner_email", "session_id"] });
    const minutes = int(input.minutes, 240, 5, 7 * 24 * 60, "minutes");
    const maxSnapshots = int(input.max_snapshots, 600, 1, 5000, "max_snapshots");
    const retentionDays = int(input.retention_days, 14, 1, 30, "retention_days");

    let ownerId: string | null = null;
    if (ownerEmail) {
      // tenancy: exempt — operator lookup of one account by its email.
      const owner = await withService((db) =>
        db.maybe<{ id: string }>("select id from app.users where email = $1 and deleted_at is null", [ownerEmail]),
      );
      if (!owner) throw problem.notFound("account with that email");
      ownerId = owner.id;
    } else {
      // Tenant predicate: the one session named, by primary key.
      const exists = await withService((db) =>
        db.maybe<{ id: string }>("select id from app.sessions where id = $1 and deleted_at is null", [sessionId]),
      );
      if (!exists) throw problem.notFound("session");
    }
    // tenancy: exempt — an operator arm row; it names one session or one owner.
    const arm = await withService((db) =>
      db.one<{ id: string; expires_at: Date }>(
        `insert into app.ops_live_captures (session_id, owner_user_id, max_snapshots, retention_days, armed_by, expires_at)
         values ($1, $2, $3, $4, 'operator', now() + make_interval(mins => $5)) returning id, expires_at`,
        [sessionId, ownerId, maxSnapshots, retentionDays, minutes],
      ),
    );
    resetLiveCaptureCache();
    await audit({
      action: "ops.live_capture_armed",
      targetType: sessionId ? "session" : "user",
      targetId: sessionId ?? ownerId,
      metadata: { capture_id: arm.id, minutes, max_snapshots: maxSnapshots, retention_days: retentionDays },
    });
    log.info("live capture armed", { capture_id: arm.id, session_id: sessionId, owner_user_id: ownerId, minutes });
    return NextResponse.json({
      capture_id: arm.id,
      session_id: sessionId,
      owner_user_id: ownerId,
      expires_at: new Date(arm.expires_at).toISOString(),
      max_snapshots: maxSnapshots,
      retention_days: retentionDays,
      note: "Snapshots are kept when Wiss reads them: about every 5 s while the owner's live page is open, otherwise about every 30 s (capture_scan).",
    }, { status: 201 });
  });
}

/** DELETE /ops/live-capture {capture_id | owner_email | session_id} — disarms; what was kept stays until its retention. */
export async function DELETE_liveCapture(request: Request): Promise<Response> {
  return operator(request, async () => {
    const input = await body(request);
    const captureId = isUlid(input.capture_id) ? input.capture_id : null;
    const sessionId = isUlid(input.session_id) ? input.session_id : null;
    const ownerEmail = email(input.owner_email);
    if (!captureId && !sessionId && !ownerEmail) {
      throw problem.validation("Give capture_id, owner_email or session_id.", { fields: ["capture_id", "owner_email", "session_id"] });
    }
    // tenancy: exempt — disarms operator arms by their id, session or owner email.
    const res = await withService((db) =>
      db.query<{ id: string }>(
        `update app.ops_live_captures c set disarmed_at = now()
          where c.disarmed_at is null
            and (c.id = $1 or c.session_id = $2
                 or c.owner_user_id = (select id from app.users where email = $3 and deleted_at is null))
          returning c.id`,
        [captureId, sessionId, ownerEmail],
      ),
    );
    resetLiveCaptureCache();
    if (res.rowCount) {
      await audit({ action: "ops.live_capture_disarmed", targetType: "live_capture", metadata: { ids: res.rows.map((r) => r.id) } });
    }
    return NextResponse.json({ disarmed: res.rows.map((r) => r.id) });
  });
}

/** GET /ops/live-capture — arms (active and recent) and the sessions with snapshots kept. Counts, no content. */
export async function GET_liveCapture(request: Request): Promise<Response> {
  return operator(request, async () => {
    // tenancy: exempt — operator overview of capture arms and per-session counts; no content.
    const data = await withService(async (db) => ({
      arms: (await db.query(
        `select c.id, c.session_id, u.email as owner_email, c.max_snapshots, c.retention_days, c.armed_at, c.expires_at,
                c.disarmed_at, (c.disarmed_at is null and c.expires_at > now()) as active
           from app.ops_live_captures c left join app.users u on u.id = c.owner_user_id
          order by c.armed_at desc limit 50`,
      )).rows,
      sessions: (await db.query(
        `select o.session_id, count(*)::int as snapshots, min(o.received_at) as first_at, max(o.received_at) as last_at,
                max(o.segments) as max_segments, sum(o.bytes)::bigint as bytes, min(o.expires_at) as expires_at
           from app.ops_live_snapshots o where o.expires_at > now()
          group by o.session_id order by max(o.received_at) desc limit 50`,
      )).rows,
    }));
    return NextResponse.json(data);
  });
}

/** GET /ops/live-capture/{session}[?seq=n] — the index of a session's snapshots, or one of them as stored. */
export async function GET_liveCaptureSession(request: Request, context: Context<{ session: string }>): Promise<Response> {
  return operator(request, async () => {
    const { session } = await context.params;
    if (!isUlid(session)) throw problem.notFound("session");
    const index = await listSnapshots(session);
    const seq = new URL(request.url).searchParams.get("seq");
    if (seq !== null) {
      const row = index.find((r) => String(r.seq) === seq);
      if (!row) throw problem.notFound("snapshot");
      return NextResponse.json({ session_id: session, seq: row.seq, ...(await readSnapshot(row)) });
    }
    return NextResponse.json({
      session_id: session,
      snapshots: index.map(({ seq: n, received_at, sha256, bytes, segments }) => ({ seq: n, received_at, sha256, bytes, segments })),
    });
  });
}

/** GET /ops/live-capture/{session}/analysis[?examples=5] — whether segments change after they first appear. */
export async function GET_liveCaptureAnalysis(request: Request, context: Context<{ session: string }>): Promise<Response> {
  return operator(request, async () => {
    const { session } = await context.params;
    if (!isUlid(session)) throw problem.notFound("session");
    const examples = Math.min(Math.max(Number(new URL(request.url).searchParams.get("examples") ?? 5) || 5, 0), 10);
    const snapshots = await loadSnapshots(session);
    if (!snapshots.length) throw problem.notFound("captured snapshots for this session");
    return NextResponse.json({ session_id: session, ...analyseSnapshots(snapshots, { examples }) });
  });
}

// ---------------------------------------------------------------------------
// Recogniser bake-off
// ---------------------------------------------------------------------------

/**
 * POST /ops/asr-bakeoff {owner_email | session_ids[], limit?, window_seconds?,
 *   windows_per_meeting?, engines?, retention_days?}
 *
 * Picks the meetings, records the run and queues a job per meeting. Answers
 * at once with the run id, the review page, and every engine that will run —
 * new data processors marked.
 */
export async function POST_asrBakeoff(request: Request): Promise<Response> {
  return operator(request, async () => {
    const input = await body(request);
    const ownerEmail = email(input.owner_email);
    const sessionIds = Array.isArray(input.session_ids) ? input.session_ids : null;
    if (sessionIds && (sessionIds.length > 10 || !sessionIds.every(isUlid))) {
      throw problem.validation("session_ids must be up to 10 session ids.", { field: "session_ids" });
    }
    if (!ownerEmail && !sessionIds?.length) throw problem.validation("Give owner_email or session_ids.", { fields: ["owner_email", "session_ids"] });
    const engines = Array.isArray(input.engines) && input.engines.every((e) => typeof e === "string" && e.length <= 80)
      ? (input.engines as string[])
      : undefined;
    const started = await startBakeoff({
      ownerEmail: ownerEmail ?? undefined,
      sessionIds: sessionIds as string[] | undefined,
      limit: int(input.limit, 3, 1, 10, "limit"),
      windowSeconds: int(input.window_seconds, 180, 30, 600, "window_seconds"),
      windowsPerMeeting: int(input.windows_per_meeting, 3, 1, 10, "windows_per_meeting"),
      engines,
      retentionDays: int(input.retention_days, 14, 1, 30, "retention_days"),
      createdBy: "operator",
    });
    drainSoon([QUEUES.opsAsrBakeoff]);
    await audit({
      action: "ops.asr_bakeoff_started",
      targetType: "asr_bakeoff",
      targetId: started.run_id,
      metadata: {
        sessions: started.meetings.map((m) => m.session_id),
        engines: started.engines.map((e) => e.id),
        new_processors: started.engines.filter((e) => e.new_processor).map((e) => e.vendor),
      },
    });
    const batch = started.engines.filter((e) => e.kind === "batch");
    return NextResponse.json({
      ...started,
      review_url: `${env.appUrl.replace(/\/+$/, "")}/ops/asr-bakeoff/${started.run_id}`,
      new_data_processors: [...new Set(batch.filter((e) => e.new_processor).map((e) => e.vendor))],
      warnings: batch.length ? [] : ["No batch recogniser is configured: only the meetings' stored texts will be compared."],
    }, { status: 202 });
  });
}

/** GET /ops/asr-bakeoff — recent runs, counts only. */
export async function GET_asrBakeoffs(request: Request): Promise<Response> {
  return operator(request, async () => NextResponse.json({ data: await listBakeoffs() }));
}

/** GET /ops/asr-bakeoff/{run}[?reveal=1] — blind outputs per window; with reveal, engines, metrics and averages. */
export async function GET_asrBakeoff(request: Request, context: Context<{ run: string }>): Promise<Response> {
  return operator(request, async () => {
    const { run } = await context.params;
    if (!isUlid(run)) throw problem.notFound("bake-off run");
    const reveal = new URL(request.url).searchParams.get("reveal") === "1";
    return NextResponse.json(await bakeoffReport(run, { reveal }), { headers: { "cache-control": "no-store" } });
  });
}

/** POST /ops/asr-bakeoff/{run}/ratings {window_id, rater, ratings: {A: 1-5}, best: "A" | null} */
export async function POST_asrBakeoffRatings(request: Request, context: Context<{ run: string }>): Promise<Response> {
  return operator(request, async () => {
    const { run } = await context.params;
    const input = await body(request);
    if (!isUlid(run) || !isUlid(input.window_id)) throw problem.notFound("window");
    const rater = typeof input.rater === "string" ? input.rater.trim().slice(0, 40) : "";
    if (!rater) throw problem.validation("rater is your name or initials.", { field: "rater" });
    const raw = input.ratings && typeof input.ratings === "object" && !Array.isArray(input.ratings) ? (input.ratings as Record<string, unknown>) : {};
    const ratings: Record<string, number | null> = {};
    for (const [label, value] of Object.entries(raw)) {
      if (!/^[A-Z]\d{0,2}$/.test(label)) throw problem.validation(`${label} is not an output letter.`, { field: "ratings" });
      if (value !== null && !(Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 5)) {
        throw problem.validation("Each rating is 1 to 5, or null.", { field: "ratings" });
      }
      ratings[label] = value as number | null;
    }
    const best = typeof input.best === "string" && /^[A-Z]\d{0,2}$/.test(input.best) ? input.best : null;
    return NextResponse.json(await saveRatings(run, input.window_id, rater, ratings, best));
  });
}

/** PUT /ops/asr-bakeoff/{run}/reference {window_id, text | null} — the corrected text WER/CER are scored against. */
export async function PUT_asrBakeoffReference(request: Request, context: Context<{ run: string }>): Promise<Response> {
  return operator(request, async () => {
    const { run } = await context.params;
    const input = await body(request);
    if (!isUlid(run) || !isUlid(input.window_id)) throw problem.notFound("window");
    const text = typeof input.text === "string" && input.text.trim() ? input.text.trim() : null;
    if (text && text.length > 20_000) throw problem.validation("A reference is at most 20,000 characters.", { field: "text" });
    await saveReference(run, input.window_id, text);
    return NextResponse.json({ window_id: input.window_id, reference: text !== null });
  });
}
