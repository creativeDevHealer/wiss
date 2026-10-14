import "server-only";
import { NextResponse } from "next/server";
import { withService, withUser } from "../db";
import { cronGuard, publicRoute, route } from "../http";
import { capabilities, env } from "../env";
import { enqueueNow, idempotencyKey, queueDepths, replayDeadLetter, tickSchedules, QUEUES } from "../jobs";
import { storageDriverName, verifyLocalSignature, getObject, putObject, type Bucket } from "../storage";
import { runOnce } from "../workers";
import { kmsReady, kmsStatus } from "../kms";
import { transcoderAvailable } from "../media";
import { flagsFor } from "../flags";
import { audit } from "../audit";
import { errorFields, log, redactString } from "../log";
import { problem, problemResponse } from "../problem";
import { DeliveryError, whatsapp } from "../adapters/delivery";
import { maskPhone, toE164 } from "@/lib/phone";

/** Health, the job runner, dead letters, key rotation, flags, and local media serving. §17, §19, §22 */

/**
 * GET /health
 *
 * Reports what this deployment can actually do, not just that the process is
 * up. A deploy with a missing credential is the failure this endpoint exists to
 * make visible before a user finds it.
 */
export const GET_health = publicRoute(async () => {
  const started = Date.now();
  let database: "ok" | "unreachable" = "unreachable";
  let migrations = 0;
  try {
    // tenancy: exempt — health check; counts applied migrations only.
    const row = await withService((db) =>
      db.one<{ count: number }>("select count(*)::int as count from app.schema_migrations"),
    );
    migrations = row.count;
    database = "ok";
  } catch {
    /* reported below */
  }

  const queues = database === "ok" ? await queueDepths().catch(() => null) : null;

  // The transcoder is a binary shipped in node_modules, not a credential:
  // reported with the capabilities because without it no upload can be probed.
  const caps = { ...capabilities(), transcoder: transcoderAvailable() };
  const degraded = Object.entries(caps)
    .filter(([, ready]) => !ready)
    .map(([name]) => name);

  return NextResponse.json(
    {
      status: database === "ok" ? (degraded.length ? "degraded" : "ok") : "down",
      database,
      migrations_applied: migrations,
      storage_driver: storageDriverName(),
      stub_providers: env.useStubProviders,
      capabilities: caps,
      unconfigured: degraded,
      // Provider and key ids only — never key material. §4.5
      kms: kmsStatus(),
      queues: queues?.queues ?? null,
      dead_letters: queues?.dead ?? null,
      checked_in_ms: Date.now() - started,
    },
    { status: database === "ok" ? 200 : 503 },
  );
});

/**
 * POST /jobs/run — the worker tick.
 *
 * Called by a platform scheduler (Vercel Cron, a Kubernetes CronJob, or
 * `npm run worker` in development). Bearer-authenticated with CRON_SECRET, so
 * an open endpoint cannot be used to drain the queue or to force provider
 * spend. `?secret=` is still accepted for schedulers that cannot set a header.
 */
export async function POST_jobsRun(request: Request): Promise<Response> {
  const started = Date.now();
  const denied = cronGuard(request, { allowQuery: true });
  if (denied) return denied;

  // Keys from an asynchronous KMS are loaded before any handler decrypts.
  await kmsReady().catch((err) => log.error("kms not ready for the job run", { err: errorFields(err) }));
  const fired = await tickSchedules();
  // No new job is claimed after JOB_RUN_BUDGET_MS, so the run finishes inside
  // the route's maxDuration (scripts/gen-routes.mjs) with room for the job in
  // hand; whatever is left waits for the next minute's tick.
  const processed = await runOnce(25, { deadline: started + JOB_RUN_BUDGET_MS });
  return NextResponse.json({ schedules_fired: fired, jobs: processed });
}

/** 240 s of a 300 s function: a minute's margin for the last job claimed. */
const JOB_RUN_BUDGET_MS = 240_000;

/**
 * GET /jobs/run — the same tick for platform schedulers that can only GET.
 * Vercel Cron calls with GET and sends CRON_SECRET as the Bearer token, which
 * cronGuard checks exactly as it does for POST.
 */
export const GET_jobsRun = POST_jobsRun;

/**
 * GET /jobs/dead?queue=&limit= — dead letters awaiting a decision. §17.4
 *
 * Ids, queue, timing, the session they map to, and the last error — redacted,
 * because a provider error can quote what it was sent. Never the payload.
 */
