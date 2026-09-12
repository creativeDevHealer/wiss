import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { withService, withUser } from "./db";
import { currentPrincipal, requirePrincipal, type Principal } from "./auth";
import { problem, ProblemError, problemResponse } from "./problem";
import { safeEqual } from "./crypto";
import { recordRequest, routeLabel } from "./metrics";
import { env } from "./env";
import { kmsReady } from "./kms";
import { errorFields, log } from "./log";

/**
 * HTTP conventions. §16.1
 *
 * Every convention the API promises lives here and nowhere else: problem
 * details on the way out, `Idempotency-Key` replay, cursor pagination,
 * rate limits and their headers. A route handler that reimplements one of
 * these is a bug, because it will drift from the others.
 */

export interface Ctx {
  request: Request;
  principal: Principal;
  /** Path params, already awaited. */
  params: Record<string, string>;
  url: URL;
}

type Handler = (ctx: Ctx) => Promise<unknown>;
type AnonHandler = (ctx: Omit<Ctx, "principal"> & { principal: Principal | null }) => Promise<unknown>;

/** The rate-limit buckets of §20.2 / NFR-035. */
export type RateBucket = "auth" | "dispatch" | "ai" | "default" | "public" | "webhook";

interface RouteOptions {
  /** Replaces the bucket's per-user limit for this route. */
  rateLimit?: { limit: number; windowSeconds: number };
  /** Which bucket. Omit to classify by path (see `classifyBucket`). */
  bucket?: RateBucket;
  /**
   * `Idempotency-Key` handling. Every mutating method (POST, PUT, PATCH,
   * DELETE) honours the header by default (§16.1: "every mutating endpoint").
   * `false` opts a route out — a streaming response cannot be replayed.
   */
  idempotent?: boolean;
  /** HTTP status for a successful response body. Default 200. */
  status?: number;
}

/**
 * Next's generated route types require the context parameter to be non-optional
 * and its `params` to be a promise, even on paths with no dynamic segment —
 * where it is an empty object. Declaring it that way here keeps every generated
 * route file typing cleanly against one wrapper.
 */
type RouteContext = { params: Promise<Record<string, string>> };

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Times every API request into the metrics registry (§19.1), gives it a
 * request id, and logs the ones worth a human's attention: server errors and
 * anything slower than five seconds. Ordinary requests are counted, not
 * logged — a log line per request is noise that hides the ones that matter.
 */
function instrumented(
  fn: (request: Request, context: RouteContext) => Promise<Response>,
): (request: Request, context: RouteContext) => Promise<Response> {
  return async (request, context) => {
    const started = performance.now();
    const requestId = sanitiseRequestId(request.headers.get("x-request-id")) ?? randomUUID();
    let res: Response;
    try {
      res = await fn(request, context);
    } catch (err) {
      // fn catches its own errors; this is the backstop for a bug in the wrapper.
      res = problemResponse(err, new URL(request.url).pathname);
    }
    const ms = performance.now() - started;
    const path = new URL(request.url).pathname;
    recordRequest(request.method, path, res.status, ms);
    res = setHeaders(res, { "x-request-id": requestId });
    if (res.status >= 500 || ms > 5000) {
      log[res.status >= 500 ? "error" : "warn"](res.status >= 500 ? "request failed" : "slow request", {
        request_id: requestId,
        method: request.method,
        route: routeLabel(path),
        status: res.status,
        ms: Math.round(ms),
      });
    }
    return res;
  };
}

function sanitiseRequestId(value: string | null): string | null {
  return value && /^[A-Za-z0-9._-]{8,64}$/.test(value) ? value : null;
}

