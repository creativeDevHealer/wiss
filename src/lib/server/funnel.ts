import "server-only";
import { withService, type Db } from "./db";
import { log } from "./log";
import type { Attribution } from "../growth/attribution";

/**
 * First-party acquisition funnel writes. [growth]
 *
 * visit -> onboarding_started -> signup -> paywall_viewed -> checkout_opened
 * -> trial_activated, in app.funnel_events (migration 20261031120000).
 *
 * Duplicates are the database's job: unique partial indexes make every
 * milestone once-only (per page load, per flow, per account or per
 * workspace), so every writer here is a plain insert ... on conflict do
 * nothing, safe to call on every reload, retry or redelivery.
 *
 * Measurement must never break the product: until the migration runs the
 * table does not exist, and every writer is a no-op. recordFunnel is its own
 * service-pool call (a failed insert inside a caller's transaction would
 * poison it); recordFunnelInTx is for the one place that must write inside a
 * transaction — the webhook — and guards itself with a savepoint.
 */

export type FunnelEvent =
  | "visit"
  | "onboarding_started"
  | "signup"
  | "paywall_viewed"
  | "checkout_opened"
  | "trial_activated";

export interface FunnelRecord {
  event: FunnelEvent;
  flowId?: string | null;
  userId?: string | null;
  workspaceId?: string | null;
  attr?: Attribution | null;
  livemode?: boolean;
  occurredAt?: Date;
  meta?: Record<string, unknown>;
}

/** `relation does not exist` — the migration has not run yet. */
const UNDEFINED_TABLE = "42P01";

const INSERT = `insert into app.funnel_events
   (event, occurred_at, flow_id, user_id, workspace_id,
    source, medium, campaign, content, term, referrer_host, landing_path, livemode, meta)
 values ($1, coalesce($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
 on conflict do nothing
 returning id`;

function params(e: FunnelRecord): unknown[] {
  const a = e.attr ?? null;
  return [
    e.event,
    e.occurredAt ? e.occurredAt.toISOString() : null,
    e.flowId ?? null,
    e.userId ?? null,
    e.workspaceId ?? null,
    a?.source ?? null,
    a?.medium ?? null,
    a?.campaign ?? null,
    a?.content ?? null,
    a?.term ?? null,
    a?.referrerHost ?? null,
    a?.landingPath ?? null,
    e.livemode ?? true,
    JSON.stringify(e.meta ?? {}),
  ];
}

/** Best-effort, outside any transaction. True when this call added the row (first time). */
export async function recordFunnel(e: FunnelRecord): Promise<boolean> {
  try {
    // tenancy: exempt — growth measurement writes its own append-only table; ids come from the resolved principal, a provider event or a public beacon.
    const r = await withService((db) => db.query<{ id: string }>(INSERT, params(e)));
    return r.rowCount > 0;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== UNDEFINED_TABLE) log.warn("funnel: write failed", { event: e.event, code: code ?? null });
    return false;
  }
}

/**
 * Inside the caller's transaction (the webhook's), behind a savepoint: a
 * missing table or any other failure is rolled back to the savepoint and the
 * caller's work commits as if measurement did not exist. Returns the new
 * row's id the first time, null on a duplicate or a failure.
 */
export async function recordFunnelInTx(db: Db, e: FunnelRecord): Promise<string | null> {
  await db.query("savepoint funnel_event");
  try {
    const r = await db.query<{ id: string }>(INSERT, params(e));
    await db.query("release savepoint funnel_event");
    return r.rows[0]?.id ?? null;
  } catch (err) {
    await db.query("rollback to savepoint funnel_event");
    const code = (err as { code?: string }).code;
    if (code !== UNDEFINED_TABLE) log.warn("funnel: write failed in transaction", { event: e.event, code: code ?? null });
    return null;
  }
}

/**
 * Puts the visitor's first-touch labels on the account's signup row, once:
 * only a row with no labels yet takes them. The signup itself is recorded
 * where the account is created, which cannot see the visitor's URL.
 */
export async function attachSignupAttribution(userId: string, attr: Attribution): Promise<void> {
  if (!attr.source && !attr.medium && !attr.campaign && !attr.referrerHost && !attr.landingPath) return;
  try {
    // tenancy: exempt — growth measurement; the user id comes from the resolved principal.
    await withService((db) =>
      db.query(
        `update app.funnel_events
            set source = $2, medium = $3, campaign = $4, content = $5, term = $6,
                referrer_host = $7, landing_path = $8
          where event = 'signup' and user_id = $1
            and source is null and medium is null and campaign is null
            and referrer_host is null and landing_path is null`,
        [userId, attr.source, attr.medium, attr.campaign, attr.content, attr.term, attr.referrerHost, attr.landingPath],
      ),
    );
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== UNDEFINED_TABLE) log.warn("funnel: attribution write failed", { code: code ?? null });
  }
}