export async function GET_deadLetters(request: Request): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const queue = url.searchParams.get("queue");
  const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 500);

  // tenancy: exempt — operator view of jobs.dead across tenants; payload content is not returned.
  const rows = await withService((db) =>
    db.query<{
      id: number;
      queue: string;
      attempts: number;
      created_at: string;
      died_at: string;
      last_error: string | null;
      session_id: string | null;
      workspace_id: string | null;
    }>(
      `select id, queue, attempts, created_at, died_at, left(coalesce(last_error, ''), 500) as last_error,
              payload->>'session_id' as session_id, payload->>'workspace_id' as workspace_id
         from jobs.dead
        where replayed_at is null and ($1::text is null or queue = $1)
        order by died_at desc
        limit $2`,
      [queue, limit],
    ),
  );
  return NextResponse.json({
    data: rows.rows.map((r) => ({ ...r, last_error: r.last_error ? redactString(r.last_error) : null })),
  });
}

/**
 * POST /jobs/replay {ids: number[]} | {queue: string} — puts dead letters back
 * on their queues after a fix. §17.4. The per-queue retry policy is applied by
 * jobs.replayDeadLetter, so scripts/ops.mjs does not need to know it.
 */
export async function POST_jobsReplay(request: Request): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;
  const path = new URL(request.url).pathname;

  let body: { ids?: unknown; queue?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return problemResponse(problem.validation("Body is not valid JSON."), path);
  }

  let ids: number[] = [];
  if (Array.isArray(body.ids)) {
    ids = body.ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
    if (ids.length !== body.ids.length) {
      return problemResponse(problem.validation("ids must be positive integers.", { field: "ids" }), path);
    }
  } else if (typeof body.queue === "string" && /^[a-z._]{3,64}$/.test(body.queue)) {
    // tenancy: exempt — operator replay of one queue's dead letters, by queue name.
    const rows = await withService((db) =>
      db.query<{ id: number }>(
        "select id from jobs.dead where replayed_at is null and queue = $1 order by died_at limit 500",
        [body.queue],
      ),
    );
    ids = rows.rows.map((r) => Number(r.id));
  } else {
    return problemResponse(problem.validation("Give ids, or a queue name.", { fields: ["ids", "queue"] }), path);
  }
  if (ids.length > 500) {
    return problemResponse(problem.validation("At most 500 dead letters per request.", { field: "ids" }), path);
  }

  const replayed: number[] = [];
  const notFound: number[] = [];
  for (const id of ids) {
    if (await replayDeadLetter(id)) replayed.push(id);
    else notFound.push(id);
  }
  if (replayed.length) {
    await audit({
      action: "job.replayed",
      targetType: "dead_letter",
      metadata: { ids: replayed.slice(0, 100), count: replayed.length, queue: typeof body.queue === "string" ? body.queue : null },
    });
    log.info("dead letters replayed", { count: replayed.length, queue: body.queue ?? null });
  }
  return NextResponse.json({ replayed, not_found: notFound });
}

/**
 * POST /ops/rotate-keys — queues re-encryption of every stored secret under
 * the active KMS key (§4.5). The job reports what it rotated; running it again
 * is harmless, and it is how an operator confirms nothing is left on an old key.
 */
export async function POST_rotateKeys(request: Request): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;
  const path = new URL(request.url).pathname;
  try {
    await kmsReady();
  } catch (err) {
    return problemResponse(problem.notConfigured(`Key management (${err instanceof Error ? err.message : "unavailable"})`), path);
  }
  const minute = new Date().toISOString().slice(0, 16);
  const queued = await enqueueNow(QUEUES.kmsRotate, { requested_at: new Date().toISOString() }, {
    key: idempotencyKey(QUEUES.kmsRotate, [minute]),
  });
  return NextResponse.json({ queued, kms: kmsStatus() }, { status: 202 });
}

/**
 * POST /ops/whatsapp-test {to} — sends the summary template, filled with test
 * text, to any number, through the same adapter and credentials as a real
 * summary. Answers with Meta's (or Twilio's) message id, or with the provider's
 * refusal, so an operator sees why delivery fails without a meeting or a
 * consent row. Nothing is written to app.deliveries.
 */