/** Wraps an authenticated handler: auth, rate limit, idempotency, problem details. */
export function route(handler: Handler, options: RouteOptions = {}) {
  return instrumented(async (request: Request, context: RouteContext): Promise<Response> => {
    const url = new URL(request.url);
    let limit: RateState | null = null;
    let res: Response;
    try {
      let principal: Principal;
      try {
        principal = await requirePrincipal(request);
      } catch (err) {
        // Unauthenticated traffic still counts — per address, in the public
        // bucket — so a flood of cookie-less requests is limited too.
        limit = await rateLimit({ bucket: "public", request, principal: null, email: null });
        throw err;
      }
      const params = (await context?.params) ?? {};
      const ctx: Ctx = { request, principal, params, url };

      const bucket = options.bucket ?? classifyBucket(request.method, url.pathname, true);
      limit = await rateLimit({ bucket, request, principal, email: null, override: options.rateLimit });
      if (limit.blocked) throw problem.rateLimited(limit.retryAfterSeconds);

      // Surfaces a misconfigured KMS at the point of use, not on every request.
      await kmsReady().catch(() => {});

      const status = options.status ?? 200;
      if (MUTATING.has(request.method) && options.idempotent !== false) {
        const out = await withIdempotency(ctx, principal.userId, status, () => handler(ctx));
        res = out.replayed ? replay(out.body, out.status) : finish(out.body, out.status);
      } else {
        res = finish(await handler(ctx), status);
      }
    } catch (err) {
      res = problemResponse(err, url.pathname);
    }
    return withRateHeaders(res, limit);
  });
}

/** As `route`, but the principal may be null. Public endpoints: plans, health, share links, auth. */
export function publicRoute(handler: AnonHandler, options: RouteOptions = {}) {
  return instrumented(async (request: Request, context: RouteContext): Promise<Response> => {
    const url = new URL(request.url);
    let limit: RateState | null = null;
    let res: Response;
    try {
      const pathBucket = options.bucket ?? classifyBucket(request.method, url.pathname, false);
      // Credential endpoints are limited before anything else runs — before
      // the principal lookup, which on a write asks the identity provider.
      if (pathBucket === "auth") {
        limit = await rateLimit({ bucket: "auth", request, principal: null, email: await emailFrom(request) });
        if (limit.blocked) throw problem.rateLimited(limit.retryAfterSeconds);
      }

      const principal = await currentPrincipal(request);
      const params = (await context?.params) ?? {};

      if (pathBucket !== "auth") {
        const bucket = options.bucket ?? classifyBucket(request.method, url.pathname, !!principal);
        limit = await rateLimit({ bucket, request, principal, email: null, override: options.rateLimit });
        if (limit.blocked) throw problem.rateLimited(limit.retryAfterSeconds);
      }

      await kmsReady().catch(() => {});

      const status = options.status ?? 200;
      const ctx = { request, principal, params, url };
      // Idempotency is scoped to a user; an anonymous request has no scope to
      // cache under, so it is simply executed.
      if (principal && MUTATING.has(request.method) && options.idempotent !== false) {
        const out = await withIdempotency({ ...ctx, principal }, principal.userId, status, () => handler(ctx));
        res = out.replayed ? replay(out.body, out.status) : finish(out.body, out.status);
      } else {
        res = finish(await handler(ctx), status);
      }
    } catch (err) {
      res = problemResponse(err, url.pathname);
    }
    return withRateHeaders(res, limit);
  });
}

function finish(body: unknown, status: number): Response {
  if (body instanceof Response) return body;
  if (body === undefined || body === null) {
    return new NextResponse(null, { status: 204 });
  }
  return NextResponse.json(body, { status });
}

function replay(body: unknown, status: number): Response {
  const res =
    status === 204 || body === null || body === undefined
      ? new NextResponse(null, { status: status === 200 ? 204 : status })
      : NextResponse.json(body, { status });
  res.headers.set("idempotent-replayed", "true");
  return res;
}

/** Sets headers on a response, copying it if the original's headers are immutable. */
function setHeaders(res: Response, headers: Record<string, string>): Response {
  try {
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
    return copy;
  }
}

/**
 * `RateLimit-*` on every response that passed through a limiter — successes,
 * problems and 429s alike — so a client can pace itself before it is refused.
 * Field names per the IETF RateLimit header draft.
 */
function withRateHeaders(res: Response, limit: RateState | null): Response {
  if (!limit) return res;
  return setHeaders(res, {
    "ratelimit-limit": String(limit.limit),
    "ratelimit-remaining": String(limit.remaining),
    "ratelimit-reset": String(limit.resetSeconds),
    "ratelimit-policy": `${limit.limit};w=${limit.windowSeconds}`,
  });
}

