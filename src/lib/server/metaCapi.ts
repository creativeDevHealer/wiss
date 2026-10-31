import "server-only";
import { withServiceTx, type Db } from "./db";
import { enqueue, QUEUES } from "./jobs";
import { env } from "./env";
import { log } from "./log";
import { parseEmailList } from "../funnel-rules";
import {
  buildCapiBody,
  CAPI_SOURCE_URL,
  classifyCapiResponse,
  decideCapiSend,
  type CapiEventName,
} from "../meta-capi-rules";

/**
 * Server-side Meta Conversions API. [growth] (migration 20261101120000)
 *
 *   queue   at the moment of the conversion (a new account; a trial the
 *           payment webhook just recorded), only while the switch is on:
 *           one app.meta_capi_events row, unique on the pixel's event id,
 *           plus one marketing.meta_capi job in the same transaction.
 *   send    the job locks the user's consent row, then the conversion row
 *           (the revocation's order), decides with the consent read under
 *           that lock (decideCapiSend), posts, and records Meta's reply. A
 *           revocation waits for an in-flight send and then cancels whatever
 *           is still queued.
 *
 * Never breaks the caller: before the migration, or on any failure, queueing
 * is a logged no-op.
 */

const UNDEFINED_TABLE = "42P01";
const TIMEOUT_MS = 10_000;

/** Switched on, with a token. The token itself is never logged or returned. */
export function capiEnabled(): boolean {
  return env.metaCapiEnabled && !!env.metaCapiAccessToken;
}

export interface MetaConversion {
  eventName: CapiEventName;
  eventId: string;
  userId: string;
  workspaceId?: string | null;
  eventTime: Date;
  livemode?: boolean;
}

/** Inside the caller's transaction, behind a savepoint. True when newly queued. */
export async function queueMetaConversionInTx(db: Db, c: MetaConversion): Promise<boolean> {
  if (!capiEnabled()) return false;
  await db.query("savepoint meta_capi");
  try {
    const row = await db.maybe<{ id: string }>(
      `insert into app.meta_capi_events (event_id, event_name, user_id, workspace_id, event_time, source_url, livemode)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (event_id) do nothing
       returning id`,
      [c.eventId, c.eventName, c.userId, c.workspaceId ?? null, c.eventTime.toISOString(), CAPI_SOURCE_URL[c.eventName], c.livemode ?? true],
    );
    if (row) await enqueue(db, QUEUES.metaCapi, { capi_event: row.id }, { key: `meta_capi|${c.eventId}` });
    await db.query("release savepoint meta_capi");
    return !!row;
  } catch (err) {
    await db.query("rollback to savepoint meta_capi");
    const code = (err as { code?: string }).code;
    if (code !== UNDEFINED_TABLE) log.warn("meta capi: queue failed", { event: c.eventName, code: code ?? null });
    return false;
  }
}

/** Its own transaction, best effort. */
export async function queueMetaConversion(c: MetaConversion): Promise<boolean> {
  if (!capiEnabled()) return false;
  try {
    // tenancy: exempt — growth measurement; the row is the principal's own conversion.
    return await withServiceTx((db) => queueMetaConversionInTx(db, c));
  } catch {
    return false;
  }
}

/** A revocation: everything still queued for this user is cancelled. */
export async function cancelQueuedMetaConversions(db: Db, userId: string): Promise<number> {
  const r = await db.query(
    `update app.meta_capi_events set status = 'cancelled', reason = 'consent_revoked'
      where user_id = $1 and status = 'queued'`,
    [userId],
  );
  return r.rowCount;
}

/**
 * An explicit grant, with META_CAPI_ALLOW_PRIOR_EVENTS on: this user's
 * conversions from the last seven days that were skipped only for want of
 * consent (or of the browser ids it brings) are queued once more. Off (the
 * default), nothing from before the grant is reconsidered.
 */
export async function requeueAfterGrant(db: Db, userId: string): Promise<number> {
  if (!capiEnabled() || !env.metaCapiAllowPriorEvents) return 0;
  const rows = await db.query<{ id: string; event_id: string }>(
    `update app.meta_capi_events set status = 'queued', reason = null
      where user_id = $1 and status = 'skipped' and reason in ('no_consent', 'no_browser_ids')
        and event_time > now() - interval '7 days'
      returning id, event_id`,
    [userId],
  );
  for (const r of rows.rows) {
    await enqueue(db, QUEUES.metaCapi, { capi_event: r.id }, { key: `meta_capi|${r.event_id}|after_grant|${Date.now()}` });
  }
  return rows.rowCount;
}

interface Row {
  id: string;
  event_id: string;
  event_name: CapiEventName;
  user_id: string;
  event_time: Date;
  livemode: boolean;
  status: string;
  email: string | null;
  deleted: boolean;
}

interface ConsentRow {
  granted: boolean;
  decided_at: Date;
  fbp: string | null;
  fbc: string | null;
  user_agent: string | null;
}