export async function POST_whatsappTest(request: Request): Promise<Response> {
  const denied = cronGuard(request);
  if (denied) return denied;
  const path = new URL(request.url).pathname;

  let body: { to?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return problemResponse(problem.validation("Body is not valid JSON."), path);
  }
  const to = typeof body.to === "string" ? toE164(body.to) : null;
  if (!to) {
    return problemResponse(problem.validation("to must be a phone number, e.g. +972501234567.", { field: "to" }), path);
  }

  const adapter = whatsapp();
  const at = new Date().toISOString();
  try {
    const sent = await adapter.sendTemplate({
      to,
      template: "meeting_summary",
      variables: [
        "Wiss test message",
        "5 min",
        "WhatsApp delivery test · no action needed",
        "0",
        `${env.appUrl}/meetings`,
      ],
      idempotencyKey: `whatsapp-test:${to}:${at}`,
    });
    await audit({ action: "whatsapp.test_sent", targetType: "phone", targetId: maskPhone(to), metadata: { provider: adapter.name, ok: true } });
    log.info("whatsapp test sent", { provider: adapter.name, to: maskPhone(to) });
    return NextResponse.json({ sent: true, provider: adapter.name, to: maskPhone(to), message_id: sent.messageId });
  } catch (err) {
    if (!(err instanceof DeliveryError)) throw err;
    await audit({
      action: "whatsapp.test_sent",
      targetType: "phone",
      targetId: maskPhone(to),
      metadata: { provider: adapter.name, ok: false, error: err.code },
    });
    log.warn("whatsapp test refused", { provider: adapter.name, to: maskPhone(to), code: err.code });
    // 502: the request was fine; the provider refused it. The detail is the provider's own reason.
    return NextResponse.json(
      {
        sent: false,
        provider: adapter.name,
        to: maskPhone(to),
        error: err.code,
        retryable: err.retryable,
        detail: redactString(err.message),
      },
      { status: err.code === "not_configured" ? 503 : 502 },
    );
  }
}

/** GET /flags — the caller's workspace's feature flags (§22.3), RLS-bound to their memberships. */
export const GET_flags = route(async ({ principal }) => ({
  workspace_id: principal.workspaceId,
  flags: await withUser(principal.userId, (db) => flagsFor(db, principal.workspaceId)),
}));

/**
 * GET /media/{bucket}/{key} — the local storage driver only.
 *
 * With Supabase storage the client is redirected straight to a signed provider
 * URL and this route is never reached. It exists so that development without a
 * storage account still exercises the same signed-URL contract rather than a
 * different, more permissive one.
 */
function localObject(request: Request, path: string[]): { bucket: Bucket; key: string } | Response {
  if (storageDriverName() !== "local") {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const url = new URL(request.url);
  const [bucket, ...rest] = path;
  const key = rest.join("/");
  if (
    !verifyLocalSignature(
      bucket,
      key,
      url.searchParams.get("exp") ?? "",
      url.searchParams.get("sig") ?? "",
    )
  ) {
    // An expired or forged signature. 403 rather than 404: the object may well
    // exist, and pretending otherwise would make a genuine expiry undiagnosable.
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  return { bucket: bucket as Bucket, key };
}

export async function GET_media(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const resolved = localObject(request, (await context.params).path);
  if (resolved instanceof Response) return resolved;

  try {
    const body = await getObject(resolved.bucket, resolved.key);
    return new Response(new Uint8Array(body), {
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": "private, max-age=300",
        // Range requests, so seeking works without re-signing. §6.3
        "accept-ranges": "bytes",
      },
    });
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
}

/**
 * The signed PUT half of the local driver.
 *
 * §6.3 has media going straight to the object store and never transiting the
 * API service. The local driver cannot honour the "never transits" half — there
 * is no store to go straight to — but it does honour the contract the client
 * codes against, so switching to Supabase changes configuration and not a line
 * of client code.
 */
export async function PUT_media(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const resolved = localObject(request, (await context.params).path);
  if (resolved instanceof Response) return resolved;

  const body = Buffer.from(await request.arrayBuffer());
  if (body.length === 0) {
    return NextResponse.json({ error: "media_empty" }, { status: 400 });
  }
  const stored = await putObject(
    resolved.bucket,
    resolved.key,
    body,
    request.headers.get("content-type") ?? "application/octet-stream",
  );
  return NextResponse.json({ key: stored.key, bytes: stored.bytes, sha256: stored.sha256 });
}