// ---------------------------------------------------------------------------
// Rate limiting. §16.1, §20.2, NFR-035
//
// Counters live in Postgres (app.rate_limits, 0041), so every instance shares
// one budget and a deploy does not reset it. One statement per request counts
// the hit against every subject at once and returns the current and previous
// fixed-window counts; `slidingEstimate` weights the previous window by how
// much of it still overlaps, which removes the double burst a plain fixed
// window allows at its boundary.
//
// Subjects, per bucket: the user AND their workspace for signed-in traffic
// (§16.1: "per user and per workspace"); the client address for anonymous
// traffic; the address AND the email being tried for credential endpoints, so
// neither a single address nor a botnet against one account gets far.
//
// On the service pool, deliberately: an anonymous request has no user to scope
// a withUser transaction to, and app.rate_limits holds no tenant data — only
// opaque subject strings (emails are hashed). The API role has no grant on it.
//
// If the shared store is unreachable the limiter falls back to this process's
// memory and says so in the log: limiting per instance is worse than limiting
// globally, and much better than not limiting — or than failing every request.
// ---------------------------------------------------------------------------
export interface RateState {
  limit: number;
  remaining: number;
  resetSeconds: number;
  windowSeconds: number;
  blocked: boolean;
  retryAfterSeconds: number;
}

interface BucketPolicy {
  windowSeconds: number;
  user?: number;
  workspace?: number;
  ip?: number;
  email?: number;
}

/** Requests per window, per subject. Scaled by RATE_LIMIT_SCALE. */
export const RATE_BUCKETS: Record<RateBucket, BucketPolicy> = {
  /** Sign-in, registration, reset, MFA, password change, public deletion requests. */
  auth: { windowSeconds: 300, ip: 60, email: 10, user: 60 },
  /** Anything that spends quota or sends a bot: dispatch, upload, record, retry, calendar join. */
  dispatch: { windowSeconds: 3600, user: 60, workspace: 300 },
  /** Model calls: meeting chat, cross-meeting ask, regeneration, the assistant, KB indexing. */
  ai: { windowSeconds: 60, user: 30, workspace: 120 },
  default: { windowSeconds: 60, user: 300, workspace: 1500 },
  /** Anonymous: plans, health, share links, callbacks, unsubscribe. */
  public: { windowSeconds: 60, ip: 300 },
  /**
   * Signed provider webhooks (payments, email, WhatsApp, Zoom, bots). They
   * arrive in bursts from a handful of provider addresses and are verified by
   * signature, so the ceiling is high — it exists to cap a flood, not a burst.
   */
  webhook: { windowSeconds: 60, ip: 3000 },
};

const AUTH_PATH = /^\/api\/v1\/(auth\/.+|password|public\/phone-deletion)$/;
const DISPATCH_PATH =
  /^\/api\/v1\/(sessions\/(dispatch|upload|record)|sessions\/[^/]+\/retry|calendar\/events\/[^/]+\/join)$/;
const AI_PATH = /^\/api\/v1\/(ask|sessions\/[^/]+\/(chat|summary)|assistant\/(suggest|recap|kb))$/;
/**
 * Long-lived streams count with the AI bucket even as GETs: each one holds a
 * connection and, for chat, a model call, so a reconnect loop must not have
 * the default bucket's headroom. (C13: GET /sessions/:id/events is SSE.)
 */
const STREAM_PATH = /^\/api\/v1\/(sessions\/[^/]+\/(events|assistant\/stream)|assistant\/events)$/;
const WEBHOOK_PATH = /^\/api\/v1\/webhooks\//;

/** Which bucket a request falls in when the route does not say. */
export function classifyBucket(method: string, pathname: string, signedIn: boolean): RateBucket {
  if (WEBHOOK_PATH.test(pathname)) return "webhook";
  if (AUTH_PATH.test(pathname)) return "auth";
  if (method !== "GET" && DISPATCH_PATH.test(pathname)) return "dispatch";
  if (method !== "GET" && AI_PATH.test(pathname)) return "ai";
  if (STREAM_PATH.test(pathname)) return "ai";
  return signedIn ? "default" : "public";
}

/**
 * Hits in a sliding window, estimated from two fixed windows: all of the
 * current one plus the share of the previous one that the sliding window still
 * covers.
 */