export interface SendDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The marketing.meta_capi job. Idempotent: a row that is not queued is left alone.
 *
 * Lock order is the revocation's: the user's consent row first, then the
 * conversion row (POST /privacy/marketing-consent updates the consent row,
 * then cancels queued conversions), so the two can never deadlock. The
 * consent the decision uses is the one read under that lock: a revocation
 * that committed a moment earlier is seen, and one that comes later waits
 * until this send has finished.
 */
export async function sendMetaConversion(id: string, deps: SendDeps = {}): Promise<string> {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  // tenancy: exempt — the send job acts on one queued conversion by id, for that row's own user.
  const result = await withServiceTx(async (db) => {
    // Whose conversion, unlocked: only to know which consent row to lock.
    const owner = await db.maybe<{ user_id: string }>("select user_id from app.meta_capi_events where id = $1", [id]);
    if (!owner) return { done: "missing" };
    // 1. The consent, current, held until commit. No row: no consent.
    const c = await db.maybe<ConsentRow>(
      `select granted, decided_at, fbp, fbc, user_agent
         from app.marketing_consents where user_id = $1
          for share`,
      [owner.user_id],
    );
    // 2. The conversion, re-read under its own lock.
    const row = await db.maybe<Row>(
      `select e.id, e.event_id, e.event_name, e.user_id, e.event_time, e.livemode, e.status,
              u.email::text as email, u.deleted_at is not null as deleted
         from app.meta_capi_events e
         join app.users u on u.id = e.user_id
        where e.id = $1
          for update of e`,
      [id],
    );
    if (!row || row.status !== "queued") return { done: row?.status ?? "missing" };

    const settle = async (status: string, reason: string | null, extra: { response?: unknown; testCode?: string | null } = {}) => {
      await db.query(
        `update app.meta_capi_events
            set status = $2, reason = $3, response = coalesce($4::jsonb, response), test_event_code = $5,
                sent_at = case when $2 = 'sent' then now() else sent_at end
          where id = $1`,
        [row.id, status, reason, extra.response === undefined ? null : JSON.stringify(extra.response), extra.testCode ?? null],
      );
      return { done: status };
    };

    if (!capiEnabled()) return settle("skipped", "disabled");
    if (row.deleted) return settle("cancelled", "account_deleted");
    const testEmails = parseEmailList(`${env.adminEmails},${env.testAccountEmails}`);
    const candidate = {
      eventName: row.event_name,
      eventId: row.event_id,
      eventTime: new Date(row.event_time),
      livemode: row.livemode,
      testAccount: !!row.email && testEmails.includes(row.email.trim().toLowerCase()),
    };
    const consent = c
      ? { granted: c.granted, decidedAt: new Date(c.decided_at), fbp: c.fbp, fbc: c.fbc, userAgent: c.user_agent }
      : null;
    const decision = decideCapiSend(
      candidate,
      consent,
      { testEventCode: env.metaCapiTestEventCode, allowPriorEvents: env.metaCapiAllowPriorEvents },
      now(),
    );
    if (!decision.send) return settle(decision.status, decision.reason);

    await db.query("update app.meta_capi_events set attempts = attempts + 1 where id = $1", [row.id]);
    const body = buildCapiBody(candidate, consent!, decision.testEventCode);
    let status: number;
    let reply: unknown;
    try {
      const res = await doFetch(
        `https://graph.facebook.com/${env.metaCapiApiVersion}/${encodeURIComponent(env.metaCapiPixelId)}/events`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, access_token: env.metaCapiAccessToken }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      status = res.status;
      reply = await res.json().catch(() => null);
    } catch {
      return { retry: "network" };
    }
    const outcome = classifyCapiResponse(status, reply);
    if (outcome.kind === "retry") return { retry: outcome.reason };
    if (outcome.kind === "sent") {
      return settle("sent", null, {
        response: { events_received: outcome.eventsReceived, fbtrace_id: outcome.fbtraceId },
        testCode: decision.testEventCode,
      });
    }
    return settle("failed", outcome.reason, { response: { fbtrace_id: outcome.fbtraceId }, testCode: decision.testEventCode });
  });
  if ("retry" in result) {
    // tenancy: exempt — bookkeeping on the same row by id.
    await withServiceTx((db) => db.query("update app.meta_capi_events set reason = $2 where id = $1", [id, result.retry]));
    throw new Error(`meta capi: retry (${result.retry})`);
  }
  return result.done;
}

/** Retries exhausted: recorded as failed, never left looking queued. */
export async function failMetaConversion(id: string): Promise<void> {
  // tenancy: exempt — dead-letter bookkeeping on one row by id.
  await withServiceTx((db) =>
    db.query(
      `update app.meta_capi_events set status = 'failed', reason = coalesce(reason, 'retries_exhausted')
        where id = $1 and status = 'queued'`,
      [id],
    ),
  );
}