export function slidingEstimate(
  current: number,
  previous: number,
  windowStartMs: number,
  windowSeconds: number,
  nowMs: number,
): number {
  const elapsed = Math.min(1, Math.max(0, (nowMs - windowStartMs) / (windowSeconds * 1000)));
  return previous * (1 - elapsed) + current;
}

export interface HitRow {
  subject: string;
  current_hits: number;
  previous_hits: number;
  window_start: Date | string;
}

/**
 * Turns the counters into a decision. The subject with the least headroom is
 * the one reported, because it is the one that will refuse the next request.
 */
export function decide(
  rows: HitRow[],
  limits: Map<string, number>,
  windowSeconds: number,
  nowMs: number,
): RateState {
  let worst: RateState | null = null;
  for (const row of rows) {
    const limit = limits.get(row.subject);
    if (limit === undefined) continue;
    const start = new Date(row.window_start).getTime();
    const estimate = slidingEstimate(row.current_hits, row.previous_hits, start, windowSeconds, nowMs);
    const resetSeconds = Math.max(1, Math.ceil((start + windowSeconds * 1000 - nowMs) / 1000));
    const blocked = estimate > limit;
    let retryAfterSeconds = 0;
    if (blocked) {
      if (row.current_hits > limit || row.previous_hits === 0) {
        retryAfterSeconds = resetSeconds;
      } else {
        // Blocked by the previous window's tail: wait until enough of it has
        // slid out, or the window turns, whichever is first.
        const elapsed = (nowMs - start) / (windowSeconds * 1000);
        const needed = 1 - (limit - row.current_hits) / row.previous_hits;
        retryAfterSeconds = Math.max(1, Math.min(resetSeconds, Math.ceil((needed - elapsed) * windowSeconds)));
      }
    }
    const state: RateState = {
      limit,
      remaining: Math.max(0, Math.floor(limit - estimate)),
      resetSeconds,
      windowSeconds,
      blocked,
      retryAfterSeconds,
    };
    if (
      !worst ||
      (state.blocked && !worst.blocked) ||
      (state.blocked === worst.blocked && state.remaining / state.limit < worst.remaining / worst.limit)
    ) {
      worst = state;
    }
  }
  return (
    worst ?? { limit: 0, remaining: 0, resetSeconds: windowSeconds, windowSeconds, blocked: false, retryAfterSeconds: 0 }
  );
}

function scaled(limit: number): number {
  return Math.max(1, Math.round(limit * env.rateLimitScale));
}

async function rateLimit(input: {
  bucket: RateBucket;
  request: Request;
  principal: Principal | null;
  email: string | null;
  override?: { limit: number; windowSeconds: number };
}): Promise<RateState> {
  const policy = RATE_BUCKETS[input.bucket];
  const windowSeconds = input.override?.windowSeconds ?? policy.windowSeconds;
  const limits = new Map<string, number>();
  const { principal } = input;

  const userLimit = input.override?.limit ?? policy.user;
  if (principal && userLimit) limits.set(`u:${principal.userId}`, scaled(userLimit));
  if (principal && policy.workspace) limits.set(`w:${principal.workspaceId}`, scaled(policy.workspace));
  if (policy.ip && (!principal || input.bucket === "auth")) {
    limits.set(`ip:${clientIp(input.request) ?? "unknown"}`, scaled(policy.ip));
  }
  if (policy.email && input.email) {
    // Hashed: the table is operational state, not a list of who tried to sign in.
    limits.set(`e:${createHash("sha256").update(input.email).digest("hex").slice(0, 32)}`, scaled(policy.email));
  }
  if (!principal && !policy.ip) {
    // A signed-in bucket reached without a principal: fall back to the address.
    limits.set(`ip:${clientIp(input.request) ?? "unknown"}`, scaled(RATE_BUCKETS.public.ip!));
  }

  const subjects = [...limits.keys()];
  // The bucket name carries the window, so an override never shares counters
  // with the bucket's own rule.
  const bucketKey = input.override ? `${input.bucket}:${windowSeconds}` : input.bucket;
  const rows = await hitShared(bucketKey, subjects, windowSeconds);
  return decide(rows, limits, windowSeconds, Date.now());
}

let lastFallbackLog = 0;

async function hitShared(bucket: string, subjects: string[], windowSeconds: number): Promise<HitRow[]> {
  try {
    // tenancy: exempt — rate-limit counters: platform state keyed by opaque subjects (ids, an address, a hashed email); no tenant content, and wiss_api has no grant on it.
    const res = await withService((db) =>
      db.query<HitRow>(
        "select subject, current_hits, previous_hits, window_start from app.rate_limit_hit($1, $2::text[], $3)",
        [bucket, subjects, windowSeconds],
      ),
    );
    return res.rows;
  } catch (err) {
    if (Date.now() - lastFallbackLog > 60_000) {
      lastFallbackLog = Date.now();
      log.warn("shared rate limiter unavailable; limiting per instance", { err: errorFields(err) });
    }
    return hitLocal(bucket, subjects, windowSeconds);
  }
}

const local = ((globalThis as { __wissRateLocal?: Map<string, { start: number; current: number; previous: number }> })
  .__wissRateLocal ??= new Map());

/** The same fixed-window pair, in this process's memory. Only used when Postgres is unreachable. */
function hitLocal(bucket: string, subjects: string[], windowSeconds: number): HitRow[] {
  const size = windowSeconds * 1000;
  const start = Math.floor(Date.now() / size) * size;
  const rows: HitRow[] = [];
  for (const subject of subjects) {
    const key = `${bucket}|${subject}`;
    let entry = local.get(key);
    if (!entry || entry.start < start - size) entry = { start, current: 0, previous: 0 };
    else if (entry.start < start) entry = { start, current: 0, previous: entry.current };
    entry.current++;
    local.set(key, entry);
    rows.push({ subject, current_hits: entry.current, previous_hits: entry.previous, window_start: new Date(start) });
  }
  if (local.size > 20_000) {
    for (const [k, v] of local) if (v.start < start - size) local.delete(k);
  }
  return rows;
}

async function emailFrom(request: Request): Promise<string | null> {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return null;
  try {
    const body = (await request.clone().json()) as { email?: unknown };
    return typeof body?.email === "string" && body.email.trim() ? body.email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Idempotency. §16.1 — every mutating endpoint accepts `Idempotency-Key`;
// replays return the original response for 24 hours.
//
//   * the key belongs to one user, for 24 hours from its last completion;
//   * the request fingerprint is method + path + query + the body's bytes, so
//     the same key sent with a different body — or to a different endpoint —
//     is refused with `idempotency_mismatch` rather than silently replayed;
//   * a second request while the first is still running gets 409, not a
//     second execution; a claim abandoned by a crashed process is taken over
//     after five minutes;
//   * a failed attempt releases the key, because a caller retrying a failure
//     expects the request to be tried again, not the failure replayed.
//
// Runs under withUser: the table is RLS-bound to its owner (0041), so this
// path needs no service credential.
// ---------------------------------------------------------------------------
const IDEMPOTENCY_TTL_SECONDS = 24 * 3600;
const IN_FLIGHT_LEASE_SECONDS = 300;
/** Bodies above this are fingerprinted by length and type rather than read twice. */
const FINGERPRINT_BODY_LIMIT = 25 * 1024 * 1024;
const KEY_RE = /^[\x21-\x7e]{1,255}$/;

/** sha256 over method, path, query and body. Reads a clone, so the handler still gets the body. */
export async function requestFingerprint(request: Request): Promise<string> {
  const url = new URL(request.url);
  const hash = createHash("sha256");
  hash.update(`${request.method.toUpperCase()}\n${url.pathname}${url.search}\n`);
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > FINGERPRINT_BODY_LIMIT) {
    hash.update(`[body ${declared} bytes; ${request.headers.get("content-type") ?? ""}]`);
  } else if (request.body) {
    hash.update(Buffer.from(await request.clone().arrayBuffer()));
  }
  return hash.digest("hex");
}

interface Claim {
  claimed: boolean;
  endpoint: string;
  request_hash: string;
  status_code: number | null;
  response_body: unknown;
}

async function withIdempotency(
  ctx: Ctx,
  userId: string,
  status: number,
  run: () => Promise<unknown>,
): Promise<{ body: unknown; status: number; replayed: boolean }> {
  const key = ctx.request.headers.get("idempotency-key");
  if (key === null) return { body: await run(), status, replayed: false };
  if (!KEY_RE.test(key)) {
    throw problem.validation("Idempotency-Key must be 1–255 visible ASCII characters.", { field: "idempotency-key" });
  }

  const endpoint = `${ctx.request.method} ${ctx.url.pathname}`;
  const fingerprint = await requestFingerprint(ctx.request);
  const claim = await withUser(userId, (db) =>
    db.one<Claim>("select * from app.idempotency_claim($1, $2, $3, $4, $5)", [
      key,
      endpoint,
      fingerprint,
      IDEMPOTENCY_TTL_SECONDS,
      IN_FLIGHT_LEASE_SECONDS,
    ]),
  );

  if (claim.claimed) {
    let result: unknown;
    try {
      result = await run();
    } catch (err) {
      await releaseKey(userId, key);
      throw err;
    }
    const recorded = await recordable(result, status);
    try {
      if (recorded) {
        await withUser(userId, (db) =>
          db.query(
            `update app.idempotency_keys
                set status_code = $2, response_body = $3, completed_at = now(),
                    expires_at = now() + make_interval(secs => $4)
              where user_id = app.current_user_id() and key = $1`,
            [key, recorded.status, JSON.stringify(recorded.body ?? null), IDEMPOTENCY_TTL_SECONDS],
          ),
        );
      } else {
        // Not replayable (a stream, a redirect, a file): release rather than
        // pin the key to a response that could never be returned again.
        await releaseKey(userId, key);
      }
    } catch (err) {
      // The work is done; failing the response now would invite a retry that
      // repeats it. A retry inside the lease sees 409; the log says why.
      log.error("idempotency record failed", { endpoint, err: errorFields(err) });
    }
    return { body: result, status, replayed: false };
  }

  if (claim.endpoint !== endpoint || claim.request_hash !== fingerprint) {
    throw new ProblemError(
      "idempotency_mismatch",
      "This Idempotency-Key was already used for a different request.",
      { same_endpoint: claim.endpoint === endpoint },
    );
  }
  if (claim.status_code === null) {
    throw problem.conflict("A request with this Idempotency-Key is still in progress.", {
      retry_after_seconds: 1,
    });
  }
  return { body: claim.response_body, status: claim.status_code, replayed: true };
}

async function releaseKey(userId: string, key: string): Promise<void> {
  await withUser(userId, (db) =>
    db.query("delete from app.idempotency_keys where user_id = app.current_user_id() and key = $1", [key]),
  ).catch((err) => log.warn("idempotency release failed", { err: errorFields(err) }));
}

/** What would be replayed for this handler result, or null if it cannot be. */
async function recordable(result: unknown, status: number): Promise<{ status: number; body: unknown } | null> {
  if (result instanceof Response) {
    if (result.status === 204) return { status: 204, body: null };
    if (!result.ok || !(result.headers.get("content-type") ?? "").includes("application/json")) return null;
    try {
      const text = await result.clone().text();
      return { status: result.status, body: text ? JSON.parse(text) : null };
    } catch {
      return null;
    }
  }
  if (result === undefined || result === null) return { status: 204, body: null };
  return { status, body: result };
}

// ---------------------------------------------------------------------------
// Operator endpoints: Bearer CRON_SECRET. §17, §19
// ---------------------------------------------------------------------------

/**
 * Authorises an operator endpoint (job runner, metrics, dead letters, key
 * rotation). Returns the error response to send, or null when authorised.
 *
 * `allowQuery` accepts `?secret=` for schedulers that cannot set a header; it
 * is off by default, because a secret in a URL ends up in access logs.
 */
export function cronGuard(request: Request, opts: { allowQuery?: boolean } = {}): Response | null {
  const path = new URL(request.url).pathname;
  const secret = env.cronSecret;
  if (!secret) return problemResponse(problem.notConfigured("Operator endpoints (CRON_SECRET)"), path);
  const header = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const offered = header ?? (opts.allowQuery ? new URL(request.url).searchParams.get("secret") : null) ?? "";
  if (!safeEqual(offered, secret)) return problemResponse(problem.unauthenticated("Operator credential required."), path);
  return null;
}

// ---------------------------------------------------------------------------
// Pagination. §16.1 — cursor-based, never offset: the list mutates while a user
// pages through it, and offset silently skips or repeats rows when it does.
// ---------------------------------------------------------------------------
export interface Page {
  limit: number;
  cursor: string | null;
}

export function readPage(url: URL, defaultLimit = 25, maxLimit = 100): Page {
  const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), maxLimit) : defaultLimit;
  return { limit, cursor: url.searchParams.get("cursor") };
}

/**
 * Cursors are opaque by contract. They are ULIDs base64url-encoded, which
 * happens to be readable — but nothing outside this module may assume that,
 * and a future change to a composite cursor must not be a breaking change.
 */
export function encodeCursor(value: string): string {
  return Buffer.from(value).toString("base64url");
}

export function decodeCursor(cursor: string | null): string | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    return /^[0-9A-HJKMNP-TV-Z]{26}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Takes limit+1 rows, and reports the extra one as `next_cursor`. */
export function paginate<T extends { id: string }>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    data: page,
    next_cursor: hasMore ? encodeCursor(page[page.length - 1].id) : null,
  };
}

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------
export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    throw new ProblemError("unsupported_media_type", "Expected application/json.");
  }
  try {
    return (await request.json()) as T;
  } catch {
    throw problem.validation("Body is not valid JSON.");
  }
}

/** Field readers that produce a validation problem rather than a cast. */
export const field = {
  string(body: Record<string, unknown>, name: string, opts: { max?: number } = {}): string {
    const value = body[name];
    if (typeof value !== "string" || value.trim() === "") {
      throw problem.validation(`${name} is required.`, { field: name });
    }
    if (opts.max && value.length > opts.max) {
      throw problem.validation(`${name} exceeds ${opts.max} characters.`, { field: name });
    }
    return value.trim();
  },
  optionalString(
    body: Record<string, unknown>,
    name: string,
    opts: { max?: number } = {},
  ): string | undefined {
    const value = body[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      throw problem.validation(`${name} must be a string.`, { field: name });
    }
    if (opts.max && value.length > opts.max) {
      throw problem.validation(`${name} exceeds ${opts.max} characters.`, { field: name });
    }
    return value.trim();
  },
  enum<T extends string>(
    body: Record<string, unknown>,
    name: string,
    allowed: readonly T[],
    fallback?: T,
  ): T {
    const value = body[name];
    if (value === undefined || value === null) {
      if (fallback !== undefined) return fallback;
      throw problem.validation(`${name} is required.`, { field: name, allowed });
    }
    if (typeof value !== "string" || !allowed.includes(value as T)) {
      throw problem.validation(`${name} must be one of ${allowed.join(", ")}.`, {
        field: name,
        allowed,
      });
    }
    return value as T;
  },
  int(
    body: Record<string, unknown>,
    name: string,
    opts: { min?: number; max?: number; default?: number } = {},
  ): number {
    const value = body[name];
    if (value === undefined || value === null) {
      if (opts.default !== undefined) return opts.default;
      throw problem.validation(`${name} is required.`, { field: name });
    }
    const n = typeof value === "number" ? value : Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) throw problem.validation(`${name} must be a number.`, { field: name });
    if (opts.min !== undefined && n < opts.min) {
      throw problem.validation(`${name} must be at least ${opts.min}.`, { field: name });
    }
    if (opts.max !== undefined && n > opts.max) {
      throw problem.validation(`${name} must be at most ${opts.max}.`, { field: name });
    }
    return n;
  },
  bool(body: Record<string, unknown>, name: string, fallback: boolean): boolean {
    const value = body[name];
    return typeof value === "boolean" ? value : fallback;
  },
};

/**
 * Client address, for audit rows and rate limiting. The first X-Forwarded-For
 * entry is the one the platform's edge proxy appended for the connecting
 * client; behind a proxy that does not set it, spoofing is possible, which is
 * why the address is only ever one of several rate-limit subjects.
 */
export function clientIp(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim() || null;
  return request.headers.get("x-real-ip");
}
